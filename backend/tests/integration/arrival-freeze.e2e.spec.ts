import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeArrivals } from "../../src/common/db/schema.js";
import {
  ArrivalFreezeService, type FreezeArrivalInput,
} from "../../src/modules/runtime/arrivals/arrival-freeze.service.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type { RuntimeExecutionAuthority } from "../../src/modules/runtime/runtime-execution-fence.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * C.4D Task 2 — freezing what a handoff arrived at, before the transfer is allowed to happen.
 *
 * Two questions are deliberately kept apart, and most of these tests exist to prove the runtime
 * never conflates them:
 *
 *   operation id   is this the same logical handoff?
 *   fingerprint    is this caller claiming the same immutable fact?
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_fr_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("arrival freeze", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let freeze: ArrivalFreezeService;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let cookie: string;
  let orgId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    // Resolved from the container, not constructed by hand: a direct-construction test has
    // hidden a DI bug in this project before, where the unit suite passed against a build that
    // could not boot.
    freeze = app.get(ArrivalFreezeService);
    executions = app.get(RuntimeExecutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "arrival-freeze@example.com", password: PASSWORD, organizationName: "Freeze Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** A live Call with a claimed execution, i.e. a worker that legitimately owns it. */
  async function liveCall(label: string, options: { leaseMs?: number } = {}) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: `Freeze ${label}` },
    });
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    const call = json<any>(createdCall);
    const provisioned = await provisioning.provision({
      attemptId: `att_${label}`, callId: call.id, orgId,
      providerIdempotencyKey: `acalys-call-${call.id}`,
      runtime: {
        assistantVersionId: call.resolvedAssistantVersionId,
        assistantVersion: call.resolvedAssistantVersion, toolVersions: [],
      },
    } as TransportDispatchInput);
    const claim = await executions.claim(
      provisioned.id, `w-${label}`, `j-${label}`, options.leaseMs ? { leaseMs: options.leaseMs } : {},
    );
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id, attempt: claim.attempt,
      workerId: `w-${label}`, jobId: `j-${label}`, leaseToken: claim.leaseToken,
    };
    return { callId: call.id as string, sessionId: provisioned.id, authority };
  }

  function input(callId: string, over: Partial<FreezeArrivalInput> = {}): FreezeArrivalInput {
    return {
      orgId, callId, sourceHandoffGeneration: 1, toolCallId: "tc-1",
      origin: "dynamic", destinationKind: "squad", sourceMemberName: "a",
      frozenInputs: { squadId: "sq_1" }, ...over,
    };
  }

  async function arrivalCount(callId: string): Promise<number> {
    const rows = await db.db.select().from(callRuntimeArrivals).where(eq(callRuntimeArrivals.callId, callId));
    return rows.length;
  }

  it("freezes an arrival for a live execution", async () => {
    const { callId, authority } = await liveCall("ok");
    const arrival = await freeze.freeze(authority, input(callId));
    expect(arrival.id).toMatch(/^cra_/);
    expect(arrival.operationId).toMatch(/^cao_/);
    expect(await arrivalCount(callId)).toBe(1);
  });

  it("replays the committed arrival for the same logical handoff", async () => {
    const { callId, authority } = await liveCall("replay");
    const first = await freeze.freeze(authority, input(callId));
    const second = await freeze.freeze(authority, input(callId));
    expect(second.id).toBe(first.id);
    expect(second.payloadFingerprint).toBe(first.payloadFingerprint);
    // One logical handoff, one immutable fact -- not a second row claiming the same transfer.
    expect(await arrivalCount(callId)).toBe(1);
  });

  it("treats a later invocation as a new arrival, not a retry", async () => {
    // Same source member, same destination, different tool call. That is a NEW handoff.
    const { callId, authority } = await liveCall("new-invocation");
    await freeze.freeze(authority, input(callId, { toolCallId: "tc-1" }));
    await freeze.freeze(authority, input(callId, { toolCallId: "tc-2" }));
    expect(await arrivalCount(callId)).toBe(2);
  });

  it("refuses a conflicting frozen input for the same handoff", async () => {
    const { callId, authority } = await liveCall("conflict-inputs");
    await freeze.freeze(authority, input(callId));
    await expect(freeze.freeze(authority, input(callId, { frozenInputs: { squadId: "sq_2" } })))
      .rejects.toMatchObject({ code: "RUNTIME_ARRIVAL_CONFLICT" });
    expect(await arrivalCount(callId)).toBe(1);
  });

  it("refuses a changed destination kind for the same handoff", async () => {
    // The fingerprint covers every immutable semantic field, so identical inputs under a
    // different kind are NOT the same fact. C.1's discrimination must never be inferrable.
    const { callId, authority } = await liveCall("conflict-kind");
    await freeze.freeze(authority, input(callId));
    await expect(freeze.freeze(authority, input(callId, { destinationKind: "assistant" })))
      .rejects.toMatchObject({ code: "RUNTIME_ARRIVAL_CONFLICT" });
  });

  it("refuses a changed origin for the same handoff", async () => {
    const { callId, authority } = await liveCall("conflict-origin");
    await freeze.freeze(authority, input(callId));
    await expect(freeze.freeze(authority, input(callId, { origin: "transient" })))
      .rejects.toMatchObject({ code: "RUNTIME_ARRIVAL_CONFLICT" });
  });

  it("keeps logical identity independent of the execution attempt", async () => {
    // A recovered worker retrying one logical handoff must find the SAME arrival. Ownership
    // answers "may this worker commit?"; it must never answer "which handoff is this?".
    const { callId, sessionId, authority } = await liveCall("attempt", { leaseMs: 1 });
    const first = await freeze.freeze(authority, input(callId));

    const takeover = await executions.claim(sessionId, "w-recovered", "j-recovered");
    expect(takeover.attempt).toBe(authority.attempt + 1);
    const recovered: RuntimeExecutionAuthority = {
      sessionId, attempt: takeover.attempt,
      workerId: "w-recovered", jobId: "j-recovered", leaseToken: takeover.leaseToken,
    };

    const second = await freeze.freeze(recovered, input(callId));
    expect(second.id).toBe(first.id);
    expect(await arrivalCount(callId)).toBe(1);
    // The row still records the attempt that established it, as provenance only.
    const [row] = await db.db.select().from(callRuntimeArrivals).where(eq(callRuntimeArrivals.id, first.id));
    expect(row!.createdByExecutionAttempt).toBe(authority.attempt);
  });

  it("refuses a stale execution and writes nothing", async () => {
    const { callId, sessionId, authority } = await liveCall("stale", { leaseMs: 1 });
    await executions.claim(sessionId, "w-successor", "j-successor");
    await expect(freeze.freeze(authority, input(callId))).rejects.toThrow();
    // The fence is ahead of the write, not a cleanup after one.
    expect(await arrivalCount(callId)).toBe(0);
  });

  it("commits exactly one arrival when the same handoff is frozen concurrently", async () => {
    // Idempotency must not rest on read-then-write: both callers would observe no row.
    const { callId, authority } = await liveCall("race");
    const results = await Promise.all([
      freeze.freeze(authority, input(callId)),
      freeze.freeze(authority, input(callId)),
    ]);
    expect(results[0]!.id).toBe(results[1]!.id);
    expect(results[0]!.payloadFingerprint).toBe(results[1]!.payloadFingerprint);
    expect(await arrivalCount(callId)).toBe(1);
  });

  it("lets one fact win when concurrent freezes disagree, leaving no mixed state", async () => {
    const { callId, authority } = await liveCall("race-conflict");
    const outcomes = await Promise.allSettled([
      freeze.freeze(authority, input(callId, { frozenInputs: { squadId: "sq_A" } })),
      freeze.freeze(authority, input(callId, { frozenInputs: { squadId: "sq_B" } })),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // One immutable fact, and it is one of the two proposed -- never a blend of them.
    const rows = await db.db.select().from(callRuntimeArrivals).where(eq(callRuntimeArrivals.callId, callId));
    expect(rows).toHaveLength(1);
    expect(["sq_A", "sq_B"]).toContain((rows[0]!.frozenInputs as { squadId: string }).squadId);
  });

  it("never stores a fingerprint that ignores a semantic field", async () => {
    // Guards the fingerprint's coverage directly: two arrivals differing only in origin must
    // not share a fingerprint, or a conflicting retry would look idempotent.
    const a = await liveCall("fp-a");
    const b = await liveCall("fp-b");
    const first = await freeze.freeze(a.authority, input(a.callId, { origin: "dynamic" }));
    const second = await freeze.freeze(b.authority, input(b.callId, { origin: "transient" }));
    expect(first.payloadFingerprint).not.toBe(second.payloadFingerprint);
  });

  it("refuses to freeze against a Call that was never provisioned", async () => {
    // A Call with no runtime session has no authority to check against, and the freeze must
    // refuse rather than invent one. Written without a conditional escape so it cannot pass by
    // skipping itself.
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Unprovisioned" },
    });
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(createdCall.statusCode).toBe(201);
    const callId = json<any>(createdCall).id as string;

    await expect(freeze.freeze(
      { sessionId: "rts_missing", attempt: 1, workerId: "w", jobId: "j", leaseToken: "t".repeat(43) },
      input(callId),
    )).rejects.toThrow();
    expect(await arrivalCount(callId)).toBe(0);
  });

  it("leaves the durable row unreadable as anything but the frozen fact", async () => {
    // A last direct check that the service never opened an update path.
    const { callId, authority } = await liveCall("immutable");
    const arrival = await freeze.freeze(authority, input(callId));
    await expect(db.db.execute(sql`
      UPDATE call_runtime_arrivals SET origin = ${"admitted"} WHERE id = ${arrival.id}
    `)).rejects.toThrow();
  });
});
