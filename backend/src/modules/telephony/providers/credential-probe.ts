/**
 * The verdict of a read-only carrier credential probe. A leaf module: provider adapters import
 * it, and it imports nothing, so it can never sit in a cycle with the adapter registry.
 */
export type CarrierCredentialVerificationOutcome =
  | { readonly outcome: "valid" }
  | { readonly outcome: "rejected"; readonly failureCode: string }
  | { readonly outcome: "inconclusive"; readonly failureCode: string };

/**
 * What a failed read-only credential probe means, from its HTTP status alone (null: no answer).
 * Only an authoritative authentication refusal marks a secret failed; everything else is
 * inconclusive, because a throttled or unreachable carrier says nothing about the credential.
 */
export function classifyCredentialProbeStatus(status: unknown): CarrierCredentialVerificationOutcome {
  if (status === 401) return { outcome: "rejected", failureCode: "provider_rejected_credentials" };
  if (status === 403) return { outcome: "inconclusive", failureCode: "provider_permission_denied" };
  if (status === 429) return { outcome: "inconclusive", failureCode: "provider_rate_limited" };
  if (typeof status === "number" && status >= 500) {
    return { outcome: "inconclusive", failureCode: "provider_unavailable" };
  }
  return { outcome: "inconclusive", failureCode: "provider_unreachable" };
}
