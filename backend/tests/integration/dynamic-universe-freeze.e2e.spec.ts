import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeSquadGraphs } from "../../src/common/db/schema.js";
import { DynamicUniverseFreezeService } from "../../src/modules/runtime/arrivals/dynamic-universe-freeze.service.js";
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
 * C.4D Task 4 — a routed Squad joins the Call's universe once, under live execution authority.
 *
 * This is the ONE place a node is admitted after admission, and it is not a return to live reads.
 * A routing server's answer does not exist until the Call is running, so there is nothing frozen
 * to read instead; it is resolved exactly once here and read frozen forever after.
 *
 * The property these tests exist for: an HTTP request issued by a worker that has since lost the
 * Call may still return successfully. Its answer must be INERT, not merely refused later.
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
    return { dispatchId: `AD_dyn_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("dynamic universe freeze", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let freeze: DynamicUniverseFreezeService;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let cookie: string;
  let otherCookie: string;
  let orgId: string;
  let assistantId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    freeze = app.get(DynamicUniverseFreezeService);
    executions = app.get(RuntimeExecutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "dynamic-freeze@example.com", password: PASSWORD, organizationName: "Dynamic Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;

    const other = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "dynamic-other@example.com", password: PASSWORD, organizationName: "Dynamic Other" },
    });
    otherCookie = sessionCookie(other.headers["set-cookie"]);
    assistantId = await publishedAssistant(cookie, "Router");
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  async function publishedAssistant(who: string, name: string): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: who },
      payload: { name: `${name} ${Math.random().toString(36).slice(2, 7)}` },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: who, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  async function squad(who: string, who2: string, label: string): Promise<string> {
    const member = await publishedAssistant(who, `${label} M`);
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie: who },
      payload: {
        name: `${label} ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: "entry",
        members: [{ assistantId: member, memberName: "entry" }],
      },
    });
    expect(created.statusCode).toBe(201);
    return json<any>(created).id as string;
  }

  /** A live Call with a claimed execution -- a worker that legitimately owns it. */
  async function liveCall(label: string, options: { leaseMs?: number } = {}) {
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(createdCall.statusCode).toBe(201);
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

  async function dynamicNodes(callId: string) {
    const rows = await db.db.select().from(callRuntimeSquadGraphs)
      .where(eq(callRuntimeSquadGraphs.callId, callId));
    return rows.filter((row) => row.origin === "dynamic");
  }

  it("admits a routed Squad as a frozen node", async () => {
    const targetId = await squad(cookie, cookie, "Routed");
    const { callId, authority } = await liveCall("admit");

    const result = await freeze.admitRoutedSquad(authority, {
      orgId, callId, squadId: targetId, source: "web",
    });
    expect(result.created).toBe(true);

    const [node] = await dynamicNodes(callId);
    expect(node).toBeDefined();
    expect(node!.squadId).toBe(targetId);
    // A dynamic node names a real saved Squad, so it keeps the same coherence token a Squad
    // frozen at admission has.
    expect(node!.squadRevision).toBeGreaterThanOrEqual(1);
    expect(node!.transientDigest).toBeNull();
  });

  it("makes a late answer from a stale execution inert", async () => {
    // THE property. The routing request is allowed to have succeeded; what must not happen is
    // that its answer becomes Call truth after the worker lost the Call.
    const targetId = await squad(cookie, cookie, "Stale");
    const { callId, sessionId, authority } = await liveCall("stale", { leaseMs: 1 });
    await executions.claim(sessionId, "w-successor", "j-successor");

    await expect(freeze.admitRoutedSquad(authority, {
      orgId, callId, squadId: targetId, source: "web",
    })).rejects.toThrow();
    // Refused BEFORE the write, not cleaned up after it.
    expect(await dynamicNodes(callId)).toHaveLength(0);
  });

  it("replays one frozen answer rather than admitting a second", async () => {
    const targetId = await squad(cookie, cookie, "Replay");
    const { callId, authority } = await liveCall("replay");

    const first = await freeze.admitRoutedSquad(authority, { orgId, callId, squadId: targetId, source: "web" });
    const second = await freeze.admitRoutedSquad(authority, { orgId, callId, squadId: targetId, source: "web" });
    expect(first.created).toBe(true);
    // The Call already owns an answer for this Squad; the second admission does not replace it.
    expect(second.created).toBe(false);
    expect(await dynamicNodes(callId)).toHaveLength(1);
  });

  it("treats another tenant's Squad as one that does not exist", async () => {
    const foreign = await squad(otherCookie, otherCookie, "Foreign");
    const { callId, authority } = await liveCall("foreign");

    const foreignOutcome = await freeze.admitRoutedSquad(authority, {
      orgId, callId, squadId: foreign, source: "web",
    }).then(() => "admitted").catch((e: Error) => e.constructor.name);
    const missingOutcome = await freeze.admitRoutedSquad(authority, {
      orgId, callId, squadId: "sqd_not_real_at_all", source: "web",
    }).then(() => "admitted").catch((e: Error) => e.constructor.name);

    expect(foreignOutcome).toBe(missingOutcome);
    expect(foreignOutcome).not.toBe("admitted");
    expect(await dynamicNodes(callId)).toHaveLength(0);
  });

  it("refuses a Squad that changed while it was being admitted", async () => {
    // The coherence token, same as at admission: a node must describe a real point-in-time
    // control-plane state, not a blend of before and after.
    const targetId = await squad(cookie, cookie, "Coherence");
    const { callId, authority } = await liveCall("coherence");

    await expect(freeze.freezeSquad(authority, {
      orgId, callId,
      graph: {
        squadId: targetId, entryMemberName: "entry", members: [],
        overrides: {}, variables: [], policy: {},
        // A revision that is not the live one: what a caller would hold if the Squad were
        // edited between its read and this write.
        revision: 9_999,
      },
    })).rejects.toMatchObject({ code: "RUNTIME_DYNAMIC_SQUAD_INCOHERENT" });
    expect(await dynamicNodes(callId)).toHaveLength(0);
  });
});
