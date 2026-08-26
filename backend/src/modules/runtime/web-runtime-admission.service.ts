import { Inject, Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, callRuntimeResolutions, calls, runtimeSessions } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { randomToken, sha256, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { RUNTIME_ROOM_ADAPTER, type RuntimeRoomAdapter } from "./runtime-room-adapter.js";

const PROVISION_LEASE_MS = 30_000;
const MAX_PROVISION_ATTEMPTS = 100;

type RuntimeSessionRow = typeof runtimeSessions.$inferSelect;
type ProvisionPlan = { row: RuntimeSessionRow; leaseToken: string | null };

export type WebRuntimeAdmission = {
  sessionId: string;
  provider: "livekit";
  serverUrl: string;
  participantToken: string;
  expiresAt: string;
};

@Injectable()
export class WebRuntimeAdmissionService {
  constructor(
    private readonly database: Database,
    @Inject(RUNTIME_ROOM_ADAPTER) private readonly rooms: RuntimeRoomAdapter,
  ) {}

  async admit(orgId: string, callId: string, principal: Principal, requestId?: string): Promise<WebRuntimeAdmission> {
    const plan = await this.claimProvision(orgId, callId, principal);
    let row = plan.row;

    if (plan.leaseToken) {
      try {
        await this.rooms.ensureRoom({
          roomName: row.providerRoomName,
          metadata: JSON.stringify({ sessionId: row.id }),
        });
      } catch (error) {
        await this.recordProvisionFailure(row, plan.leaseToken, error);
        if (error instanceof ApiError) throw error;
        throw new ApiError(503, "RUNTIME_ROOM_PROVISION_FAILED", "The web-call room could not be provisioned.", {}, true);
      }
      row = await this.completeProvision(row, plan.leaseToken);
      if (row.state === "ended") {
        await this.rooms.deleteRoom(row.providerRoomName).catch(() => undefined);
        throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot issue web-session credentials.");
      }
    }

    try {
      return await this.issueParticipant(row, principal, requestId);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "RUNTIME_PARTICIPANT_TOKEN_FAILED", "A web-call participant credential could not be issued.", {}, true);
    }
  }

  private async claimProvision(orgId: string, callId: string, principal: Principal): Promise<ProvisionPlan> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(orgId, callId)]);
      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      if (call.type !== "webCall") throw Errors.conflict("CALL_NOT_WEB", "Only web Calls can create a realtime web session.");
      if (call.status === "ended") throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot create a web session.");
      if (!call.resolvedAssistantVersionId) {
        throw Errors.conflict("CALL_RUNTIME_VERSION_REQUIRED", "The Call has no admitted published Assistant version.");
      }
      if (principal.authType === "apiKey" && principal.allowedAssistants?.length && !principal.allowedAssistants.includes(call.assistantId)) {
        throw Errors.forbidden("This API key is not allowed to execute the Call Assistant.");
      }
      const [resolution] = await tx.select({ assistantVersionId: callRuntimeResolutions.assistantVersionId })
        .from(callRuntimeResolutions)
        .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
        .limit(1);
      if (!resolution || resolution.assistantVersionId !== call.resolvedAssistantVersionId) {
        throw new ApiError(409, "CALL_RUNTIME_RESOLUTION_MISSING", "The Call has no exact durable runtime resolution.");
      }

      const now = await databaseAuthorityNow(tx);
      let [session] = await tx.select().from(runtimeSessions)
        .where(and(eq(runtimeSessions.orgId, orgId), eq(runtimeSessions.callId, callId)))
        .limit(1)
        .for("update");
      if (session?.state === "ended") throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot create a web session.");
      if (session?.state === "ready" || session?.state === "active") return { row: session, leaseToken: null };
      if (session?.state === "provisioning" && session.provisionLeaseExpiresAt && session.provisionLeaseExpiresAt > now) {
        throw new ApiError(409, "RUNTIME_ROOM_PROVISIONING", "The web-call room is already being provisioned. Retry shortly.", {}, true);
      }

      const leaseToken = randomToken(32);
      const leaseTokenHash = sha256(leaseToken);
      const leaseExpiresAt = new Date(now.getTime() + PROVISION_LEASE_MS);
      if (!session) {
        const id = newId("runtimeSession");
        [session] = await tx.insert(runtimeSessions).values({
          id,
          orgId,
          callId,
          assistantVersionId: call.resolvedAssistantVersionId,
          provider: "livekit",
          providerRoomName: id,
          state: "provisioning",
          provisionAttempt: 1,
          provisionLeaseTokenHash: leaseTokenHash,
          provisionLeaseExpiresAt: leaseExpiresAt,
          createdAt: now,
          updatedAt: now,
        }).returning();
      } else {
        if (session.provisionAttempt >= MAX_PROVISION_ATTEMPTS) {
          throw new ApiError(409, "RUNTIME_PROVISION_ATTEMPTS_EXHAUSTED", "The web-call room exhausted its provisioning attempt budget.");
        }
        [session] = await tx.update(runtimeSessions).set({
          state: "provisioning",
          provisionAttempt: session.provisionAttempt + 1,
          provisionLeaseTokenHash: leaseTokenHash,
          provisionLeaseExpiresAt: leaseExpiresAt,
          failedAt: null,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        }).where(eq(runtimeSessions.id, session.id)).returning();
      }
      if (!session) throw new Error("Runtime session provisioning claim did not return a row.");
      return { row: session, leaseToken };
    });
  }

  private async completeProvision(plan: RuntimeSessionRow, leaseToken: string): Promise<RuntimeSessionRow> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(plan.orgId, plan.callId)]);
      const now = await databaseAuthorityNow(tx);
      const [current] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, plan.id)).limit(1).for("update");
      if (!current) throw Errors.notFound("runtime_session");
      if (current.state === "ended" || current.state === "ready" || current.state === "active") return current;
      if (
        current.state !== "provisioning"
        || current.provisionAttempt !== plan.provisionAttempt
        || current.provisionLeaseTokenHash !== sha256(leaseToken)
      ) {
        throw new ApiError(409, "RUNTIME_PROVISION_LEASE_STALE", "Runtime room provisioning ownership changed. Retry shortly.", {}, true);
      }
      const [ready] = await tx.update(runtimeSessions).set({
        state: "ready",
        provisionLeaseTokenHash: null,
        provisionLeaseExpiresAt: null,
        readyAt: now,
        updatedAt: now,
      }).where(eq(runtimeSessions.id, current.id)).returning();
      if (!ready) throw new Error("Runtime session readiness update did not return a row.");
      return ready;
    });
  }

  private async recordProvisionFailure(plan: RuntimeSessionRow, leaseToken: string, error: unknown): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(plan.orgId, plan.callId)]);
      const [current] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, plan.id)).limit(1).for("update");
      if (!current || current.state !== "provisioning" || current.provisionAttempt !== plan.provisionAttempt) return;
      if (current.provisionLeaseTokenHash !== sha256(leaseToken)) return;
      const now = await databaseAuthorityNow(tx);
      const code = error instanceof ApiError ? error.code : "runtime_room_provision_failed";
      await tx.update(runtimeSessions).set({
        state: "failed",
        provisionLeaseTokenHash: null,
        provisionLeaseExpiresAt: null,
        failedAt: now,
        failureCode: code.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 128) || "runtime_room_provision_failed",
        failureMessage: sanitizeDiagnosticMessage(error, { fallback: "Runtime room provisioning failed.", limit: 1000 }),
        updatedAt: now,
      }).where(eq(runtimeSessions.id, current.id));
    });
  }

  private async issueParticipant(row: RuntimeSessionRow, principal: Principal, requestId?: string): Promise<WebRuntimeAdmission> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(row.orgId, row.callId)]);
      const [call] = await tx.select({ status: calls.status }).from(calls)
        .where(and(eq(calls.orgId, row.orgId), eq(calls.id, row.callId))).limit(1).for("update");
      const [current] = await tx.select().from(runtimeSessions)
        .where(and(eq(runtimeSessions.orgId, row.orgId), eq(runtimeSessions.id, row.id))).limit(1).for("update");
      if (!call || !current) throw Errors.notFound("runtime_session");
      if (call.status === "ended" || current.state === "ended") {
        throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot issue web-session credentials.");
      }
      if (current.state !== "ready" && current.state !== "active") {
        throw new ApiError(409, "RUNTIME_SESSION_NOT_READY", "The web-call runtime session is not ready.", {}, true);
      }

      const actorId = principal.actorId ?? "anonymous";
      const identity = `web_${sha256Hex(`${row.orgId}\0${row.callId}\0${principal.authType}\0${actorId}`).slice(0, 40)}`;
      const minted = await this.rooms.mintParticipant({
        roomName: current.providerRoomName,
        identity,
        name: "Web caller",
        metadata: JSON.stringify({ sessionId: current.id }),
      });
      const now = await databaseAuthorityNow(tx);
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: row.orgId,
        actorType: principal.authType === "session" ? "user" : "api_key",
        actorId,
        action: "runtime.web_participant_credential_issued",
        resourceType: "runtime_session",
        resourceId: current.id,
        requestId,
        metadata: { callId: row.callId, provider: current.provider },
        createdAt: now,
      });
      return {
        sessionId: current.id,
        provider: "livekit",
        serverUrl: this.rooms.serverUrl,
        participantToken: minted.participantToken,
        expiresAt: minted.expiresAt.toISOString(),
      };
    });
  }
}
