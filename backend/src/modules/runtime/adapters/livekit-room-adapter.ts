import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import type { AppEnv } from "../../../config/env.js";
import type { EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter } from "../runtime-room-adapter.js";

export class LiveKitRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl: string;
  private readonly rooms: RoomServiceClient;

  constructor(private readonly config: AppEnv) {
    if (config.RUNTIME_REALTIME_PROVIDER !== "livekit") {
      throw new Error("LiveKitRoomAdapter cannot be constructed while realtime transport is disabled.");
    }
    this.serverUrl = config.LIVEKIT_URL;
    this.rooms = new RoomServiceClient(
      config.LIVEKIT_URL,
      config.LIVEKIT_API_KEY,
      config.LIVEKIT_API_SECRET,
      { requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS },
    );
  }

  async ensureRoom(input: EnsureRuntimeRoomInput): Promise<void> {
    const existing = await this.rooms.listRooms([input.roomName]);
    if (existing.some((room) => room.name === input.roomName)) return;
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
      if (after.some((room) => room.name === input.roomName)) return;
      throw error;
    }
  }

  async mintParticipant(input: MintRuntimeParticipantInput): Promise<{ participantToken: string; expiresAt: Date }> {
    const ttl = this.config.LIVEKIT_PARTICIPANT_TOKEN_TTL_SECONDS;
    const token = new AccessToken(this.config.LIVEKIT_API_KEY, this.config.LIVEKIT_API_SECRET, {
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
}
