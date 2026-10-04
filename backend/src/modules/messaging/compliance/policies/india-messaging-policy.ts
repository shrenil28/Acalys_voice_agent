import { RuleBasedMessagingPolicy } from "../jurisdiction-policy.js";

/**
 * The India policy -- a skeleton (SMS phase 2B).
 *
 * NOT an encoding of India's commercial-communication rules. Like the US skeleton, it adds only
 * what a customer explicitly configures: an India registration linked to a sender (principal
 * entity, header, content or consent template, telemarketer chain) must be usable.
 *
 * Not enforced yet, pending the India phase and a check against current authoritative sources:
 * registration being required for every sender, template matching, consent templates, the
 * telemarketer chain. Acalys has no Indian SMS provider today, so no traffic reaches this policy
 * except to Indian recipients from a provider that already serves them.
 */
export const INDIA_MESSAGING_POLICY = new RuleBasedMessagingPolicy(
  {
    id: "in-sms-base",
    version: "2026-10-03.skeleton",
    jurisdiction: "IN",
    lifecycle: "active",
    effectiveFrom: null,
    effectiveUntil: null,
    enforcement: "legacy_compatible",
    verifiedAt: null,
    sourceReferences: [],
  },
  ["india_principal_entity", "india_header", "india_content_template", "india_consent_template", "india_telemarketer_chain"],
  { registrationRequirement: "when_linked", refusedPurposes: [], purposesRequiringConsent: [] },
);
