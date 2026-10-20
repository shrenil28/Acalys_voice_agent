import type { MessagingComplianceDecision } from "../compliance-domain.js";

/**
 * The US requirement a refusal is about, as one code (US_A2P_CAMPAIGN_PENDING, US_TFV_REQUIRED ...):
 * a detail beside the generic public code, so the API does not multiply top-level codes per country.
 */
export function usRequirementCode(decision: MessagingComplianceDecision): string | null {
  if (decision.jurisdiction !== "US") return null;
  const [reason] = decision.reasons;
  if (!reason) return null;
  const kind = reason.registrationType === "us_a2p_brand" ? "US_A2P_BRAND"
    : reason.registrationType === "us_a2p_campaign" ? "US_A2P_CAMPAIGN"
      : reason.registrationType === "us_toll_free" ? "US_TFV" : null;
  switch (reason.code) {
    case "us_a2p_campaign_missing": return "US_A2P_CAMPAIGN_REQUIRED";
    case "us_a2p_brand_missing": return "US_A2P_BRAND_REQUIRED";
    case "us_tfv_missing": return "US_TFV_REQUIRED";
    case "us_a2p_endpoint_assignment_pending":
    case "us_a2p_endpoint_assignment_failed":
    case "us_a2p_endpoint_assignment_removed": return "US_A2P_ENDPOINT_ASSIGNMENT_REQUIRED";
    case "registration_pending":
    case "registration_unverified": return kind ? `${kind}_PENDING` : null;
    case "registration_rejected": return kind ? `${kind}_REJECTED` : null;
    case "registration_suspended": return kind ? `${kind}_SUSPENDED` : null;
    case "registration_expired":
    case "registration_cancelled": return kind ? `${kind}_REQUIRED` : null;
    default: return reason.code.startsWith("us_") || reason.code.startsWith("registration_") ? "US_MESSAGING_REGISTRATION_ACTION_REQUIRED" : null;
  }
}
