import { Inject, Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { assistantVersions, callRuntimeResolutions, calls, runtimeSessions } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { randomToken, sha256 } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { verifyAssistantVersionSnapshot } from "../assistants/assistant-version-integrity.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type { TransportDispatchInput, TransportStatusResult } from "../calls/call-transport-provider.js";
import { assertExecutablePipeline } from "./runtime-pipeline-support.js";
import { RuntimeToolResolutionService } from "./runtime-tool-resolution.service.js";
import { LiveKitRoomAdapterFactory } from "./livekit-room-adapter.factory.js";
import type { FrozenLiveKitProject } from "./livekit-project-resolver.service.js";
import { runtimeToolSetIssues } from "./runtime-tools.js";
import { RUNTIME_ROOM_ADAPTER, type RuntimeRoomAdapter } from "./runtime-room-adapter.js";
import {
  OutboundDialService,
  OutboundTrunkNotReadyError,
} from "../telephony/outbound/outbound-dial.service.js";

const PROVISION_LEASE_MS = 30_000;
const MAX_PROVISION_ATTEMPTS = 100;

type RuntimeSessionRow = typeof runtimeSessions.$inferSelect;
type ProvisionPlan = { row: RuntimeSessionRow; leaseToken: string | null; snapshot: AssistantVersionSnapshot };

/**
 * Owns provider provisioning for one immutable web Call execution.
 *
 * Only the durable Call dispatcher invokes this service. HTTP admission never creates rooms or
 * jobs, which prevents a participant-token request from racing the execution authority.
 */
@Injectable()
export class RuntimeProvisioningService {
  constructor(
    private readonly database: Database,
    @Inject(RUNTIME_ROOM_ADAPTER) private readonly rooms: RuntimeRoomAdapter,
    private readonly toolResolution: RuntimeToolResolutionService,
    /**
     * Optional, and its absence means something specific rather than being a convenience.
     *
     * Without a factory this deployment has exactly one project, so the injected adapter is
     * the answer for every organization -- which is both the pre-5b behaviour and what a test
     * driving a fake adapter wants. With one, an organization may have brought its own.
     */
    private readonly roomAdapters?: LiveKitRoomAdapterFactory,
    /**
     * Freezes the PSTN dial of an outbound phone Call with its runtime. Absent where outbound
     * calling is not wired (tests composing a web-only runtime), which refuses outbound Calls.
     */
    private readonly outboundDials?: OutboundDialService,
  ) {}

  /**
   * The adapter for this session's room.
   *
   * Resolved per organization and checked against the project the session FROZE. The injected
   * singleton is no longer the answer: with organizations able to bring their own project, one
   * adapter cannot address every room, and reaching for the wrong server finds nothing rather
   * than failing loudly.
   */
  /**
   * The account a NEW session is provisioned against, written with the row.
   *
   * All three columns move together: the address, the source, and -- for an organization
   * project -- the credential. Freezing the address alone was not enough to find the room
   * again, because two organizations can share a server with different keys.
   */
  private async freshProjectColumns(orgId: string): Promise<{
    providerServerUrl: string;
    providerProjectSource: "organization" | "platform";
    providerCredentialId: string | null;
  }> {
    if (!this.roomAdapters) {
      // No factory: one project, the injected adapter, and nothing to identify beyond it.
      return {
        providerServerUrl: this.rooms.serverUrl,
        providerProjectSource: "platform",
        providerCredentialId: null,
      };
    }
    const project = await this.roomAdapters.projectFor(orgId);
    return {
      providerServerUrl: project.url,
      providerProjectSource: project.source,
      providerCredentialId: project.credentialId ?? null,
    };
  }

  private async adapterFor(orgId: string, frozen: FrozenLiveKitProject): Promise<RuntimeRoomAdapter> {
    if (!this.roomAdapters) return this.rooms;
    return this.roomAdapters.forFrozenProject(orgId, frozen);
  }

  async provision(input: TransportDispatchInput): Promise<RuntimeSessionRow> {
    let plan: ProvisionPlan;
    try {
      plan = await this.claim(input);
    } catch (error) {
      // The claim rolled back; the request to build the outbound path must not roll back with it.
      if (error instanceof OutboundTrunkNotReadyError && this.outboundDials) await this.outboundDials.requestTrunk(error);
      throw error;
    }
    if (!plan.leaseToken) return plan.row;

    const metadata = JSON.stringify({ sessionId: plan.row.id });
    try {
      // Checked before any provider resource exists. A reusable Tool this deployment cannot
      // run is refused here, where the failure is a Call that never starts -- rather than
      // discovered mid-conversation, or silently dropped so the model promises a caller
      // something that never happens.
      const tools = await this.toolResolution.resolve(input.orgId, input.callId);
      const nameIssues = runtimeToolSetIssues(plan.snapshot, tools.executable, tools.voicemail, tools.control);
      if (tools.unresolvable.length > 0 || nameIssues.length > 0) {
        throw new ApiError(
          409,
          "RUNTIME_PIPELINE_UNSUPPORTED",
          "The Call references Tools that this runtime deployment cannot execute.",
          { unresolvable: tools.unresolvable, nameIssues },
        );
      }
      // The organization's project, and the same adapter for both calls below: the room and
      // the agent dispatch that answers it must exist on ONE server, or the dispatch waits in
      // a project the room is not in.
      const rooms = await this.adapterFor(input.orgId, frozenProjectOf(plan.row));
      await rooms.ensureRoom({ roomName: plan.row.providerRoomName, metadata });
      const config = env();
      const dispatch = await rooms.ensureAgentDispatch({
        roomName: plan.row.providerRoomName,
        agentName: config.RUNTIME_AGENT_NAME,
        ...(config.RUNTIME_AGENT_DEPLOYMENT ? { deployment: config.RUNTIME_AGENT_DEPLOYMENT } : {}),
        metadata,
      });
      const completed = await this.complete(plan.row, plan.leaseToken, dispatch.dispatchId);
      if (completed.state === "ended") {
        await rooms.deleteAgentDispatch(dispatch.dispatchId, completed.providerRoomName).catch(() => undefined);
        await rooms.deleteRoom(completed.providerRoomName).catch(() => undefined);
        throw Errors.conflict("CALL_ALREADY_ENDED", "The Call ended while its runtime was being provisioned.");
      }
      return completed;
    } catch (error) {
      await this.recordFailure(plan.row, plan.leaseToken, error);
      throw error;
    }
  }

  async status(
    providerIdempotencyKey: string,
    providerDispatchId: string | null,
    options: { workerStartTimeoutMs?: number } = {},
  ): Promise<TransportStatusResult> {
    const workerStartTimeoutMs = options.workerStartTimeoutMs ?? env().RUNTIME_WORKER_START_TIMEOUT_SECONDS * 1_000;
    if (!Number.isInteger(workerStartTimeoutMs) || workerStartTimeoutMs < 0 || workerStartTimeoutMs > 900_000) {
      throw Errors.validation({ workerStartTimeoutMs: "Runtime worker start timeout must be 0-900000 milliseconds." });
    }
    let [row] = await this.database.db.select().from(runtimeSessions).where(providerDispatchId
      ? and(eq(runtimeSessions.dispatchIdempotencyKey, providerIdempotencyKey), eq(runtimeSessions.id, providerDispatchId))
      : eq(runtimeSessions.dispatchIdempotencyKey, providerIdempotencyKey)).limit(1);
    if (!row) return { status: "not_found_definitive" };
    if (row.state === "ready") row = await this.expireUnclaimedWorker(row, workerStartTimeoutMs);
    if (row.state === "active") return { status: "in_progress" };
    if (row.state === "ended") return { status: "completed", endedReason: row.endedReason ?? "runtime_ended" };
    if (row.state === "failed") {
      if (row.executionAttempt > 0 || row.providerAgentDispatchId) {
        return { status: "completed", endedReason: `runtime_failed:${row.failureCode ?? "unknown"}`.slice(0, 128) };
      }
      return {
        status: "failed",
        retryable: true,
        code: row.failureCode ?? "runtime_provision_failed",
        message: row.failureMessage ?? "Runtime provisioning failed.",
      };
    }
    return { status: "unknown" };
  }

  private async expireUnclaimedWorker(candidate: RuntimeSessionRow, timeoutMs: number): Promise<RuntimeSessionRow> {
    if (!candidate.readyAt) return candidate;
    const observedNow = await databaseAuthorityNow(this.database.db);
    const observedDeadline = candidate.readyAt.getTime() + timeoutMs;
    if (observedNow.getTime() < observedDeadline) return candidate;
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(candidate.orgId, candidate.callId)]);
      const [call] = await tx.select({ status: calls.status }).from(calls).where(and(
        eq(calls.orgId, candidate.orgId), eq(calls.id, candidate.callId),
      )).limit(1).for("update");
      const [current] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, candidate.id)).limit(1).for("update");
      if (!call || !current) throw Errors.notFound("runtime_session");
      if (current.state !== "ready" || !current.readyAt || call.status === "ended") return current;
      const now = await databaseAuthorityNow(tx);
      const deadline = current.readyAt.getTime() + timeoutMs;
      if (now.getTime() < deadline) return current;
      const [failed] = await tx.update(runtimeSessions).set({
        state: "failed",
        failedAt: now,
        failureCode: "runtime_worker_start_timeout",
        failureMessage: "The media worker did not claim the runtime before its start deadline.",
        updatedAt: now,
      }).where(eq(runtimeSessions.id, current.id)).returning();
      if (!failed) throw new Error("Runtime worker start timeout did not return a row.");
      return failed;
    });
  }

  async cleanup(providerIdempotencyKey: string, providerDispatchId: string | null): Promise<"cancelled" | "already_terminal" | "not_found"> {
    const [row] = await this.database.db.select().from(runtimeSessions)
      .where(eq(runtimeSessions.dispatchIdempotencyKey, providerIdempotencyKey)).limit(1);
    if (!row || (providerDispatchId && providerDispatchId !== row.id)) return "not_found";
    if (row.state !== "ended" && row.state !== "failed") {
      throw Errors.conflict(
        "RUNTIME_CANCEL_REQUIRES_TERMINAL_CALL",
        "Runtime provider cleanup is allowed only after durable Call truth is terminal.",
      );
    }
    // Cleanup addresses the project the room was CREATED in. Deleting against the
    // deployment's project would silently leave a customer's room and dispatch behind,
    // holding their LiveKit capacity for a Call that ended.
    const rooms = await this.adapterFor(row.orgId, frozenProjectOf(row));
    if (row.providerAgentDispatchId) {
      await rooms.deleteAgentDispatch(row.providerAgentDispatchId, row.providerRoomName);
    }
    await rooms.deleteRoom(row.providerRoomName);
    return "already_terminal";
  }

  private async claim(input: TransportDispatchInput): Promise<ProvisionPlan> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(input.orgId, input.callId)]);
      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, input.orgId), eq(calls.id, input.callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const outboundPhone = call.type === "outboundPhoneCall";
      if (call.type !== "webCall" && !(outboundPhone && env().TELEPHONY_OUTBOUND_ENABLED && this.outboundDials)) {
        throw Errors.conflict("CALL_NOT_WEB", "Only web Calls and enabled outbound phone Calls use the realtime runtime transport.");
      }
      if (call.status === "ended") throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot be provisioned.");
      if (!call.resolvedAssistantVersionId || call.resolvedAssistantVersionId !== input.runtime.assistantVersionId) {
        throw Errors.conflict("CALL_RUNTIME_VERSION_CONFLICT", "Dispatch does not reference the Call's admitted Assistant version.");
      }
      if (input.providerIdempotencyKey !== `acalys-call-${call.id}`) {
        throw Errors.conflict("RUNTIME_DISPATCH_KEY_CONFLICT", "Dispatch idempotency identity is not derived from the Call.");
      }
      const [resolution] = await tx.select().from(callRuntimeResolutions).where(and(
        eq(callRuntimeResolutions.orgId, input.orgId),
        eq(callRuntimeResolutions.callId, input.callId),
      )).limit(1);
      if (!resolution || resolution.assistantVersionId !== call.resolvedAssistantVersionId) {
        throw Errors.conflict("CALL_RUNTIME_RESOLUTION_MISSING", "The exact durable runtime resolution is unavailable.");
      }
      const [version] = await tx.select().from(assistantVersions).where(and(
        eq(assistantVersions.orgId, input.orgId),
        eq(assistantVersions.assistantId, call.assistantId),
        eq(assistantVersions.id, call.resolvedAssistantVersionId),
      )).limit(1);
      if (!version?.publishedAt) throw Errors.conflict("CALL_RUNTIME_VERSION_UNPUBLISHED", "The admitted Assistant version is not published.");
      const snapshot = verifyAssistantVersionSnapshot(version);
      assertExecutablePipeline(snapshot);

      const now = await databaseAuthorityNow(tx);
      let [session] = await tx.select().from(runtimeSessions).where(and(
        eq(runtimeSessions.orgId, input.orgId), eq(runtimeSessions.callId, input.callId),
      )).limit(1).for("update");
      if (session?.assistantVersionId !== undefined && session.assistantVersionId !== call.resolvedAssistantVersionId) {
        throw Errors.conflict("RUNTIME_SESSION_VERSION_CONFLICT", "Runtime session version identity differs from the admitted Call.");
      }
      if (session?.state === "ended") throw Errors.conflict("CALL_ALREADY_ENDED", "An ended runtime cannot be provisioned.");
      if (session?.state === "ready" || session?.state === "active") return { row: session, leaseToken: null, snapshot };
      if (session?.state === "failed" && (session.executionAttempt > 0 || session.providerAgentDispatchId)) {
        throw Errors.conflict("RUNTIME_EXECUTION_ALREADY_FAILED", "A failed execution cannot be reprovisioned as a new runtime.");
      }
      if (session?.state === "provisioning" && session.provisionLeaseExpiresAt && session.provisionLeaseExpiresAt > now) {
        throw new ApiError(409, "RUNTIME_ROOM_PROVISIONING", "Runtime provisioning is already owned by another dispatcher.", {}, true);
      }

      const leaseToken = randomToken(32);
      const leaseExpiresAt = new Date(now.getTime() + PROVISION_LEASE_MS);
      if (!session) {
        const id = newId("runtimeSession");
        [session] = await tx.insert(runtimeSessions).values({
          id,
          orgId: input.orgId,
          callId: input.callId,
          assistantVersionId: call.resolvedAssistantVersionId,
          provider: "livekit",
          providerRoomName: id,
          // Frozen with the row. A room cannot move between projects, so every later reach for
          // it -- a reconnect, a browser re-fetch, a dispatcher retry -- must address the same
          // server rather than whatever configuration says at that moment.
          ...(await this.freshProjectColumns(input.orgId)),
          dispatchIdempotencyKey: input.providerIdempotencyKey,
          state: "provisioning",
          provisionAttempt: 1,
          provisionLeaseTokenHash: sha256(leaseToken),
          provisionLeaseExpiresAt: leaseExpiresAt,
          createdAt: now,
          updatedAt: now,
        }).returning();
      } else {
        if (session.provisionAttempt >= MAX_PROVISION_ATTEMPTS) {
          throw Errors.conflict("RUNTIME_PROVISION_ATTEMPTS_EXHAUSTED", "Runtime provisioning exhausted its attempt budget.");
        }
        [session] = await tx.update(runtimeSessions).set({
          state: "provisioning",
          provisionAttempt: session.provisionAttempt + 1,
          provisionLeaseTokenHash: sha256(leaseToken),
          provisionLeaseExpiresAt: leaseExpiresAt,
          providerAgentDispatchId: null,
          readyAt: null,
          activeAt: null,
          failedAt: null,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        }).where(eq(runtimeSessions.id, session.id)).returning();
      }
      if (!session) throw new Error("Runtime provisioning claim did not return a row.");
      if (outboundPhone) {
        // Frozen with the runtime, in this transaction: a room that exists always has exactly
        // one dial it may carry, and a dial never names a room that was not provisioned.
        await this.outboundDials!.prepareTx(tx, {
          orgId: input.orgId,
          callId: input.callId,
          session,
          maxDurationSeconds: snapshot.advanced.maxDurationSeconds,
        });
      }
      return { row: session, leaseToken, snapshot };
    });
  }

  private async complete(plan: RuntimeSessionRow, leaseToken: string, agentDispatchId: string): Promise<RuntimeSessionRow> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(plan.orgId, plan.callId)]);
      const now = await databaseAuthorityNow(tx);
      const [current] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, plan.id)).limit(1).for("update");
      if (!current) throw Errors.notFound("runtime_session");
      if (current.state === "ended" || current.state === "ready" || current.state === "active") return current;
      if (current.state !== "provisioning" || current.provisionAttempt !== plan.provisionAttempt || current.provisionLeaseTokenHash !== sha256(leaseToken)) {
        throw new ApiError(409, "RUNTIME_PROVISION_LEASE_STALE", "Runtime provisioning ownership changed.", {}, true);
      }
      const [ready] = await tx.update(runtimeSessions).set({
        state: "ready",
        providerAgentDispatchId: agentDispatchId,
        provisionLeaseTokenHash: null,
        provisionLeaseExpiresAt: null,
        readyAt: now,
        updatedAt: now,
      }).where(eq(runtimeSessions.id, current.id)).returning();
      if (!ready) throw new Error("Runtime readiness update did not return a row.");
      return ready;
    });
  }

  private async recordFailure(plan: RuntimeSessionRow, leaseToken: string, error: unknown): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(plan.orgId, plan.callId)]);
      const [current] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, plan.id)).limit(1).for("update");
      if (!current || current.state !== "provisioning" || current.provisionAttempt !== plan.provisionAttempt) return;
      if (current.provisionLeaseTokenHash !== sha256(leaseToken)) return;
      const now = await databaseAuthorityNow(tx);
      const code = error instanceof ApiError ? error.code : "runtime_provision_failed";
      await tx.update(runtimeSessions).set({
        state: "failed",
        provisionLeaseTokenHash: null,
        provisionLeaseExpiresAt: null,
        failedAt: now,
        failureCode: code.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 128) || "runtime_provision_failed",
        failureMessage: sanitizeDiagnosticMessage(error, { fallback: "Runtime provisioning failed.", limit: 1000 }),
        updatedAt: now,
      }).where(eq(runtimeSessions.id, current.id));
    });
  }
}

/** The account a session froze, read off its row. */
function frozenProjectOf(row: {
  providerServerUrl: string | null;
  providerProjectSource: "organization" | "platform" | null;
  providerCredentialId: string | null;
}): FrozenLiveKitProject {
  return {
    serverUrl: row.providerServerUrl,
    source: row.providerProjectSource,
    credentialId: row.providerCredentialId,
  };
}
