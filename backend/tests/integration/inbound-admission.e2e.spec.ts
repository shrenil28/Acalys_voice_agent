import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { InboundAdmissionService } from "../../src/modules/calls/inbound-admission.service.js";
import { InboundIngressService } from "../../src/modules/calls/inbound/inbound-ingress.service.js";
import { InboundCallbackService } from "../../src/modules/calls/inbound/inbound-callback.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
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
  let ingress: InboundIngressService;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let assistantId: string;
  /**
   * A media binding for the admission to freeze.
   *
   * Admission now records WHICH LiveKit trunk a call was admitted against, in the same
   * transaction, so that a crash before the answer cannot let a retry resolve the
   * organization's current project instead. That makes a binding part of the fixture: this
   * suite is about the admission decision, not the media path, so the row is inserted directly
   * rather than provisioned.
   */
  let sipBindingId: string;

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


  /**
   * A Squad whose entry Assistant is also a member.
   *
   * Both rows in ONE transaction because `squads_entry_is_member_trigger` is deferred: a squad
   * whose entry is not one of its members is refused at commit, which is the invariant that
   * makes "route to a Squad" mean something.
   */
  const createSquad = async (name: string, entryAssistantId: string): Promise<string> => {
    const id = `squad_${Math.random().toString(36).slice(2, 10)}`;
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO squads (id, org_id, name, entry_assistant_id)
        VALUES (${id}, ${orgId}, ${name}, ${entryAssistantId})
      `;
      await tx`
        INSERT INTO squad_members (id, org_id, squad_id, member_name, assistant_id)
        VALUES (${`sqm_${id}`}, ${orgId}, ${id}, 'entry', ${entryAssistantId})
      `;
    });
    return id;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    admission = app.get(InboundAdmissionService);
    ingress = app.get(InboundIngressService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    sipBindingId = `lksip_admission${Date.now()}`;
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-admission-fixture', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_fixture', 'SDR_fixture', 'fixture-revision', 1, 1, 'ready'
      )
    `;

    /**
     * The REAL admission lock, against a fixture binding that is genuinely ready.
     *
     * The default transport refuses everything, which would make every `handle()` here throw.
     * Delegating to the binding service instead means this suite exercises the same
     * revalidation production does -- and a mutation removing the lock fails here too.
     */
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    const bindingService = app.get(LiveKitSipBindingService);
    container.lockForAdmissionTx = (
      tx: Parameters<InboundTelephonyTransport["lockForAdmissionTx"]>[0],
      bindingId: string,
    ) => bindingService.lockForAdmissionTx(tx, bindingId);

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

    it("cannot even be put into the state the fail-closed branch guards against", async () => {
      // The service refuses when an organization has no concurrency row, rather than reading a
      // missing invariant as unlimited capacity. This asserts something stronger: the database
      // will not let that state exist. The row cannot be deleted while its organization does.
      //
      // The service branch stays as defence in depth -- unreachable through the database is not
      // the same as unreachable, and "corruption grants unlimited capacity" is not a failure
      // mode worth leaving open on the strength of one trigger.
      await expect(sql`
        DELETE FROM organization_concurrency_limits WHERE org_id = ${orgId}
      `).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("routing that resolves through a Squad", () => {
    it("admits at the Squad's entry Assistant rather than calling it unpublished", async () => {
      // An existing Squad reported as `route_target_unpublished` names a reason that is simply
      // false: the Squad exists and publication is not what is wrong. Its entry Assistant is a
      // real, organization-scoped column, so it resolves from local state like any other.
      const squadId = await createSquad("Inbound Squad", assistantId);
      await registerNumber("+14155550150", { squadId });

      const decision = await admission.decide("+14155550150");
      expect(decision.outcome).toBe("admit");
      if (decision.outcome !== "admit") return;
      expect(decision.assistantId).toBe(assistantId);
    });

    it("refuses a Squad that has been deleted", async () => {
      const squadId = await createSquad("Doomed Squad", assistantId);
      await registerNumber("+14155550151", { squadId });
      await sql`UPDATE squads SET deleted_at = now() WHERE id = ${squadId}`;
      expect(await admission.decide("+14155550151")).toMatchObject({ code: "route_target_missing" });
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

    it("refuses to rewrite an admitted call as one we declined", async () => {
      // A rank comparison would permit this -- both are one step past `admitting`. It would
      // record a call we took as a call we turned away, which is the difference between a
      // working system and a broken one in every report that reads this column.
      const id = `inadm_adref${Date.now()}`;
      await claim("twilio", `CA_adref${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x',
               sip_binding_id = ${sipBindingId}
         WHERE id = ${id}
      `;
      await expect(sql`
        UPDATE inbound_call_admissions
           SET state = 'refused', refusal_code = 'number_unknown', refusal_message = 'x'
         WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses to skip the states recovery depends on", async () => {
      // `answered` may only be written on evidence from the carrier, and `active` only after
      // provisioning. Skipping either would assert an external side effect that never happened.
      const id = `inadm_skip${Date.now()}`;
      await claim("twilio", `CA_skip${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x',
               sip_binding_id = ${sipBindingId}
         WHERE id = ${id}
      `;
      // admitted -> answered skips answer_requested, the commit boundary before the side effect.
      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'answered' WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
      // admitted -> active skips everything.
      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'active' WHERE id = ${id}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("walks the whole legal path, and stops at each terminal", async () => {
      const id = `inadm_walk${Date.now()}`;
      await claim("twilio", `CA_walk${Date.now()}`, id);
      const step = (state: string) => sql`
        UPDATE inbound_call_admissions SET state = ${state} WHERE id = ${id}
      `;
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x',
               sip_binding_id = ${sipBindingId}
         WHERE id = ${id}
      `;
      for (const state of ["answer_requested", "answered", "provisioning", "active"]) {
        await expect(step(state)).resolves.toBeDefined();
      }
      // `active` is terminal: nothing follows a running call in this table.
      await expect(step("provisioning")).rejects.toMatchObject({ code: "23514" });
    });

    it("separates a call we never answered from one we admitted and lost", async () => {
      // `refused` means the pre-answer decision said no. A call that was admitted and then
      // failed gets its own terminal and its own reason column, so the two are never conflated.
      const id = `inadm_fail${Date.now()}`;
      await claim("twilio", `CA_fail${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x',
               sip_binding_id = ${sipBindingId}
         WHERE id = ${id}
      `;
      await sql`UPDATE inbound_call_admissions SET state = 'answer_requested' WHERE id = ${id}`;
      await expect(sql`
        UPDATE inbound_call_admissions
           SET state = 'answer_failed', failure_code = 'carrier_reported_no_answer',
               failure_message = 'The carrier reported the call was never connected.'
         WHERE id = ${id}
      `).resolves.toBeDefined();

      // And a post-admission failure must name its reason, exactly as a refusal must.
      const other = `inadm_nore${Date.now()}`;
      await claim("twilio", `CA_nore${Date.now()}`, other);
      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'caller_abandoned' WHERE id = ${other}
      `).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses to move a decision backwards", async () => {
      // Recovery reads the state to decide what may already have happened externally. If
      // `answer_requested` could be rewritten to `admitting`, a second answer could be issued
      // for a call already connected.
      const id = `inadm_back${Date.now()}`;
      await claim("twilio", `CA_back${Date.now()}`, id);
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'admitted', org_id = ${orgId}, phone_number_id = 'pn_x', call_id = 'call_x',
               sip_binding_id = ${sipBindingId}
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
        UPDATE inbound_call_admissions
           SET state = 'admitted', sip_binding_id = ${sipBindingId} WHERE id = ${id}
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

  describe("a carrier retry replays the decision rather than re-taking it", () => {
    const deliver = (providerCallId: string, dialled: string) =>
      ingress.handle({
        provider: "twilio",
        providerCallId,
        dialled,
        caller: "+14155559999",
        credential: { source: "legacy_phone_number" },
        sipBindingId,
      });

    it("creates exactly one Call for one ringing phone", async () => {
      await registerNumber("+14155550400", { assistantId });
      const providerCallId = `CA_one${Date.now()}`;

      const first = await deliver(providerCallId, "+14155550400");
      const second = await deliver(providerCallId, "+14155550400");

      expect(first.kind).toBe("answer");
      expect(second.kind).toBe("answer");
      if (first.kind !== "answer" || second.kind !== "answer") return;
      // The SAME Call. A second Call for one caller is a double charge and two Assistants
      // answering one person.
      expect(second.callId).toBe(first.callId);
      expect(second.replayed).toBe(true);

      const [count] = await sql<{ n: string }[]>`
        SELECT count(*)::text AS n FROM calls WHERE id = ${first.callId}
      `;
      expect(count!.n).toBe("1");

      const [capacity] = await sql<{ leases: string; active_lease_count: number }[]>`
        SELECT
          (SELECT count(*)::text FROM inbound_call_capacity_leases
            WHERE call_id = ${first.callId} AND released_at IS NULL) AS leases,
          active_lease_count
        FROM organization_concurrency_limits
        WHERE org_id = ${orgId}
      `;
      expect(capacity).toMatchObject({ leases: "1", active_lease_count: 1 });
    });

    it("serializes simultaneous arrivals at the final organization slot", async () => {
      await registerNumber("+14155550410", { assistantId });
      await registerNumber("+14155550411", { assistantId });
      const [before] = await sql<{ active_lease_count: number }[]>`
        SELECT active_lease_count FROM organization_concurrency_limits WHERE org_id = ${orgId}
      `;
      // Leave exactly one slot above the Calls earlier assertions deliberately left active.
      await sql`
        UPDATE organization_concurrency_limits
        SET concurrency_limit = ${before!.active_lease_count + 1}
        WHERE org_id = ${orgId}
      `;

      const outcomes = await Promise.all([
        deliver(`CA_limit_a${Date.now()}`, "+14155550410"),
        deliver(`CA_limit_b${Date.now()}`, "+14155550411"),
      ]);

      expect(outcomes.filter((outcome) => outcome.kind === "answer")).toHaveLength(1);
      expect(outcomes.filter((outcome) =>
        outcome.kind === "refuse" && outcome.code === "organization_concurrency_exhausted",
      )).toHaveLength(1);
      const [after] = await sql<{ active_lease_count: number }[]>`
        SELECT active_lease_count FROM organization_concurrency_limits WHERE org_id = ${orgId}
      `;
      expect(after!.active_lease_count).toBe(before!.active_lease_count + 1);

      // Restore normal headroom for the remaining replay assertions.
      await sql`
        UPDATE organization_concurrency_limits SET concurrency_limit = 10 WHERE org_id = ${orgId}
      `;
    });

    it("releases the reserved slot when the carrier proves the call never answered", async () => {
      await registerNumber("+14155550412", { assistantId });
      const outcome = await deliver(`CA_release${Date.now()}`, "+14155550412");
      expect(outcome.kind).toBe("answer");
      if (outcome.kind !== "answer") return;

      await sql`
        UPDATE inbound_call_admissions
        SET state = 'answer_requested', answer_requested_at = now()
        WHERE id = ${outcome.admissionId}
      `;
      await expect(app.get(InboundCallbackService).reconcile({
        provider: "twilio",
        providerCallId: (await sql<{ provider_call_id: string }[]>`
          SELECT provider_call_id FROM inbound_call_admissions WHERE id = ${outcome.admissionId}
        `)[0]!.provider_call_id,
        settlement: { kind: "not_answered", code: "carrier_reported_no_answer" },
      })).resolves.toBe("settled_not_answered");

      const [lease] = await sql<{ released_at: Date | null; release_reason: string | null }[]>`
        SELECT released_at, release_reason FROM inbound_call_capacity_leases
        WHERE admission_id = ${outcome.admissionId}
      `;
      expect(lease!.released_at).not.toBeNull();
      expect(lease!.release_reason).toBe("answer_failed");
    });

    it("keeps a refusal refused even after an operator fixes the configuration", async () => {
      // The property that makes this a replay rather than a retry. A carrier redelivers seconds
      // or minutes later, and configuration can change in between. Re-running admission would
      // let one ringing phone be refused and then admitted.
      const id = await registerNumber("+14155550401");
      const providerCallId = `CA_fix${Date.now()}`;

      const first = await deliver(providerCallId, "+14155550401");
      expect(first).toMatchObject({ kind: "refuse", code: "number_not_routed", replayed: false });

      // An operator routes the number. The fix is real, and it reaches the NEXT caller.
      await sql`
        UPDATE phone_numbers SET inbound_assistant_id = ${assistantId}, revision = revision + 1
         WHERE id = ${id}
      `;

      const second = await deliver(providerCallId, "+14155550401");
      expect(second).toMatchObject({ kind: "refuse", code: "number_not_routed", replayed: true });

      // And the next caller does get through, which is what proves the fix took effect rather
      // than the replay simply masking everything.
      const next = await deliver(`CA_next${Date.now()}`, "+14155550401");
      expect(next.kind).toBe("answer");
    });

    it("continues the same Call rather than resolving a newer version", async () => {
      // A publish between two deliveries must not move an admitted call onto a newer Assistant
      // version than the Call that already exists and is already running.
      await registerNumber("+14155550402", { assistantId });
      const providerCallId = `CA_ver${Date.now()}`;
      const first = await deliver(providerCallId, "+14155550402");
      expect(first.kind).toBe("answer");
      if (first.kind !== "answer") return;

      const [before] = await sql<{ v: string }[]>`
        SELECT resolved_assistant_version_id AS v FROM calls WHERE id = ${first.callId}
      `;

      // Publish a new version of the same Assistant.
      const patched = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
      });
      await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
        headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
      });

      const second = await deliver(providerCallId, "+14155550402");
      expect(second).toMatchObject({ kind: "answer", callId: first.callId, replayed: true });
      const [after] = await sql<{ v: string }[]>`
        SELECT resolved_assistant_version_id AS v FROM calls WHERE id = ${first.callId}
      `;
      expect(after!.v).toBe(before!.v);
    });

    it("does not guess while another delivery still holds the claim", async () => {
      // Mid-flight: the first delivery claimed the row and has not committed. Refusing would
      // decline a call about to be admitted; answering would connect one that may be refused.
      // Saying "cannot determine" is the only honest answer, and it is a temporary failure
      // rather than a customer-shaped refusal.
      const providerCallId = `CA_race${Date.now()}`;
      await sql`
        INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
        VALUES (${`inadm_race${Date.now()}`}, 'twilio', ${providerCallId}, 'admitting')
      `;
      const outcome = await deliver(providerCallId, "+14155550400");
      expect(outcome).toMatchObject({
        kind: "refuse", disposition: "temporary_failure", code: "admission_unavailable",
      });
    });

    it("records how long the decision took", async () => {
      await registerNumber("+14155550403", { assistantId });
      const providerCallId = `CA_lat${Date.now()}`;
      await deliver(providerCallId, "+14155550403");

      const [row] = await sql<{ admission_duration_ms: number | null }[]>`
        SELECT admission_duration_ms FROM inbound_call_admissions
         WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
      `;
      // Measured on the row that is written anyway, so p50/p95/p99 cost nothing extra to read.
      expect(row!.admission_duration_ms).not.toBeNull();
      expect(row!.admission_duration_ms!).toBeGreaterThanOrEqual(0);
    });
  });
});
