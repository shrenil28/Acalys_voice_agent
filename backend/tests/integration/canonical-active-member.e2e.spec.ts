import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callHandoffBoundaries, callRuntimeArrivals, callRuntimeResolutions, runtimeSessions,
} from "../../src/common/db/schema.js";
import {
  CanonicalActiveMemberService,
} from "../../src/modules/runtime/effective-member/canonical-active-member.service.js";
import { ArrivalFreezeService } from "../../src/modules/runtime/arrivals/arrival-freeze.service.js";
import { ContextSnapshotService } from "../../src/modules/runtime/context-history/context-snapshot.service.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import {
  RuntimeSquadResolutionService, deriveTransientSquadId, normalizeTransientSquadForAdmission,
} from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { deriveEffectiveRecordingPlan } from "../../src/modules/runtime/recording/recording-plan.js";
import type { RuntimeExecutionAuthority } from "../../src/modules/runtime/runtime-execution-fence.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * C.5 — one canonical answer to "who is serving this Call right now".
 *
 * The chain, every link exact:
 *
 *   latest COMPLETED boundary -> its arrival -> the frozen node and member it names
 *
 * The property that makes the consumer migration safe: a consumer must behave identically
 * however the member was reached. Whether the node was admitted, reachable, transient or
 * dynamically routed is invisible above the resolver.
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
    return { dispatchId: `AD_cam_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("canonical active member", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let canonical: CanonicalActiveMemberService;
  let arrivals: ArrivalFreezeService;
  let snapshots: ContextSnapshotService;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let resolution: RuntimeSquadResolutionService;
  let cookie: string;
  let orgId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    canonical = app.get(CanonicalActiveMemberService);
    arrivals = app.get(ArrivalFreezeService);
    snapshots = app.get(ContextSnapshotService);
    executions = app.get(RuntimeExecutionService);
    resolution = app.get(RuntimeSquadResolutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "canonical-member@example.com", password: PASSWORD, organizationName: "Canonical Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  async function assistant(name: string, recording: boolean): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie },
      payload: { name: `${name} ${Math.random().toString(36).slice(2, 7)}` },
    });
    const created2 = json<any>(created);
    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${created2.id}/advanced`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { recordingEnabled: recording },
    });
    expect(advanced.statusCode).toBe(200);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${created2.id}/publish`,
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return created2.id as string;
  }

  /** A Call admitted into a Squad, with a claimed execution. */
  async function admitted(
    label: string,
    members: Array<{ name: string; recording: boolean }>,
    options: { leaseMs?: number } = {},
  ) {
    const ids: Record<string, string> = {};
    for (const m of members) ids[m.name] = await assistant(`${label} ${m.name}`, m.recording);
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `${label} ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: members[0]!.name,
        members: members.map((m) => ({ assistantId: ids[m.name], memberName: m.name })),
      },
    });
    expect(created.statusCode).toBe(201);
    const squadId = json<any>(created).id as string;

    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    const callBody = json<any>(call);
    const callId = callBody.id as string;

    const provisioned = await provisioning.provision({
      attemptId: `att_${label}`, callId, orgId,
      providerIdempotencyKey: `acalys-call-${callId}`,
      runtime: {
        assistantVersionId: callBody.resolvedAssistantVersionId,
        assistantVersion: callBody.resolvedAssistantVersion,
        toolVersions: [],
      },
    } as unknown as TransportDispatchInput);
    const claim = await executions.claim(
      provisioned.id, `w-${label}`, `j-${label}`,
      options.leaseMs ? { leaseMs: options.leaseMs } : {},
    );
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id, attempt: claim.attempt,
      workerId: `w-${label}`, jobId: `j-${label}`, leaseToken: claim.leaseToken,
    };
    const graph = await resolution.resolveFrozenSquad(orgId, callId, squadId);
    const memberAssistantIds = ids;
    const entry = graph.members.find((m) => m.memberName === members[0]!.name)!;
    return {
      callId, squadId, authority, claim, graph, memberAssistantIds,
      entry: {
        memberName: entry.memberName, snapshot: entry.snapshot,
        assistantVersionId: entry.assistantVersionId,
      },
    };
  }

  /** Turn recording on for a published Assistant and publish again. */
  async function republishWithRecording(assistantId: string): Promise<boolean> {
    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
    });
    if (current.statusCode !== 200) return false;
    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { recordingEnabled: true },
    });
    if (advanced.statusCode !== 200) return false;
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    return published.statusCode === 200;
  }

  /** Freeze an arrival and complete a boundary for it, i.e. a transfer that linearized. */
  async function transfer(ctx: Awaited<ReturnType<typeof admitted>>, input: {
    toMemberName: string; handoffNumber: number; toolCallId: string; complete?: boolean;
  }) {
    const arrival = await arrivals.freeze(ctx.authority, {
      orgId, callId: ctx.callId, sourceHandoffGeneration: input.handoffNumber - 1,
      toolCallId: input.toolCallId, origin: "admitted", destinationKind: "squad",
      sourceMemberName: ctx.entry.memberName,
      frozenInputs: {
        resolvedMemberName: input.toMemberName,
        resolvedSquadNodeKey: ctx.squadId,
      },
    });
    await snapshots.prepare({
      authority: ctx.authority, orgId, callId: ctx.callId,
      handoffNumber: input.handoffNumber, executionAttempt: ctx.authority.attempt,
      fromMemberName: ctx.entry.memberName, toMemberName: input.toMemberName,
      contextPlanType: "last-n", contextPlanSafeParameters: {},
      outgoingGenerationLastCommitOrdinal: 0, projectedMessageIds: [],
      arrivalId: arrival.id,
    });
    if (input.complete !== false) {
      await snapshots.complete({
        authority: ctx.authority, orgId, callId: ctx.callId, handoffNumber: input.handoffNumber,
      });
    }
    return arrival;
  }

  it("serves the admitted entry member before any handoff completes", async () => {
    const ctx = await admitted("entry", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    const active = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(active.memberName).toBe("a");
    expect(active.source).toBe("admitted_entry");
    expect(active.arrivalId).toBeNull();
  });

  it("serves the member a completed arrival names", async () => {
    const ctx = await admitted("completed", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    const arrival = await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-1" });

    const active = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(active.memberName).toBe("b");
    expect(active.arrivalId).toBe(arrival.id);
    expect(active.source).toBe("completed_arrival");
    // And the policy follows the member, not the entry.
    expect(deriveEffectiveRecordingPlan({
      assistantVersionId: active.assistantVersionId, snapshot: active.snapshot,
    }).recordingEnabled).toBe(false);
  });

  it("keeps the source member active while a boundary is only prepared", async () => {
    // A prepared boundary records that a transfer was ABOUT to be attempted. Treating it as a
    // transition would hand the Call to a member it never reached.
    const ctx = await admitted("prepared", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-1", complete: false });

    const active = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(active.memberName).toBe("a");
    expect(active.source).toBe("admitted_entry");
  });

  it("never activates an orphan arrival", async () => {
    // Frozen, then the Call aborted before any boundary referenced it. It is evidence of an
    // attempt, and must not serve the caller.
    const ctx = await admitted("orphan", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    await arrivals.freeze(ctx.authority, {
      orgId, callId: ctx.callId, sourceHandoffGeneration: 0, toolCallId: "tc-orphan",
      origin: "admitted", destinationKind: "squad", sourceMemberName: "a",
      frozenInputs: { resolvedMemberName: "b", resolvedSquadNodeKey: ctx.squadId },
    });
    const active = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(active.memberName).toBe("a");
    expect(active.arrivalId).toBeNull();
  });

  it("follows the latest completed handoff, not the newest arrival", async () => {
    // A later arrival exists but never completed. The Call is served by the last transition that
    // actually linearized.
    const ctx = await admitted("latest", [
      { name: "a", recording: true }, { name: "b", recording: false }, { name: "c", recording: true },
    ]);
    await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-1" });
    await transfer(ctx, { toMemberName: "c", handoffNumber: 2, toolCallId: "tc-2", complete: false });

    const active = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(active.memberName).toBe("b");
  });

  it("fails closed on a completed handoff that names no arrival", async () => {
    // Exposed by a surviving mutation. Skipping such a boundary would fall back to an EARLIER
    // member or to the entry member -- both of which claim the Call is served by someone it
    // demonstrably left. Only pre-C.4D boundaries can be in this state, which is precisely where
    // a quiet wrong answer would do the most damage.
    const ctx = await admitted("dangling", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-1" });
    await db.db.execute(sql`
      UPDATE call_handoff_boundaries SET arrival_id = NULL WHERE call_id = ${ctx.callId}
    `);
    await expect(canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry }))
      .rejects.toMatchObject({ code: "RUNTIME_ACTIVE_MEMBER_UNATTRIBUTABLE" });

    // Non-vacuity: the boundary really is completed, so this is the dangerous case and not a
    // Call that simply never transferred.
    const [row] = await db.db.select().from(callHandoffBoundaries)
      .where(eq(callHandoffBoundaries.callId, ctx.callId)).limit(1);
    expect(row!.state).toBe("completed");
  });

  it("is unaffected by a republish of the member's Assistant", async () => {
    // The node is frozen. A control-plane edit after admission cannot reach a running Call.
    const ctx = await admitted("republish", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-1" });
    const before = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });

    // Republish the member's Assistant with recording turned ON. Asserted rather than
    // conditional: a lookup that quietly found nothing would make this test pass without ever
    // republishing anything.
    const republished = await republishWithRecording(ctx.memberAssistantIds.b!);
    expect(republished).toBe(true);

    const after = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(after.assistantVersionId).toBe(before.assistantVersionId);
    expect(deriveEffectiveRecordingPlan({
      assistantVersionId: after.assistantVersionId, snapshot: after.snapshot,
    }).recordingEnabled).toBe(false);
  });

  it("distinguishes the same member name across admitted and transient nodes", async () => {
    // THE discriminator for the whole phase. `specialist` exists in the admitted graph with one
    // policy and in an inline definition with another. Any name-only lookup, or any fallback to
    // the admitted graph, resolves the wrong member's policy -- and does so silently.
    const ctx = await admitted("samename", [
      { name: "entry", recording: true }, { name: "specialist", recording: true },
    ]);

    // An inline node whose `specialist` disables recording.
    const inlineSpecialist = {
      members: [{
        memberName: "specialist",
        assistant: {
          ...ctx.graph.members.find((m) => m.memberName === "specialist")!.snapshot,
          advanced: {
            ...ctx.graph.members.find((m) => m.memberName === "specialist")!.snapshot.advanced,
            recordingEnabled: false,
          },
        },
      }],
    };
    const digest = deriveTransientSquadId(inlineSpecialist);
    const normalized = await normalizeTransientSquadForAdmission(
      inlineSpecialist, async () => { throw new Error("no saved reference in this fixture"); },
    );
    await db.db.execute(sql`
      INSERT INTO call_runtime_squad_graphs
        (id, org_id, call_id, squad_id, transient_digest, origin, entry_member_name,
         members_overrides, variables, policy, members, squad_revision)
      VALUES (${"crsg_" + digest.slice(4, 20)}, ${orgId}, ${ctx.callId}, ${null}, ${digest},
              ${"transient"}, ${"specialist"}, ${"{}"}::jsonb, ${"[]"}::jsonb, ${"{}"}::jsonb,
              ${JSON.stringify(normalized.members.map((m) => ({
                memberName: m.memberName, assistantId: null, assistantVersionId: null,
                transientAssistant: m.snapshot, assistantOverrides: m.assistantOverrides,
                handoffTools: [],
              })))}::jsonb, ${null})
    `);

    // Stage 1: the admitted `specialist` -- recording ON.
    await transfer(ctx, { toMemberName: "specialist", handoffNumber: 1, toolCallId: "tc-admitted" });
    const admittedActive = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(admittedActive.squadNodeKey).toBe(ctx.squadId);
    expect(deriveEffectiveRecordingPlan({
      assistantVersionId: admittedActive.assistantVersionId, snapshot: admittedActive.snapshot,
    }).recordingEnabled).toBe(true);

    // Stage 2: the inline `specialist` -- same name, recording OFF.
    const arrival = await arrivals.freeze(ctx.authority, {
      orgId, callId: ctx.callId, sourceHandoffGeneration: 1, toolCallId: "tc-transient",
      origin: "transient", destinationKind: "squad", sourceMemberName: "specialist",
      frozenInputs: { resolvedMemberName: "specialist", resolvedSquadNodeKey: digest },
    });
    await snapshots.prepare({
      authority: ctx.authority, orgId, callId: ctx.callId, handoffNumber: 2,
      executionAttempt: ctx.authority.attempt, fromMemberName: "specialist",
      toMemberName: "specialist", contextPlanType: "last-n", contextPlanSafeParameters: {},
      outgoingGenerationLastCommitOrdinal: 0, projectedMessageIds: [], arrivalId: arrival.id,
    });
    await snapshots.complete({
      authority: ctx.authority, orgId, callId: ctx.callId, handoffNumber: 2,
    });

    const transientActive = await canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry });
    expect(transientActive.memberName).toBe("specialist");
    // Same NAME, different node, different policy. This is the assertion a name-only resolver
    // cannot satisfy.
    expect(transientActive.squadNodeKey).toBe(digest);
    expect(deriveEffectiveRecordingPlan({
      assistantVersionId: transientActive.assistantVersionId, snapshot: transientActive.snapshot,
    }).recordingEnabled).toBe(false);
  });

  it("fails closed for an arrival-capable Call whose boundary names no arrival, even with zero arrivals", async () => {
    // M13. The case the "does this Call own any arrivals" heuristic could not see: a Call
    // admitted under arrival semantics where a write regression means NO arrival was ever
    // recorded. Indistinguishable from a historical Call by arrival count alone, and absorbing
    // it as compatibility would hide a live defect.
    const ctx = await admitted("regressed", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    await snapshots.prepare({
      authority: ctx.authority, orgId, callId: ctx.callId, handoffNumber: 1,
      executionAttempt: ctx.authority.attempt, fromMemberName: "a", toMemberName: "b",
      contextPlanType: "last-n", contextPlanSafeParameters: {},
      outgoingGenerationLastCommitOrdinal: 0, projectedMessageIds: [], arrivalId: null,
    });
    await snapshots.complete({
      authority: ctx.authority, orgId, callId: ctx.callId, handoffNumber: 1,
    });

    // Non-vacuity: the Call really does own no arrivals, and really was admitted under C.4D.
    const owned = await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.callId, ctx.callId));
    expect(owned).toHaveLength(0);
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, ctx.callId));
    expect(resolution!.arrivalTruthVersion).toBe(1);

    await expect(canonical.resolveActive({ orgId, callId: ctx.callId, entry: ctx.entry }))
      .rejects.toMatchObject({ code: "RUNTIME_ACTIVE_MEMBER_UNATTRIBUTABLE" });
  });

  it("stays readable for a Call admitted before arrival truth existed", async () => {
    // M14. The same shape as M13 -- completed boundary, no arrival, zero arrivals owned -- but
    // from a Call that predates the semantics. Here the boundary's member name is the only
    // information that exists, and it is sound because leaving the admitted graph is what would
    // have produced an arrival.
    //
    // Built by direct SQL rather than by editing a modern Call: `call_runtime_resolutions` is
    // immutable, and a historical Call is precisely one whose resolution was written without the
    // version. Faking it by UPDATE would also be testing a state the database forbids.
    const ctx = await admitted("legacy-src", [{ name: "a", recording: true }, { name: "b", recording: false }]);
    const [source] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, ctx.callId));
    const legacyCallId = `call_legacy_${Math.random().toString(36).slice(2, 10)}`;

    /**
     * One transaction, because a non-terminal web Call must own a dispatcher job. The Call is
     * only a valid row once it has walked to a terminal state, so every step has to land before
     * commit -- the same constraint the upgrade rehearsal had to satisfy.
     */
    await db.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO calls (id, org_id, created_by_actor_type, type, status, assistant_id,
                           resolved_assistant_version_id, resolved_assistant_version_label)
        VALUES (${legacyCallId}, ${orgId}, ${"user"}, ${"webCall"}, ${"queued"},
                ${source!.assistantId}, ${source!.assistantVersionId}, ${source!.assistantVersionLabel})
      `);
      // The resolution WITHOUT a version -- what a pre-C.4D admission wrote.
      await tx.execute(sql`
        INSERT INTO call_runtime_resolutions
          (id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
           selected_by, tool_versions, squad_id, squad_entry_member_name, squad_overrides,
           squad_variables, squad_policy, squad_members, arrival_truth_version)
        VALUES (${legacyCallId + "_res"}, ${orgId}, ${legacyCallId}, ${source!.assistantId},
                ${source!.assistantVersionId}, ${source!.assistantVersionLabel}, ${source!.selectedBy},
                ${JSON.stringify(source!.toolVersions)}::jsonb, ${source!.squadId},
                ${source!.squadEntryMemberName}, ${JSON.stringify(source!.squadOverrides)}::jsonb,
                ${JSON.stringify(source!.squadVariables)}::jsonb, ${JSON.stringify(source!.squadPolicy)}::jsonb,
                ${JSON.stringify(source!.squadMembers)}::jsonb, ${null})
      `);
      await tx.execute(sql`
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, actor_type)
        VALUES (${legacyCallId + "_t1"}, ${orgId}, ${legacyCallId}, 1, NULL, ${"queued"}, ${"user"})
      `);
      await tx.execute(sql`
        UPDATE calls SET status = ${"ended"}, ended_at = now(), ended_reason = ${"customer-ended-call"}
        WHERE id = ${legacyCallId}
      `);
      await tx.execute(sql`
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, actor_type)
        VALUES (${legacyCallId + "_t2"}, ${orgId}, ${legacyCallId}, 2, ${"queued"}, ${"ended"}, ${"user"})
      `);
      await tx.execute(sql`
        INSERT INTO call_handoff_boundaries
          (id, org_id, call_id, state, handoff_number, from_member_name, to_member_name,
           context_plan_type, boundary_execution_attempt, arrival_id)
        VALUES (${legacyCallId + "_b1"}, ${orgId}, ${legacyCallId}, ${"completed"}, 1, ${"a"}, ${"b"},
                ${"last-n"}, 1, ${null})
      `);
    });

    // Non-vacuity: genuinely a historical Call, and genuinely owning no arrivals.
    const [legacyResolution] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, legacyCallId));
    expect(legacyResolution!.arrivalTruthVersion).toBeNull();
    expect(await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.callId, legacyCallId))).toHaveLength(0);

    const active = await canonical.resolveActive({
      orgId, callId: legacyCallId, entry: ctx.entry,
      resolveLegacyMember: (memberName) => {
        const found = ctx.graph.members.find((m) => m.memberName === memberName);
        return found ? { snapshot: found.snapshot, assistantVersionId: found.assistantVersionId } : undefined;
      },
    });
    expect(active.memberName).toBe("b");
    expect(active.source).toBe("pre_arrival_boundary");
    expect(active.arrivalId).toBeNull();
  });

  it("reconstructs the active member after a worker restart, from PostgreSQL alone", async () => {
    /**
     * The crash-recovery property the whole spine exists for.
     *
     * A worker that dies mid-Call leaves nothing behind but rows. Its successor must arrive at
     * the same member, with the same frozen policy, without any in-memory state and without
     * re-asking the control plane. If reconstruction needed anything the database does not hold,
     * a restart would silently resume the Call under a different configuration.
     */
    // A deliberately tiny lease: ownership cannot be taken from a live attempt, so an expired
    // lease is the only way a restart is representable. Moving the lease backwards is refused by
    // the schema outright.
    const ctx = await admitted("restart", [
      { name: "a", recording: true }, { name: "b", recording: false },
    ], { leaseMs: 1 });
    // A transfer the first worker performed and completed.
    const arrival = await transfer(ctx, { toMemberName: "b", handoffNumber: 1, toolCallId: "tc-restart" });

    // The worker dies and a successor recovers the session.
    const [session] = await db.db.select().from(runtimeSessions)
      .where(eq(runtimeSessions.callId, ctx.callId)).limit(1);
    const successor = await executions.claim(session!.id, "w-successor", "j-successor");
    expect(successor.attempt).toBeGreaterThan(ctx.authority.attempt);

    /**
     * Reconstruction, with nothing carried over. The entry is read back from the frozen universe
     * rather than reused from the first worker's context, because a successor genuinely has to
     * find it -- passing the original object would test the test's memory, not the database.
     */
    const frozenGraph = await resolution.resolveFrozenSquad(orgId, ctx.callId, ctx.squadId);
    const entry = frozenGraph.members.find((m) => m.memberName === "a")!;
    const active = await canonical.resolveActive({
      orgId, callId: ctx.callId,
      entry: {
        memberName: entry.memberName, snapshot: entry.snapshot,
        assistantVersionId: entry.assistantVersionId,
      },
    });

    // The successor lands on the member the Call actually left off with.
    expect(active.memberName).toBe("b");
    expect(active.arrivalId).toBe(arrival.id);
    expect(active.squadNodeKey).toBe(ctx.squadId);
    // With that member's own policy -- `b` disables recording, `a` enables it, so resuming as the
    // entry member would record a Call that must not be recorded.
    expect(deriveEffectiveRecordingPlan({
      assistantVersionId: active.assistantVersionId, snapshot: active.snapshot,
    }).recordingEnabled).toBe(false);
    // And the new attempt did not change identity: ownership answers who may write, never who
    // is being served.
    const [row] = await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.id, arrival.id));
    expect(row!.createdByExecutionAttempt).toBe(ctx.authority.attempt);
  });
});
