import { RoomServiceClient } from "livekit-server-sdk";
import type { AppEnv } from "../../config/env.js";

/**
 * A SIP participant as LiveKit's server reports it.
 *
 * `attributes` are the `sip.*` values LiveKit's SIP service set from the INVITE and its own
 * routing (trunk, rule, call id, numbers, status). Read from the server, never from a worker's
 * in-room view, because admission rests on them.
 */
export type ObservedSipParticipant = {
  readonly identity: string;
  readonly attributes: Readonly<Record<string, string>>;
};

/**
 * What trunk-first admission needs from the room a caller is ringing in, and nothing else.
 *
 * A port so the admission's many outcomes -- two SIP participants, a rule that is not ours, a
 * caller gone before we looked -- can be driven from a fake.
 */
export interface LiveKitSipRoomPort {
  /** The room's SIP participants; an empty list when the room does not exist (any more). */
  sipParticipants(roomName: string): Promise<ObservedSipParticipant[]>;
  /**
   * End one participant's leg. For a SIP caller still ringing this rejects the INVITE, so the
   * carrier sees an unanswered attempt. Resolves when the participant is gone, including when
   * it already was.
   */
  removeParticipant(roomName: string, identity: string): Promise<void>;
}

/** LiveKit's `ParticipantInfo.Kind.SIP`, pinned as a literal: the enum is not re-exported. */
const PARTICIPANT_KIND_SIP = 3;

export class LiveKitSipRoomAdapter implements LiveKitSipRoomPort {
  private readonly rooms: RoomServiceClient;

  constructor(config: AppEnv, project: { url: string; apiKey: string; apiSecret: string }) {
    this.rooms = new RoomServiceClient(project.url, project.apiKey, project.apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
  }

  async sipParticipants(roomName: string): Promise<ObservedSipParticipant[]> {
    const existing = await this.rooms.listRooms([roomName]);
    if (!existing.some((room) => room.name === roomName)) return [];
    return (await this.rooms.listParticipants(roomName))
      .filter((participant) => (participant.kind as number) === PARTICIPANT_KIND_SIP)
      .map((participant) => ({ identity: participant.identity, attributes: { ...participant.attributes } }));
  }

  async removeParticipant(roomName: string, identity: string): Promise<void> {
    try {
      await this.rooms.removeParticipant(roomName, identity);
    } catch (error) {
      const remaining = await this.sipParticipants(roomName).catch(() => null);
      if (remaining !== null && !remaining.some((participant) => participant.identity === identity)) return;
      throw error;
    }
  }
}
