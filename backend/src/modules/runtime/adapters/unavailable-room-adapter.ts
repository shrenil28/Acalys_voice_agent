import { ApiError } from "../../../common/errors/api-error.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../runtime-room-adapter.js";

export class UnavailableRuntimeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "";

  private unavailable(): never {
    throw new ApiError(
      503,
      "RUNTIME_REALTIME_UNAVAILABLE",
      "Web-call realtime transport is not configured for this deployment.",
      {},
      true,
    );
  }

  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> { return this.unavailable(); }
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> { return this.unavailable(); }
  async mintParticipant(_input: MintRuntimeParticipantInput): Promise<{ participantToken: string; expiresAt: Date }> { return this.unavailable(); }
  async deleteAgentDispatch(_dispatchId: string, _roomName: string): Promise<void> { return this.unavailable(); }
  async deleteRoom(_roomName: string): Promise<void> { return this.unavailable(); }
}
