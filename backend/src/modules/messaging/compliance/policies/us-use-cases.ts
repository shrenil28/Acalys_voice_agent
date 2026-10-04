import type { MessagingPurpose } from "../messaging-purpose.js";

/**
 * Whether a message's stated purpose fits what its sender is registered for (SMS phase 3A).
 *
 * A sender registered for one use case is not thereby valid for unrelated traffic: a 2FA campaign
 * does not cover marketing. This is the one mapping between Acalys' purposes and the registration
 * vocabularies -- A2P 10DLC campaign use cases (The Campaign Registry's, as the provider returns
 * them) and toll-free verification use-case categories. It is Acalys' reading of what each use
 * case is for, applied as a consistency check, not a legal classification.
 *
 * `unknown` purpose is never reinterpreted: the answer is `unknown`, and the policy records that
 * nothing could be checked. A registration vocabulary code this table does not know is
 * `needs_configuration`, never assumed compatible.
 */
export type UseCaseCompatibility = "compatible" | "incompatible" | "unknown" | "needs_configuration";

/** Mixed and low-volume campaigns cover any standard purpose; a sole proprietor's one campaign likewise. */
const BROAD_A2P = ["MIXED", "LOW_VOLUME", "SOLE_PROPRIETOR"];

const A2P_BY_PURPOSE: Readonly<Record<Exclude<MessagingPurpose, "unknown">, readonly string[]>> = {
  otp: ["2FA", ...BROAD_A2P],
  security: ["SECURITY_ALERT", "FRAUD_ALERT", "2FA", "ACCOUNT_NOTIFICATION", ...BROAD_A2P],
  transactional: ["ACCOUNT_NOTIFICATION", "DELIVERY_NOTIFICATION", "CUSTOMER_CARE", "HIGHER_EDUCATION", "K12_EDUCATION", ...BROAD_A2P],
  service: ["ACCOUNT_NOTIFICATION", "DELIVERY_NOTIFICATION", "CUSTOMER_CARE", "PUBLIC_SERVICE_ANNOUNCEMENT", "EMERGENCY", "HIGHER_EDUCATION", "K12_EDUCATION", ...BROAD_A2P],
  customer_support: ["CUSTOMER_CARE", "ACCOUNT_NOTIFICATION", ...BROAD_A2P],
  conversational: ["CUSTOMER_CARE", "PROXY", ...BROAD_A2P],
  marketing: ["MARKETING", ...BROAD_A2P],
  promotional: ["MARKETING", ...BROAD_A2P],
};

const TOLL_FREE_BY_PURPOSE: Readonly<Record<Exclude<MessagingPurpose, "unknown">, readonly string[]>> = {
  otp: ["TWO_FACTOR_AUTHENTICATION"],
  security: ["SECURITY_ALERT", "FRAUD_ALERT_MESSAGING", "TWO_FACTOR_AUTHENTICATION", "ACCOUNT_NOTIFICATIONS"],
  transactional: ["ACCOUNT_NOTIFICATIONS", "DELIVERY_NOTIFICATIONS", "CUSTOMER_CARE", "EVENTS", "HIGHER_EDUCATION", "K12"],
  service: ["ACCOUNT_NOTIFICATIONS", "DELIVERY_NOTIFICATIONS", "CUSTOMER_CARE", "EVENTS", "PUBLIC_SERVICE_ANNOUNCEMENT", "HIGHER_EDUCATION", "K12"],
  customer_support: ["CUSTOMER_CARE", "ACCOUNT_NOTIFICATIONS"],
  conversational: ["CUSTOMER_CARE"],
  marketing: ["MARKETING"],
  promotional: ["MARKETING"],
};

const known = (table: Readonly<Record<string, readonly string[]>>) => new Set(Object.values(table).flat());
const KNOWN_A2P = known(A2P_BY_PURPOSE);
const KNOWN_TOLL_FREE = known(TOLL_FREE_BY_PURPOSE);

function compatibility(
  purpose: MessagingPurpose,
  registered: readonly string[],
  table: Readonly<Record<string, readonly string[]>>,
  knownCodes: ReadonlySet<string>,
): UseCaseCompatibility {
  if (purpose === "unknown") return "unknown";
  if (registered.length === 0 || registered.some((code) => !knownCodes.has(code))) {
    // A registration whose use case this table cannot read is a configuration question, not a yes.
    if (registered.some((code) => table[purpose]?.includes(code))) return "compatible";
    return "needs_configuration";
  }
  return registered.some((code) => table[purpose]?.includes(code)) ? "compatible" : "incompatible";
}

/** A message's purpose against an A2P 10DLC campaign's use case. */
export function a2pUseCaseCompatibility(purpose: MessagingPurpose, useCase: string | null): UseCaseCompatibility {
  return compatibility(purpose, useCase ? [useCase] : [], A2P_BY_PURPOSE, KNOWN_A2P);
}

/** A message's purpose against a toll-free verification's use-case categories. */
export function tollFreeUseCaseCompatibility(purpose: MessagingPurpose, categories: readonly string[]): UseCaseCompatibility {
  return compatibility(purpose, categories, TOLL_FREE_BY_PURPOSE, KNOWN_TOLL_FREE);
}
