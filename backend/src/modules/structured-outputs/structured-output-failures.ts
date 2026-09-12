/**
 * Why an extraction did not produce a value.
 *
 * A closed taxonomy, for the same reason the runtime's provider-failure taxonomy is closed:
 * this code reaches a run record, an operator's dashboard and a metric label, and free text
 * would make it unusable for alerting the moment one provider phrased something differently.
 *
 * Each code answers two questions that a raw error message does not: is it worth retrying, and
 * WHOSE problem is it. Those are different questions with different owners, and conflating them
 * is how a customer ends up re-issuing a working API key because of an Acalys bug.
 */

export type StructuredOutputFailureOwner =
  /** The customer's own configuration or provider account. They can fix it. */
  | "customer"
  /** The model provider: an outage, a rate limit, a timeout. Nobody's configuration is wrong. */
  | "provider"
  /** Acalys: a malformed request, or something this build could not classify. */
  | "acalys";

export type StructuredOutputFailureDefinition = {
  readonly code: string;
  readonly owner: StructuredOutputFailureOwner;
  /**
   * Whether trying the same run again could plausibly succeed.
   *
   * A deterministic failure is never retried: re-sending a schema the provider rejects three
   * times costs money and changes nothing, and it delays the honest answer.
   */
  readonly retryable: boolean;
  /** One line, safe to show a customer. Never interpolates provider text. */
  readonly description: string;
};

export const STRUCTURED_OUTPUT_FAILURES = {
  provider_timeout: {
    code: "provider_timeout",
    owner: "provider",
    retryable: true,
    description: "The model provider did not respond in time.",
  },
  provider_rate_limited: {
    code: "provider_rate_limited",
    owner: "provider",
    retryable: true,
    description: "The model provider rate-limited this extraction.",
  },
  provider_unavailable: {
    code: "provider_unavailable",
    owner: "provider",
    retryable: true,
    description: "The model provider was unavailable.",
  },
  provider_5xx: {
    code: "provider_5xx",
    owner: "provider",
    retryable: true,
    description: "The model provider returned a server error.",
  },
  /**
   * The provider REFUSED the request, as opposed to failing to serve it.
   *
   * Not retryable: a 400 means the request itself is wrong, and the request is identical on
   * every attempt.
   */
  provider_rejected_request: {
    code: "provider_rejected_request",
    owner: "acalys",
    retryable: false,
    description: "The model provider rejected the extraction request. This is an Acalys defect rather than a problem with the provider account.",
  },
  credential_rejected: {
    code: "credential_rejected",
    owner: "customer",
    retryable: false,
    description: "The model provider rejected the credential this extraction used.",
  },
  credential_unavailable: {
    code: "credential_unavailable",
    owner: "customer",
    retryable: false,
    description: "No usable provider account is configured for the model this structured output requires.",
  },
  quota_exhausted: {
    code: "quota_exhausted",
    owner: "customer",
    retryable: false,
    description: "The organization has used its configured allowance for this provider.",
  },
  unsupported_model: {
    code: "unsupported_model",
    owner: "customer",
    retryable: false,
    description: "This deployment cannot execute the model provider this structured output selects.",
  },
  /** The provider answered, but with nothing usable -- an empty body, or a refusal in prose. */
  invalid_model_response: {
    code: "invalid_model_response",
    owner: "provider",
    retryable: false,
    description: "The model returned no usable content for this extraction.",
  },
  invalid_json: {
    code: "invalid_json",
    owner: "provider",
    retryable: false,
    description: "The model's reply was not valid JSON, and a bounded repair attempt did not fix it.",
  },
  schema_validation_failed: {
    code: "schema_validation_failed",
    owner: "provider",
    retryable: false,
    description: "The extracted value did not satisfy the structured output's schema.",
  },
  result_too_large: {
    code: "result_too_large",
    owner: "provider",
    retryable: false,
    description: "The extracted value exceeded the maximum size Acalys will store.",
  },
  unsafe_result: {
    code: "unsafe_result",
    owner: "provider",
    retryable: false,
    description: "The extracted value contained a property name Acalys refuses to store.",
  },
  template_error: {
    code: "template_error",
    owner: "customer",
    retryable: false,
    description: "The custom extraction prompt could not be rendered.",
  },
  context_unavailable: {
    code: "context_unavailable",
    owner: "acalys",
    retryable: false,
    description: "This call's conversation history could not be established, so nothing could be extracted from it.",
  },
  context_too_large: {
    code: "context_too_large",
    owner: "customer",
    retryable: false,
    description: "This call's conversation is larger than the extraction request may be.",
  },
  regex_execution_failed: {
    code: "regex_execution_failed",
    owner: "customer",
    retryable: false,
    description: "The regular expression could not be executed against this call's transcript.",
  },
  definition_invalid: {
    code: "definition_invalid",
    owner: "customer",
    retryable: false,
    description: "The structured output definition is no longer executable.",
  },
  /** The catch-all. Owned by Acalys on purpose -- see below. */
  extraction_failed: {
    code: "extraction_failed",
    owner: "acalys",
    retryable: false,
    description: "The extraction failed in a way this build does not recognize.",
  },
} as const satisfies Record<string, StructuredOutputFailureDefinition>;

export type StructuredOutputFailureKey = keyof typeof STRUCTURED_OUTPUT_FAILURES;
export type StructuredOutputFailureCode = (typeof STRUCTURED_OUTPUT_FAILURES)[StructuredOutputFailureKey]["code"];

export function failure(key: StructuredOutputFailureKey): StructuredOutputFailureDefinition {
  return STRUCTURED_OUTPUT_FAILURES[key];
}

/**
 * Classify a provider error from STRUCTURED signals only.
 *
 * Deliberately no message scanning. Matching "unauthorized" in free text misclassifies a
 * provider that merely used the word, and the runtime's own provider taxonomy made the same
 * call for the same reason.
 *
 * An unrecognised failure is owned by ACALYS, never by the customer. The opposite default tells
 * a customer their provider account is broken every time this build meets something new, and
 * they go and re-issue a key that was working.
 */
export function classifyProviderFailure(input: {
  status?: number;
  /** Node transport codes: ETIMEDOUT, ECONNREFUSED, ABORT_ERR... */
  transportCode?: string;
  aborted?: boolean;
}): StructuredOutputFailureDefinition {
  if (input.aborted || input.transportCode === "ABORT_ERR") return failure("provider_timeout");
  if (input.transportCode) {
    switch (input.transportCode) {
      case "ETIMEDOUT":
      case "UND_ERR_CONNECT_TIMEOUT":
      case "UND_ERR_HEADERS_TIMEOUT":
      case "UND_ERR_BODY_TIMEOUT":
        return failure("provider_timeout");
      case "ECONNREFUSED":
      case "ENOTFOUND":
      case "EAI_AGAIN":
      case "ECONNRESET":
        return failure("provider_unavailable");
      default:
        return failure("extraction_failed");
    }
  }

  const status = input.status;
  if (status === undefined) return failure("extraction_failed");
  if (status === 401) return failure("credential_rejected");
  /**
   * 403 is NOT read as a bad credential.
   *
   * A key entitled to run inference but not to reach one particular model is an ordinary,
   * correct configuration, and the provider catalogue already records that every provider's
   * 403 is inconclusive. Reported as a model-access problem, which is what it usually is.
   */
  if (status === 403) return failure("unsupported_model");
  if (status === 404) return failure("unsupported_model");
  /**
   * 429 is a rate limit and NOT an exhausted quota: they read alike and have opposite owners.
   * Only the unambiguous 402 claims the latter.
   */
  if (status === 402) return failure("quota_exhausted");
  if (status === 408) return failure("provider_timeout");
  if (status === 429) return failure("provider_rate_limited");
  if (status === 503 || status === 502 || status === 504) return failure("provider_unavailable");
  if (status >= 500) return failure("provider_5xx");
  if (status >= 400) return failure("provider_rejected_request");
  return failure("extraction_failed");
}
