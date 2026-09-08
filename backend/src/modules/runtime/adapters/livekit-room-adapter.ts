import { AccessToken, AgentDispatchClient, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import type { AppEnv } from "../../../config/env.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../runtime-room-adapter.js";

export class LiveKitRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl: string;
  private readonly rooms: RoomServiceClient;
  private readonly dispatches: AgentDispatchClient;
  /**
   * The signing pair for THIS project.
   *
   * Held because a participant token must be signed by the project the room lives in. Signing
   * with the deployment's pair for a room in an organization's project produces a token
   * LiveKit rejects at connect -- the browser would fail to join a room that exists.
   */
  private readonly apiKey: string;
  private readonly apiSecret: string;

  /**
   * Built for ONE project.
   *
   * `project` defaults to the deployment's own, which is what every caller wanted while a
   * single project served everyone. An organization that brings its own passes it instead, and
   * the clients below are bound to that server for the life of this adapter -- there is no
   * per-request switching, because a client that could point anywhere is a client that can
   * point at the wrong place.
   */
  constructor(
    private readonly config: AppEnv,
    project?: { url: string; apiKey: string; apiSecret: string },
  ) {
    if (config.RUNTIME_REALTIME_PROVIDER !== "livekit") {
      throw new Error("LiveKitRoomAdapter cannot be constructed while realtime transport is disabled.");
    }
    const url = project?.url ?? config.LIVEKIT_URL;
    const apiKey = project?.apiKey ?? config.LIVEKIT_API_KEY;
    const apiSecret = project?.apiSecret ?? config.LIVEKIT_API_SECRET;
    this.serverUrl = url;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.rooms = new RoomServiceClient(url, apiKey, apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
    this.dispatches = new AgentDispatchClient(url, apiKey, apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
  }

  async ensureAgentDispatch(input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    const matches = (await this.dispatches.listDispatch(input.roomName))
      .filter((dispatch) => dispatch.agentName === input.agentName
        && dispatch.metadata === input.metadata
        && dispatch.deployment === (input.deployment ?? ""));
    if (matches.length > 1) {
      throw new Error("Provider returned multiple agent dispatches for one runtime identity.");
    }
    if (matches[0]) return { dispatchId: matches[0].id };
    try {
      const created = await this.dispatches.createDispatch(input.roomName, input.agentName, {
        metadata: input.metadata,
        ...(input.deployment ? { deployment: input.deployment } : {}),
      });
      return { dispatchId: created.id };
    } catch (error) {
      // The request may have succeeded even when its response was lost. Reconcile by the exact
      // immutable metadata tuple before allowing the durable dispatcher to retry.
      const after = await this.dispatches.listDispatch(input.roomName).catch(() => []);
      const reconciled = after.filter((dispatch) => dispatch.agentName === input.agentName
        && dispatch.metadata === input.metadata
        && dispatch.deployment === (input.deployment ?? ""));
      if (reconciled.length === 1) return { dispatchId: reconciled[0]!.id };
      if (reconciled.length > 1) throw new Error("Provider created duplicate agent dispatches for one runtime identity.");
      throw error;
    }
  }

  async ensureRoom(input: EnsureRuntimeRoomInput): Promise<void> {
    const existing = await this.rooms.listRooms([input.roomName]);
    const current = existing.find((room) => room.name === input.roomName);
    if (current) {
      if (current.metadata !== input.metadata || current.maxParticipants !== 2) {
        throw new Error("Provider room identity exists with incompatible immutable runtime metadata.");
      }
      return;
    }
    try {
      await this.rooms.createRoom({
        name: input.roomName,
        metadata: input.metadata,
        maxParticipants: 2,
        emptyTimeout: this.config.LIVEKIT_ROOM_EMPTY_TIMEOUT_SECONDS,
        departureTimeout: this.config.LIVEKIT_ROOM_DEPARTURE_TIMEOUT_SECONDS,
      });
    } catch (error) {
      // Create is externally idempotent by room name. Resolve an ambiguous response (including a
      // create/create race) by reading provider truth before classifying the attempt as failed.
      const after = await this.rooms.listRooms([input.roomName]).catch(() => []);
      const reconciled = after.find((room) => room.name === input.roomName);
      if (reconciled?.metadata === input.metadata && reconciled.maxParticipants === 2) return;
      throw error;
    }
  }

  async mintParticipant(input: MintRuntimeParticipantInput): Promise<{ participantToken: string; expiresAt: Date }> {
    const ttl = this.config.LIVEKIT_PARTICIPANT_TOKEN_TTL_SECONDS;
    const token = new AccessToken(this.apiKey, this.apiSecret, {
      identity: input.identity,
      name: input.name,
      metadata: input.metadata,
      ttl,
    });
    token.addGrant({
      room: input.roomName,
      roomJoin: true,
      canPublish: true,
      canPublishSources: [TrackSource.MICROPHONE],
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      roomAdmin: false,
      roomCreate: false,
      roomList: false,
      roomRecord: false,
    });
    return {
      participantToken: await token.toJwt(),
      expiresAt: new Date(Date.now() + ttl * 1_000),
    };
  }

  async deleteRoom(roomName: string): Promise<void> {
    try {
      await this.rooms.deleteRoom(roomName);
    } catch (error) {
      const remaining = await this.rooms.listRooms([roomName]).catch(() => null);
      if (remaining !== null && !remaining.some((room) => room.name === roomName)) return;
      throw error;
    }
  }

  async deleteAgentDispatch(dispatchId: string, roomName: string): Promise<void> {
    try {
      await this.dispatches.deleteDispatch(dispatchId, roomName);
    } catch (error) {
      const remaining = await this.dispatches.getDispatch(dispatchId, roomName).catch(() => null);
      if (remaining === undefined) return;
      throw error;
    }
  }
}
