import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { InboundAdmissionService } from "../../src/modules/calls/inbound-admission.service.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * Deciding whether to answer, before answering.
 *
 * The failure every assertion here guards against is the same one: a caller is connected, and
 * therefore billed, to a call that was never going to run. Answering is the expensive,
 * irreversible half of an inbound call, so everything knowable must be known first.
 *
 * A refusal is not a failure in this file. It is the cheap half working.
 */
describe.sequential("inbound call admission", () => {
  let app: NestFastifyApplication;
  let admission: InboundAdmissionService;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let assistantId: string;

  /** A registered number, routed however the test needs. */
  const registerNumber = async (
    e164: string,
    route: { assistantId?: string; squadId?: string } = {},
    status = "requires_setup",
  ): Promise<string> => {
    const id = `pn_${Math.random().toString(36).slice(2, 10)}`;
    // The carrier secret columns are not optional decoration: `phone_numbers_registration_check`
    // requires a live non-legacy registration to carry credentials, which is the same decision
    // the provider registry records -- carrier secrets live in this domain, per number.
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 inbound_assistant_id, inbound_squad_id,
                                 provider_secret_ciphertext, provider_secret_iv,
                                 provider_secret_tag, provider_secret_key_version)
      VALUES (${id}, ${orgId}, 'twilio', ${e164}, ${`Line ${id}`}, ${status},
              ${route.assistantId ?? null}, ${route.squadId ?? null},
              'ciphertext', 'iv', 'tag', 1)
    `;
    return id;
  };

  const publishedAssistant = async (name: string): Promise<string> => {
    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const id = json<any>(created).id;
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return id;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    admission = app.get(InboundAdmissionService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const owner = await signup(app, "inbound-owner@example.com", "Inbound Org");
    cookie = owner.cookie;
    assistantId = await publishedAssistant("Inbound Answerer");
    const [owned] = await sql<{ org_id: string }[]>`SELECT org_id FROM assistants WHERE id = ${assistantId}`;
    orgId = owned!.org_id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  describe("calls that must never be answered", () => {
    it("refuses a number nothing is registered for", async () => {
      const decision = await admission.decide("+14155550000");
      expect(decision.outcome).toBe("refuse");
      expect(decision).toMatchObject({ code: "number_unknown" });
    });

    it("refuses a number that holds no carrier credentials", async () => {
      // The gate is credentials, not the status label. `requires_setup` is what a correctly
      // registered number carries -- the name refers to activation pending on the CARRIER's
      // side. `legacy` is the historical rows, which have no credentials at all, and answering
      // one would connect a caller with nothing to authenticate the carrier with.
      const id = `pn_${Math.random().toString(36).slice(2, 10)}`;
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                   inbound_assistant_id)
        VALUES (${id}, ${orgId}, 'twilio', '+14155550101', 'Legacy line', 'legacy', ${assistantId})
      `;
      expect(await admission.decide("+14155550101")).toMatchObject({ code: "number_not_registered" });
    });

    it("refuses a number with nothing configured to answer it", async () => {
      // Distinct from "the target is gone": nothing was ever chosen. The two have different
      // fixes, so they get different codes.
      await registerNumber("+14155550102");
      expect(await admission.decide("+14155550102")).toMatchObject({ code: "number_not_routed" });
    });

    it("refuses a number whose Assistant has been deleted", async () => {
      const doomed = await publishedAssistant("Doomed");
      await registerNumber("+14155550103", { assistantId: doomed });
      await sql`UPDATE assistants SET deleted_at = now() WHERE id = ${doomed}`;

      // The routing column still names it, deliberately, so the refusal can say the target is
      // gone rather than reporting the number as merely unrouted.
      expect(await admission.decide("+14155550103")).toMatchObject({ code: "route_target_missing" });
    });

    it("refuses an Assistant that has never been published", async () => {
      // Knowable now, and only now cheaply. Discovering it after answering costs a connected
      // leg for a Call with no version to execute.
      const draft = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Never Published" },
      });
      await registerNumber("+14155550104", { assistantId: json<any>(draft).id });
      expect(await admission.decide("+14155550104")).toMatchObject({ code: "route_target_unpublished" });
    });

    it("consults the organization's concurrency counter", async () => {
      // Exhaustion itself is asserted against `hasConcurrencyHeadroom` in the unit suite. It
      // cannot be staged here: a trigger holds `active_lease_count` equal to the number of
      // unreleased leases, and a lease needs a job, an attempt and a Call -- so fabricating a
      // full organization would test the dispatcher's fixtures rather than this gate.
      //
      // What this proves is that the gate reads the counter and admits when there is room.
      await registerNumber("+14155550105", { assistantId });
      const [counter] = await sql<{ concurrency_limit: number; active_lease_count: number }[]>`
        SELECT concurrency_limit, active_lease_count
          FROM organization_concurrency_limits WHERE org_id = ${orgId}
      `;
      expect(counter!.active_lease_count).toBe(0);
      expect(counter!.concurrency_limit).toBeGreaterThan(0);
      expect((await admission.decide("+14155550105")).outcome).toBe("admit");
    });
  });

  describe("a call that may be answered", () => {
    it("names the exact Assistant version it admitted", async () => {
      await registerNumber("+14155550200", { assistantId });
      const decision = await admission.decide("+14155550200");

      expect(decision.outcome).toBe("admit");
      if (decision.outcome !== "admit") return;
      expect(decision.orgId).toBe(orgId);
      expect(decision.assistantId).toBe(assistantId);
      // The VERSION, not just the Assistant. Admission decides what will run; leaving that to
      // provisioning would let a publish between the two change what the caller reaches.
      const [version] = await sql<{ id: string }[]>`
        SELECT id FROM assistant_versions
         WHERE assistant_id = ${assistantId} AND published_at IS NOT NULL
         ORDER BY published_at DESC LIMIT 1
      `;
      expect(decision.assistantVersionId).toBe(version!.id);
    });

    it("never matches a deleted registration", async () => {
      const id = await registerNumber("+14155550201", { assistantId });
      // The revision must advance with any configuration change -- a guard the phone-number
      // slice extended to every column, so an `If-Match` cannot pass against stale state.
      await sql`UPDATE phone_numbers SET deleted_at = now(), revision = revision + 1 WHERE id = ${id}`;
      // Refused as unknown rather than as some later gate: a released number is not this
      // deployment's to answer at all.
      expect(await admission.decide("+14155550201")).toMatchObject({ code: "number_unknown" });
    });
  });

  describe("the durable record the carrier's retry maps to", () => {
    const claim = (provider: string, providerCallId: string, id = `inadm_${Math.random().toString(36).slice(2, 10)}`) =>
      sql`
        INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
        VALUES (${id}, ${provider}, ${providerCallId}, 'admitting')
      `;

    it("lets one ringing phone be claimed exactly once", async () => {
      // The carrier retries -- because our response was slow, or lost, or because it always
      // does. A second claim must lose, so a second Call is never created for one caller.
      const providerCallId = `CA${Date.now()}`;
      await claim("twilio", providerCallId);
      await expect(claim("twilio", providerCallId)).rejects.toMatchObject({ code: "23505" });

      // A different carrier's identically-named call is a different call.
      await expect(claim("telnyx", providerCallId)).resolves.toBeDefined();
    });

    it("refuses to move a decision backwards", async () => {
      // Recovery reads the state to decide what may already have happened externally. If
      // `answer_requested` could be rewritten to `admitting`, a second answer could be issued
      // for a call already connected.
      const id = `inadm_back${Date.now()}`;
      await claim("twilio", `CA_back${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x'
         WHERE id = ${id}
      `;
      await sql`UPDATE inbound_call_admissions SET state = 'answer_requested' WHERE id = ${id}`;

      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'admitting' WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("keeps a refusal terminal", async () => {
      // A call we told the carrier we would not take must not become answered later.
      const id = `inadm_ref${Date.now()}`;
      await claim("twilio", `CA_ref${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'refused', refusal_code = 'number_unknown', refusal_message = 'No match.'
         WHERE id = ${id}
      `;
      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'admitted' WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses to move an admission onto a different ringing phone", async () => {
      const id = `inadm_move${Date.now()}`;
      await claim("twilio", `CA_move${Date.now()}`, id);
      await expect(sql`
        UPDATE inbound_call_admissions SET provider_call_id = 'CA_someone_else' WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses a refusal with no reason, and a live state with nothing attached", async () => {
      // A refusal nobody can explain, and an admitted row naming no Call, are both records
      // that cannot be acted on.
      await expect(sql`
        INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
        VALUES (${`inadm_bad${Date.now()}`}, 'twilio', ${`CA_bad${Date.now()}`}, 'refused')
      `).rejects.toMatchObject({ code: "23514" });

      await expect(sql`
        INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
        VALUES (${`inadm_bad2${Date.now()}`}, 'twilio', ${`CA_bad2${Date.now()}`}, 'admitted')
      `).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("the latency budget", () => {
    it("decides from local state fast enough that a caller is not left waiting", async () => {
      await registerNumber("+14155550300", { assistantId });
      await sql`UPDATE organization_concurrency_limits SET active_lease_count = 0 WHERE org_id = ${orgId}`;

      const samples: number[] = [];
      for (let run = 0; run < 25; run += 1) {
        const started = process.hrtime.bigint();
        await admission.decide("+14155550300");
        samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95)]!;

      // Deliberately generous for a loaded CI runner. The number that matters is not this
      // bound but that the path CANNOT become slow in the way that would hurt: it performs no
      // provider request at all, so no third party can extend it. A regression that added one
      // would blow this by orders of magnitude, not by a margin.
      expect(p95).toBeLessThan(250);
    });
  });
});
