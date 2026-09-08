/**
 * What a Call reports when a provider refuses it.
 *
 * Every adapter failure previously became one flat `runtime_execution_failed`, with the only
 * distinguishing detail being sanitized provider text. That is wrong in two directions:
 *
 *   - the text is third-party and best-effort redacted, and it reaches a customer-visible
 *     `endedReason`. `sanitizeDiagnosticMessage` says so itself: "security-sensitive failure
 *     paths should prefer a stable code over raw third-party text whenever possible";
 *   - an operator has nothing stable to alert on. "A Call failed" cannot be told apart from
 *     "this organization's OpenAI key was revoked", which are different incidents with
 *     different owners and different fixes.
 *
 * The codes below are that stable set. They are deliberately about WHO HAS THE PROBLEM, because
 * that is the question an operator and a customer are both actually asking.
 */

/** Whose problem this failure is. Drives who should be told, and what they can do about it. */
export type ProviderFailureOwner =
  /** The customer's provider account: revoked key, exhausted quota, missing entitlement. */
  | "customer"
  /** The provider itself: an outage, a rate limit, a timeout. Nobody's configuration is wrong. */
  | "provider"
  /** Acalys: a malformed request, or a failure this build could not classify. */
  | "acalys";

export type ProviderFailureDefinition = {
  readonly code: string;
  readonly owner: ProviderFailureOwner;
  /** One line, safe to show a customer. Never interpolates provider text. */
  readonly description: string;
};

/**
 * The closed taxonomy.
 *
 * Closed on purpose: this value reaches `runtime_sessions.failure_code` and, through it, the
 * Call's `endedReason`. A free-text code would make that field unusable for alerting the moment
 * one provider phrased something differently.
 */
export const PROVIDER_FAILURES = {
  credential_rejected: {
    code: "provider_credential_rejected",
    owner: "customer",
    description: "The provider rejected the credential this Call was using.",
  },
  permission_denied: {
    code: "provider_permission_denied",
    owner: "customer",
    description: "The credential this Call was using is not permitted to perform this operation.",
  },
  quota_exhausted: {
    code: "provider_quota_exhausted",
    owner: "customer",
    description: "The provider account this Call was using has no remaining quota or credit.",
  },
  rate_limited: {
    code: "provider_rate_limited",
    owner: "provider",
    description: "The provider rate-limited this Call.",
  },
  unavailable: {
    code: "provider_unavailable",
    owner: "provider",
    description: "The provider was unavailable during this Call.",
  },
  timed_out: {
    code: "provider_timed_out",
    owner: "provider",
    description: "The provider stopped responding during this Call.",
  },
  bad_request: {
    code: "provider_rejected_request",
    owner: "acalys",
    description: "The provider rejected the request Acalys made. This is an Acalys defect, not a problem with the provider account.",
  },
  unclassified: {
    code: "provider_failed",
    owner: "acalys",
    description: "The provider failed in a way this build does not recognize.",
  },
} as const satisfies Record<string, ProviderFailureDefinition>;

export type ProviderFailureKey = keyof typeof PROVIDER_FAILURES;

/** Which part of the pipeline was talking to the provider. Non-secret, and always useful. */
export type ProviderFailureRole = "transcriber" | "model" | "voice" | "realtime";

export type ClassifiedProviderFailure = {
  readonly code: string;
  readonly owner: ProviderFailureOwner;
  readonly role: ProviderFailureRole;
  /** The provider that failed. Omitted for the realtime transport, which is not a provider. */
  readonly providerKey?: string;
};

/**
 * Reads an HTTP status off a thrown value, without guessing.
 *
 * Provider SDKs disagree about the field name and agree about nothing else, so the three common
 * spellings are read and anything else is left unclassified. Deliberately NOT a message scan:
 * matching "unauthorized" in free text would classify a provider that merely mentioned the word
 * in an unrelated sentence, and a wrong owner on a failure sends the wrong person to fix it.
 */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  for (const field of ["status", "statusCode", "httpStatus"] as const) {
    const value = (error as Record<string, unknown>)[field];
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  return undefined;
}

/** Node and undici surface connection failures as a string `code` rather than a status. */
function transportCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>).code;
  return typeof value === "string" ? value : undefined;
}

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET",
]);

/**
 * Classify one provider failure.
 *
 * An unrecognized failure is `provider_failed` owned by ACALYS, not by the customer. Getting
 * that default backwards would tell a customer their provider account is broken every time this
 * build met something it had not seen, which is the most damaging possible way to be wrong here:
 * they would re-issue a working key.
 */
export function classifyProviderFailure(
  error: unknown,
  context: { role: ProviderFailureRole; providerKey?: string },
): ClassifiedProviderFailure {
  const definition = PROVIDER_FAILURES[classifyKey(error)];
  return {
    code: definition.code,
    owner: definition.owner,
    role: context.role,
    ...(context.providerKey ? { providerKey: context.providerKey } : {}),
  };
}

function classifyKey(error: unknown): ProviderFailureKey {
  // An Acalys refusal raised before the provider was ever contacted already carries its own
  // decided meaning; re-deriving one from a status it does not have would lose it.
  const acalysCode = typeof error === "object" && error !== null
    ? (error as Record<string, unknown>).code
    : undefined;
  if (typeof acalysCode === "string" && acalysCode.startsWith("RUNTIME_PROVIDER_")) {
    return acalysCode === "RUNTIME_PROVIDER_CREDENTIAL_GONE" ? "credential_rejected" : "unclassified";
  }

  const status = statusOf(error);
  if (status !== undefined) {
    if (status === 401) return "credential_rejected";
    if (status === 403) return "permission_denied";
    // 402 is the one unambiguous billing status. A 429 is a rate limit and NOT a quota
    // failure: they read alike and have opposite owners, so the specific one is only claimed
    // where the provider actually said it.
    if (status === 402) return "quota_exhausted";
    if (status === 429) return "rate_limited";
    if (status === 408 || status === 504) return "timed_out";
    if (status >= 500) return "unavailable";
    if (status >= 400) return "bad_request";
  }

  const transport = transportCodeOf(error);
  if (transport) {
    if (TIMEOUT_CODES.has(transport)) return "timed_out";
    if (UNAVAILABLE_CODES.has(transport)) return "unavailable";
  }

  return "unclassified";
}

/** The stable code for a failure with no provider involved at all. */
export const RUNTIME_EXECUTION_FAILED = "runtime_execution_failed";

/**
 * The durable failure code for a session end.
 *
 * Bounded to what `runtime_sessions.failure_code` accepts and to the character set the
 * provisioning path already sanitizes to, so a code minted here can never be mangled on its way
 * to a customer-visible `endedReason`.
 */
export function durableFailureCode(failure: ClassifiedProviderFailure | undefined): string {
  if (!failure) return RUNTIME_EXECUTION_FAILED;
  const provider = failure.providerKey ? `:${failure.providerKey}` : "";
  return `${failure.code}${provider}`.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 128);
}
