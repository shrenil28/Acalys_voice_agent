export const RUNTIME_ROOM_ADAPTER = Symbol("RUNTIME_ROOM_ADAPTER");

export type EnsureRuntimeRoomInput = {
  roomName: string;
  metadata: string;
};

export type MintRuntimeParticipantInput = {
  roomName: string;
  identity: string;
  name: string;
  metadata: string;
};

export type EnsureRuntimeAgentDispatchInput = {
  roomName: string;
  agentName: string;
  deployment?: string;
  metadata: string;
};

export interface RuntimeRoomAdapter {
  readonly provider: "livekit";
  readonly serverUrl: string;
  ensureRoom(input: EnsureRuntimeRoomInput): Promise<void>;
  ensureAgentDispatch(input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }>;
  mintParticipant(input: MintRuntimeParticipantInput): Promise<{ participantToken: string; expiresAt: Date }>;
  deleteAgentDispatch(dispatchId: string, roomName: string): Promise<void>;
  deleteRoom(roomName: string): Promise<void>;
}
