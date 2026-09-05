import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { deriveArrivalId, deriveArrivalOperationId } from "../../src/modules/runtime/arrivals/arrival-identity.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * C.4D Task 1 — arrival truth, proved against PostgreSQL rather than argued.
 *
 * Every invariant here is enforced by the database, so application code cannot be the only thing
 * standing between the runtime and a Call whose configuration history cannot be reconstructed.
 *
 * The governing direction:
 *
 *   tool invocation -> operation identity -> immutable arrival -> optional boundary -> number
 *
 * never the reverse.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

describe.sequential("call runtime arrivals", () => {
  let app: NestFastifyApplication;
  let db: Database;
  const orgs: Record<string, { cookie: string; orgId: string }> = {};
  const calls: Record<string, string> = {};

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** One published Assistant and one Call under it, through the real dashboard API. */
  async function makeCall(key: "a" | "b"): Promise<string> {
    const { cookie } = orgs[key]!;
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie },
      payload: { name: `Arrival ${key} ${Math.random().toString(36).slice(2, 8)}` },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(call.statusCode).toBe(201);
    return json<any>(call).id as string;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    // Calls are created through the real API rather than seeded: `calls` carries an
    // executable-resolution check, so hand-built rows would either fight that invariant or
    // weaken it, and the arrival FKs are only meaningful against genuine Calls.
    for (const [key, email] of [["a", "arrivals-a@example.com"], ["b", "arrivals-b@example.com"]] as const) {
      const signup = await inject({
        method: "POST", url: "/dashboard/v1/auth/signup",
        payload: { email, password: PASSWORD, organizationName: `Arrivals ${key}` },
      });
      expect(signup.statusCode).toBe(201);
      const cookie = sessionCookie(signup.headers["set-cookie"]);
      orgs[key] = { cookie, orgId: json<any>(signup).organization.id };
    }
    calls.one = await makeCall("a");
    calls.two = await makeCall("a");
    calls.other = await makeCall("b");
    calls.disc = await makeCall("a");
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  async function insertArrival(input: {
    id: string; orgId?: string; callId?: string; operationId: string;
    origin?: string; kind?: string; inputs?: Record<string, unknown>; fingerprint?: string;
  }) {
    return db.db.execute(sql`
      INSERT INTO call_runtime_arrivals
        (id, org_id, call_id, operation_id, origin, destination_kind, source_member_name,
         frozen_inputs, payload_fingerprint, created_by_execution_attempt)
      VALUES (
        ${input.id}, ${input.orgId ?? orgs.a!.orgId}, ${input.callId ?? calls.one!},
        ${input.operationId}, ${input.origin ?? "dynamic"}, ${input.kind ?? "squad"}, ${"a"},
        ${JSON.stringify(input.inputs ?? { squadId: "sq_1" })}::jsonb,
        ${input.fingerprint ?? "fp_1"}, ${1}
      )
    `);
  }

  async function insertBoundary(input: {
    id: string; handoffNumber: number; arrivalId?: string | null;
    orgId?: string; callId?: string;
  }) {
    return db.db.execute(sql`
      INSERT INTO call_handoff_boundaries
        (id, org_id, call_id, state, handoff_number, context_plan_type,
         boundary_execution_attempt, arrival_id)
      VALUES (
        ${input.id}, ${input.orgId ?? orgs.a!.orgId}, ${input.callId ?? calls.one!},
        ${"completed"}, ${input.handoffNumber}, ${"last-n"}, ${1}, ${input.arrivalId ?? null}
      )
    `);
  }

  const rejects = (p: Promise<unknown>) => p.then(() => "accepted" as const).catch(() => "rejected" as const);

  it("accepts an arrival", async () => {
    await insertArrival({ id: "cra_a1", operationId: "cao_op1" });
    const rows = await db.db.execute(sql`SELECT id FROM call_runtime_arrivals WHERE id = ${"cra_a1"}`);
    expect(rows as unknown as unknown[]).toHaveLength(1);
  });

  it("refuses a second arrival for the same logical handoff", async () => {
    // One arrival per invocation. This is what makes a replay find the committed fact instead
    // of writing a competing one.
    expect(await rejects(insertArrival({ id: "cra_a1_dup", operationId: "cao_op1" }))).toBe("rejected");
  });

  it("scopes operation identity to the Call", async () => {
    // The same operation id in a DIFFERENT Call is not a conflict -- the uniqueness is composite.
    expect(await rejects(insertArrival({
      id: "cra_a2", callId: calls.two!, operationId: "cao_op1",
    }))).toBe("accepted");
  });

  it("refuses a boundary pointing at another Call's arrival", async () => {
    // That arrival belongs to the second Call; this boundary is in the first.
    expect(await rejects(insertBoundary({
      id: "chb_x1", handoffNumber: 90, arrivalId: "cra_a2",
    }))).toBe("rejected");
  });

  it("refuses a boundary pointing at another org's arrival", async () => {
    await insertArrival({ id: "cra_a3", orgId: orgs.b!.orgId, callId: calls.other!, operationId: "cao_op3" });
    expect(await rejects(insertBoundary({
      id: "chb_x2", handoffNumber: 91, orgId: orgs.a!.orgId, callId: calls.other!, arrivalId: "cra_a3",
    }))).toBe("rejected");
  });

  it("lets one boundary reference its arrival", async () => {
    expect(await rejects(insertBoundary({
      id: "chb_ok", handoffNumber: 1, arrivalId: "cra_a1",
    }))).toBe("accepted");
  });

  it("refuses a second boundary reusing the same arrival", async () => {
    // One frozen arrival cannot authorize two structural transfers.
    expect(await rejects(insertBoundary({
      id: "chb_dup", handoffNumber: 2, arrivalId: "cra_a1",
    }))).toBe("rejected");
  });

  it("allows an arrival with no boundary at all", async () => {
    // An aborted attempt. Legal by design, and exactly analogous to a `prepared` boundary that
    // never reached `completed`.
    await insertArrival({ id: "cra_orphan", operationId: "cao_orphan" });
    const rows = await db.db.execute(sql`
      SELECT a.id FROM call_runtime_arrivals a
      LEFT JOIN call_handoff_boundaries b ON b.arrival_id = a.id
      WHERE a.id = ${"cra_orphan"} AND b.id IS NULL
    `);
    expect(rows as unknown as unknown[]).toHaveLength(1);
  });

  it("refuses to update an arrival", async () => {
    // A retry READS a committed arrival. There is deliberately no update path for one.
    expect(await rejects(db.db.execute(sql`
      UPDATE call_runtime_arrivals SET payload_fingerprint = ${"fp_2"} WHERE id = ${"cra_a1"}
    `))).toBe("rejected");
  });

  it("refuses to delete an arrival", async () => {
    expect(await rejects(db.db.execute(sql`
      DELETE FROM call_runtime_arrivals WHERE id = ${"cra_a1"}
    `))).toBe("rejected");
  });

  it("keeps pre-C.4D boundaries valid with no arrival", async () => {
    expect(await rejects(insertBoundary({
      id: "chb_legacy", handoffNumber: 50, arrivalId: null,
    }))).toBe("accepted");
  });

  it("refuses an unknown origin or destination kind", async () => {
    expect(await rejects(insertArrival({ id: "cra_bad1", operationId: "cao_b1", origin: "guessed" }))).toBe("rejected");
    expect(await rejects(insertArrival({ id: "cra_bad2", operationId: "cao_b2", kind: "workflow" }))).toBe("rejected");
  });

  it("does not let an aborted attempt capture the next handoff number", async () => {
    // THE discriminator for this whole design.
    //
    // Both invocations happen at source generation 2, and no boundary exists between them, so
    // `handoffsSoFar + 1` is the same value for both. Had arrival identity been keyed on that
    // number, H2 would either have reused H1's destination B or overwritten it with C.
    const orgId = orgs.a!.orgId;
    const callId = calls.disc!;
    const h1 = { orgId, callId, sourceHandoffGeneration: 2, toolCallId: "tc-1" };
    const h2 = { orgId, callId, sourceHandoffGeneration: 2, toolCallId: "tc-2" };

    // H1 resolves B, freezes -- then the Call aborts before the boundary is prepared.
    await insertArrival({
      id: deriveArrivalId(h1), callId, operationId: deriveArrivalOperationId(h1),
      inputs: { squadId: "squad_B" }, fingerprint: "fp_B",
    });

    // H2 is a NEW model invocation resolving C, and it completes.
    await insertArrival({
      id: deriveArrivalId(h2), callId, operationId: deriveArrivalOperationId(h2),
      inputs: { squadId: "squad_C" }, fingerprint: "fp_C",
    });
    await insertBoundary({
      id: "chb_disc3", callId, handoffNumber: 3, arrivalId: deriveArrivalId(h2),
    });

    expect(deriveArrivalOperationId(h1)).not.toBe(deriveArrivalOperationId(h2));

    const [boundary] = await db.db.execute(sql`
      SELECT a.frozen_inputs ->> 'squadId' AS "squadId"
      FROM call_handoff_boundaries b
      JOIN call_runtime_arrivals a ON a.id = b.arrival_id
      WHERE b.id = ${"chb_disc3"}
    `) as unknown as Array<{ squadId: string }>;
    // The completed transfer names C, and B survives untouched as evidence of the attempt.
    expect(boundary!.squadId).toBe("squad_C");
    const [orphan] = await db.db.execute(sql`
      SELECT frozen_inputs ->> 'squadId' AS "squadId" FROM call_runtime_arrivals
      WHERE id = ${deriveArrivalId(h1)}
    `) as unknown as Array<{ squadId: string }>;
    expect(orphan!.squadId).toBe("squad_B");
  });

  it("refuses to hard-delete a Call that owns arrivals, as it does for any Call", async () => {
    // Executed rather than reasoned about, and it corrected the design. `0049` assumed a cascade
    // would remove arrivals without firing their row trigger; cascades DO fire row triggers, so
    // the first instinct was to add a pg_trigger_depth() escape for retention.
    //
    // That would have been wrong. `call_state_transitions` (0011) already rejects every delete
    // unconditionally, so a Call cannot be hard-deleted in this schema AT ALL -- with or without
    // arrivals. Retention here is not delete-based, and giving arrivals an escape the Call's own
    // transition log does not have would make them the weakest link in Call history.
    const callId = await makeCall("a");
    await insertArrival({ id: "cra_ret1", callId, operationId: "cao_ret1" });
    expect(await rejects(db.db.execute(sql`DELETE FROM calls WHERE id = ${callId}`))).toBe("rejected");
    // The arrival is untouched, and so is the Call.
    const rows = await db.db.execute(sql`
      SELECT id FROM call_runtime_arrivals WHERE id = ${"cra_ret1"}
    `);
    expect(rows as unknown as unknown[]).toHaveLength(1);
  });

  it("refuses a hard organization delete the same way", async () => {
    // The cascade reaches Calls, and stops at the same append-only boundary.
    expect(await rejects(db.db.execute(sql`
      DELETE FROM organizations WHERE id = ${orgs.a!.orgId}
    `))).toBe("rejected");
  });

  it("still refuses a direct arrival delete while the Call is alive", async () => {
    // The row can never be removed on its own, which is the property the trigger exists for.
    const callId = await makeCall("a");
    await insertArrival({ id: "cra_ret3", callId, operationId: "cao_ret3" });
    expect(await rejects(db.db.execute(sql`
      DELETE FROM call_runtime_arrivals WHERE id = ${"cra_ret3"}
    `))).toBe("rejected");
  });
});
