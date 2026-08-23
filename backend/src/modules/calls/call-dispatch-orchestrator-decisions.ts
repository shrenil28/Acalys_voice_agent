import type { TransportIdempotencyCapability } from "./call-transport-provider.js";

export type PrecedingAttemptTransportState = { transportDispatchAttempted: boolean; state: string } | null;

function isUnresolvedPriorAttempt(preceding: PrecedingAttemptTransportState): boolean {
  return preceding !== null && preceding.transportDispatchAttempted && preceding.state === "expired";
}

export function shouldBlockRedispatch(capability: TransportIdempotencyCapability, preceding: PrecedingAttemptTransportState): boolean {
  return isUnresolvedPriorAttempt(preceding) && capability === "unsupported";
}

export function requiresStatusPrecheckBeforeRedispatch(capability: TransportIdempotencyCapability, preceding: PrecedingAttemptTransportState): boolean {
  return isUnresolvedPriorAttempt(preceding) && capability === "best_effort";
}

export type NotFoundThresholdDecision = "continue" | "fail";

export function evaluateNotFoundDefinitiveThreshold(consecutiveCount: number, threshold: number): NotFoundThresholdDecision {
  return consecutiveCount >= threshold ? "fail" : "continue";
}
