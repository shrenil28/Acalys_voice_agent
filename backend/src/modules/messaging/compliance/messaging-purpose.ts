/**
 * Why a message is being sent, in provider-neutral words (SMS phase 2).
 *
 * Domain context a jurisdiction policy interprets; never a legal conclusion on its own. Labelling
 * a text `transactional` does not make it exempt from anything: whether a purpose needs consent,
 * registration or a template is the policy's decision, made from facts.
 *
 * Purpose comes from the sender's configuration -- the API caller's intent, a Tool's settings, a
 * campaign -- and never from model output. Traffic that does not say is `unknown`, and is never
 * silently relabelled as transactional or marketing.
 */
export type MessagingPurpose =
  | "conversational"
  | "customer_support"
  | "transactional"
  | "service"
  | "security"
  | "otp"
  | "marketing"
  | "promotional"
  | "unknown";

export const MESSAGING_PURPOSES: readonly MessagingPurpose[] = [
  "conversational", "customer_support", "transactional", "service", "security", "otp", "marketing", "promotional", "unknown",
];

/** The purposes a consent fact can be scoped to: every purpose except `unknown`, which is not a scope. */
export type ConsentPurpose = Exclude<MessagingPurpose, "unknown">;

export const CONSENT_PURPOSES: readonly ConsentPurpose[] = MESSAGING_PURPOSES.filter(
  (purpose): purpose is ConsentPurpose => purpose !== "unknown",
);

export function isMessagingPurpose(value: unknown): value is MessagingPurpose {
  return typeof value === "string" && (MESSAGING_PURPOSES as readonly string[]).includes(value);
}
