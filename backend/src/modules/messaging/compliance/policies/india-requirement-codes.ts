import type { MessagingComplianceDecision } from "../compliance-domain.js";

/**
 * The India requirement a refusal is about, as one code (INDIA_HEADER_PENDING,
 * INDIA_TEMPLATE_VARIABLE_INVALID ...): a detail beside the generic public code, as for the US.
 * Never a DLT platform's or a provider's own text.
 */
const BY_REASON: Readonly<Record<string, string>> = {
  india_sender_not_dlt_header: "INDIA_HEADER_REQUIRED",
  india_destination_not_domestic: "INDIA_ROUTE_REQUIRED",
  india_principal_entity_required: "INDIA_PRINCIPAL_ENTITY_REQUIRED",
  india_principal_entity_pending: "INDIA_PRINCIPAL_ENTITY_PENDING",
  india_header_required: "INDIA_HEADER_REQUIRED",
  india_header_pending: "INDIA_HEADER_PENDING",
  india_header_inactive: "INDIA_HEADER_INACTIVE",
  india_header_category_mismatch: "INDIA_TEMPLATE_CATEGORY_MISMATCH",
  india_freeform_sms_not_allowed: "INDIA_FREEFORM_SMS_NOT_ALLOWED",
  india_template_required: "INDIA_TEMPLATE_REQUIRED",
  india_template_pending: "INDIA_TEMPLATE_PENDING",
  india_template_inactive: "INDIA_TEMPLATE_INACTIVE",
  india_template_header_mismatch: "INDIA_TEMPLATE_REQUIRED",
  india_template_category_mismatch: "INDIA_TEMPLATE_CATEGORY_MISMATCH",
  india_template_category_needs_configuration: "INDIA_TEMPLATE_CATEGORY_MISMATCH",
  india_template_variable_missing: "INDIA_TEMPLATE_VARIABLE_MISSING",
  india_template_variable_invalid: "INDIA_TEMPLATE_VARIABLE_INVALID",
  india_template_variable_type_mismatch: "INDIA_TEMPLATE_VARIABLE_TYPE_MISMATCH",
  india_template_resource_not_whitelisted: "INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED",
  india_consent_required: "INDIA_CONSENT_REQUIRED",
  india_consent_template_required: "INDIA_CONSENT_REQUIRED",
  india_consent_reacquisition_wait: "INDIA_CONSENT_REACQUISITION_WAIT",
  india_recipient_preference_blocked: "INDIA_RECIPIENT_PREFERENCE_BLOCKED",
  india_telemarketer_chain_required: "INDIA_TELEMARKETER_CHAIN_REQUIRED",
  india_telemarketer_chain_pending: "INDIA_TELEMARKETER_CHAIN_PENDING",
  india_telemarketer_chain_too_long: "INDIA_TELEMARKETER_CHAIN_REQUIRED",
  india_route_required: "INDIA_ROUTE_REQUIRED",
  india_route_not_ready: "INDIA_ROUTE_NOT_READY",
  india_route_not_domestic: "INDIA_ROUTE_REQUIRED",
};

const KIND: Readonly<Record<string, string>> = {
  india_principal_entity: "INDIA_PRINCIPAL_ENTITY",
  india_header: "INDIA_HEADER",
  india_content_template: "INDIA_TEMPLATE",
  india_consent_template: "INDIA_CONSENT_TEMPLATE",
  india_telemarketer_chain: "INDIA_TELEMARKETER_CHAIN",
};

export function indiaRequirementCode(decision: MessagingComplianceDecision): string | null {
  if (decision.jurisdiction !== "IN") return null;
  const [reason] = decision.reasons;
  if (!reason) return null;
  const direct = BY_REASON[reason.code];
  if (direct) return direct;
  const kind = reason.registrationType ? KIND[reason.registrationType] : undefined;
  if (!kind) return null;
  switch (reason.code) {
    case "registration_pending":
    case "registration_unverified":
    case "registration_draft":
    case "registration_action_required": return `${kind}_PENDING`;
    case "registration_rejected":
    case "registration_suspended":
    case "registration_expired":
    case "registration_cancelled":
    case "registration_missing": return `${kind}_REQUIRED`;
    default: return null;
  }
}
