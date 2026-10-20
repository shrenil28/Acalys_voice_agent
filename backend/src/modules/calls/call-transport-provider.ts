import type { DispatchClaim } from "./call-dispatcher.service.js";

export const CALL_TRANSPORT_PROVIDER = Symbol("CALL_TRANSPORT_PROVIDER");

export type TransportIdempotencyCapability = "guaranteed" | "best_effort" | "unsupported";

/**
 * Whether this transport can place an outbound phone Call. A transport that only provisions a runtime
 * room cannot dial anyone, and admission refuses outbound phone Calls rather than dispatching one that
 * never rings (production readiness R4).
 */
export type TransportOutboundPhoneCapability = "supported" | "unsupported";

export type TransportDispatchInput = {
  attemptId: string;
  callId: string;
  orgId: string;
  providerIdempotencyKey: string;
  runtime: DispatchClaim["runtime"];
};

export type TransportDispatchResult =
  | { outcome: "dispatched"; providerDispatchId: string }
  | { outcome: "failed"; retryable: boolean; code: string; message: string }
  | { outcome: "ambiguous" };

export type TransportStatusResult =
  /** An outbound phone Call is dialing its callee; nobody has answered yet. */
  | { status: "ringing" }
  | { status: "in_progress" }
  | { status: "completed"; endedReason: string }
  | { status: "failed"; retryable: boolean; code: string; message: string }
  | { status: "not_found_definitive" }
  | { status: "unknown" };

export type TransportCancelResult =
  | { outcome: "cancelled" }
  | { outcome: "already_terminal" }
  | { outcome: "not_found" };

export interface CallTransportProvider {
  readonly capabilities: {
    idempotentDispatch: TransportIdempotencyCapability;
    outboundPhone: TransportOutboundPhoneCapability;
    /**
     * Where an outbound caller ID must come from. `carrier_account` means only numbers backed by
     * a telephony provider account can dial: a legacy registration holds no credentials to
     * authenticate a SIP trunk with. Absent means the transport does not care (the stub).
     */
    outboundPhoneCallerSource?: "carrier_account";
  };
  dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult>;
  getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult>;
  cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult>;
  /**
   * Periodic upkeep the orchestrator runs every tick, where a transport has any: releasing the
   * media of Calls that ended without it (a crashed worker, a Call ended from the dashboard).
   */
  maintain?(): Promise<void>;
}
