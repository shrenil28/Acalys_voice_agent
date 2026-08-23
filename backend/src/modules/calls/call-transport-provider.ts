import type { DispatchClaim } from "./call-dispatcher.service.js";

export const CALL_TRANSPORT_PROVIDER = Symbol("CALL_TRANSPORT_PROVIDER");

export type TransportIdempotencyCapability = "guaranteed" | "best_effort" | "unsupported";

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
  readonly capabilities: { idempotentDispatch: TransportIdempotencyCapability };
  dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult>;
  getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult>;
  cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult>;
}
