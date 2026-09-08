import { Inject, Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, callRuntimeResolutions, calls, runtimeSessions } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { RUNTIME_ROOM_ADAPTER, type RuntimeRoomAdapter } from "./runtime-room-adapter.js";
import { LiveKitRoomAdapterFactory } from "./livekit-room-adapter.factory.js";
import type { FrozenLiveKitProject } from "./livekit-project-resolver.service.js";

export type WebRuntimeAdmission = {
  sessionId: string;
  provider: "livekit";
  serverUrl: string;
  participantToken: string;
  expiresAt: string;
};

/** Issues caller credentials only after durable dispatch has provisioned an authoritative runtime. */
@Injectable()
export class WebRuntimeAdmissionService {
  constructor(
    private readonly database: Database,
    @Inject(RUNTIME_ROOM_ADAPTER) private readonly rooms: RuntimeRoomAdapter,
    /**
     * Absent means this deployment has exactly one project, so the injected adapter answers
     * for every organization -- the pre-5b behaviour, and what a test with a fake adapter wants.
     */
    private readonly roomAdapters?: LiveKitRoomAdapterFactory,
  ) {}

  /**
   * The adapter for the project this session's room was created in.
   *
   * Both the token and the URL handed to the browser must come from it. A token signed by the
   * deployment's project for a room in the organization's would be rejected at connect, and a
   * URL pointing at the wrong server would send the browser somewhere the room does not exist.
   */
  private async adapterFor(orgId: string, frozen: FrozenLiveKitProject): Promise<RuntimeRoomAdapter> {
    if (!this.roomAdapters) return this.rooms;
    return this.roomAdapters.forFrozenProject(orgId, frozen);
  }

  async admit(orgId: string, callId: string, principal: Principal, requestId?: string): Promise<WebRuntimeAdmission> {
    try {
      return await this.database.db.transaction(async (tx) => {
        await lockTextKeys(tx, [runtimeSessionAdmissionKey(orgId, callId)]);
        const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1).for("update");
        if (!call) throw Errors.notFound("call");
        if (call.type !== "webCall") throw Errors.conflict("CALL_NOT_WEB", "Only web Calls can issue realtime participant credentials.");
        if (call.status === "ended") throw Errors.conflict("CALL_ALREADY_ENDED", "An ended Call cannot issue web-session credentials.");
        if (!call.resolvedAssistantVersionId) {
          throw Errors.conflict("CALL_RUNTIME_VERSION_REQUIRED", "The Call has no admitted published Assistant version.");
        }
        if (principal.authType === "apiKey" && principal.allowedAssistants?.length && !principal.allowedAssistants.includes(call.assistantId)) {
          throw Errors.forbidden("This API key is not allowed to execute the Call Assistant.");
        }
        const [resolution] = await tx.select({
          assistantVersionId: callRuntimeResolutions.assistantVersionId,
          squadMembers: callRuntimeResolutions.squadMembers,
        })
          .from(callRuntimeResolutions)
          .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
          .limit(1);
        if (!resolution || resolution.assistantVersionId !== call.resolvedAssistantVersionId) {
          throw new ApiError(409, "CALL_RUNTIME_RESOLUTION_MISSING", "The Call has no exact durable runtime resolution.");
        }
        if (principal.authType === "apiKey" && principal.allowedAssistants?.length) {
          const allowed = new Set(principal.allowedAssistants);
          if (resolution.squadMembers.some((member) => member.assistantId && !allowed.has(member.assistantId))) {
            throw Errors.forbidden("This API key is not allowed to execute every Assistant in the Call Squad.");
          }
        }
        const [session] = await tx.select().from(runtimeSessions).where(and(
          eq(runtimeSessions.orgId, orgId), eq(runtimeSessions.callId, callId),
        )).limit(1).for("update");
        if (!session || (session.state !== "ready" && session.state !== "active")) {
          throw new ApiError(409, "RUNTIME_SESSION_NOT_READY", "The durable Call dispatcher has not made the runtime ready yet.", {}, true);
        }
        if (session.assistantVersionId !== resolution.assistantVersionId) {
          throw Errors.conflict("RUNTIME_SESSION_VERSION_CONFLICT", "Runtime session does not match the admitted Assistant version.");
        }

        const actorId = principal.actorId ?? "anonymous";
        const identity = `web_${sha256Hex(`${orgId}\0${callId}\0${principal.authType}\0${actorId}`).slice(0, 40)}`;
        const rooms = await this.adapterFor(orgId, {
          serverUrl: session.providerServerUrl,
          source: session.providerProjectSource,
          credentialId: session.providerCredentialId,
        });
        const minted = await rooms.mintParticipant({
          roomName: session.providerRoomName,
          identity,
          name: "Web caller",
          metadata: JSON.stringify({ sessionId: session.id }),
        });
        const now = await databaseAuthorityNow(tx);
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: principal.authType === "session" ? "user" : "api_key",
          actorId,
          action: "runtime.web_participant_credential_issued",
          resourceType: "runtime_session",
          resourceId: session.id,
          requestId,
          metadata: { callId, provider: session.provider },
          createdAt: now,
        });
        return {
          sessionId: session.id,
          provider: "livekit" as const,
          serverUrl: rooms.serverUrl,
          participantToken: minted.participantToken,
          expiresAt: minted.expiresAt.toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "RUNTIME_PARTICIPANT_TOKEN_FAILED", "A web-call participant credential could not be issued.", {}, true);
    }
  }
}
