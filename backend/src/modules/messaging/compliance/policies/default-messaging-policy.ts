import { RuleBasedMessagingPolicy } from "../jurisdiction-policy.js";

/**
 * The default policy (SMS phase 2B): every jurisdiction without one of its own.
 *
 * Exactly what Acalys enforced before phase 2, now as a versioned policy: a recipient's
 * revocation (all purposes, or the purpose being sent) blocks; nothing else does. No consent
 * grant is required and no registration is checked, because no rule here has been verified
 * against any country's law -- the default keeps working traffic working, and says so with the
 * `legacy_policy` reason on every decision it allows.
 */
export const DEFAULT_MESSAGING_POLICY = new RuleBasedMessagingPolicy(
  {
    id: "default-sms",
    version: "2026-10-03.1",
    jurisdiction: "*",
    lifecycle: "active",
    effectiveFrom: null,
    effectiveUntil: null,
    enforcement: "legacy_compatible",
    verifiedAt: null,
    sourceReferences: [],
  },
  [],
  { registrationRequirement: "none", refusedPurposes: [], purposesRequiringConsent: [] },
);
