import type { SmsProviderCapabilities } from "../sms-capabilities.js";
import type { MessagingEndpointRef, SmsSenderClass } from "../sms-domain.js";
import type { ConsentEvent, CurrentConsentState } from "./consent-ledger.js";
import type { MessagingPurpose } from "./messaging-purpose.js";
import type { RegistrationSnapshot, RegistrationType } from "./registration-domain.js";

/**
 * The outbound compliance decision, as data (SMS phase 2B).
 *
 * Machine-readable all the way down: a code, closed reason codes, remediation actions and the
 * policy version that decided. Nothing anywhere branches on a human-readable string.
 */

export type ComplianceDecisionCode =
  | "ALLOW"
  | "RECIPIENT_SUPPRESSED"
  | "CONSENT_REQUIRED"
  | "CONSENT_UNKNOWN"
  | "REGISTRATION_REQUIRED"
  | "REGISTRATION_PENDING"
  | "REGISTRATION_REJECTED"
  | "REGISTRATION_SUSPENDED"
  | "ENDPOINT_NOT_ELIGIBLE"
  | "DESTINATION_UNSUPPORTED"
  | "PURPOSE_UNSUPPORTED"
  | "POLICY_ACTION_REQUIRED"
  | "POLICY_UNAVAILABLE";

export const COMPLIANCE_DECISION_CODES: readonly ComplianceDecisionCode[] = [
  "ALLOW", "RECIPIENT_SUPPRESSED", "CONSENT_REQUIRED", "CONSENT_UNKNOWN", "REGISTRATION_REQUIRED", "REGISTRATION_PENDING",
  "REGISTRATION_REJECTED", "REGISTRATION_SUSPENDED", "ENDPOINT_NOT_ELIGIBLE", "DESTINATION_UNSUPPORTED", "PURPOSE_UNSUPPORTED",
  "POLICY_ACTION_REQUIRED", "POLICY_UNAVAILABLE",
];

export type ComplianceReasonCode =
  | "endpoint_not_owned"
  | "endpoint_inactive"
  | "endpoint_outbound_unsupported"
  // The sender's inbound texts do not provably reach Acalys (a provider that routes by binding).
  | "endpoint_inbound_route_unconfirmed"
  | "recipient_revoked_all"
  | "recipient_revoked_purpose"
  | "consent_not_granted"
  | "consent_unknown"
  | "purpose_not_accepted"
  | "registration_missing"
  | "registration_draft"
  | "registration_action_required"
  | "registration_pending"
  | "registration_rejected"
  | "registration_suspended"
  | "registration_expired"
  | "registration_cancelled"
  | "registration_unverified"
  | "legacy_policy"
  | "policy_not_found"
  | "policy_error"
  // United States (SMS phase 3A): which requirement of which route is not met.
  | "us_route_ready"
  | "us_registration_not_applicable"
  | "us_sender_class_unknown"
  | "us_a2p_campaign_missing"
  | "us_a2p_brand_missing"
  | "us_registration_account_mismatch"
  | "us_a2p_endpoint_assignment_pending"
  | "us_a2p_endpoint_assignment_failed"
  | "us_a2p_endpoint_assignment_removed"
  | "us_tfv_missing"
  | "us_tfv_number_mismatch"
  | "us_registration_grace"
  | "us_use_case_incompatible"
  | "us_use_case_unmapped"
  | "us_purpose_unverified"
  | "us_marketing_consent_required"
  // India (SMS phase 4A): which DLT requirement of the domestic route is not met.
  | "india_route_ready"
  | "india_not_applicable"
  | "india_sender_not_dlt_header"
  | "india_destination_not_domestic"
  | "india_principal_entity_required"
  | "india_principal_entity_pending"
  | "india_header_required"
  | "india_header_pending"
  | "india_header_inactive"
  | "india_header_category_mismatch"
  | "india_freeform_sms_not_allowed"
  | "india_template_required"
  | "india_template_pending"
  | "india_template_inactive"
  | "india_template_header_mismatch"
  | "india_template_category_mismatch"
  | "india_template_category_needs_configuration"
  | "india_template_variable_missing"
  | "india_template_variable_invalid"
  | "india_template_variable_type_mismatch"
  | "india_template_resource_not_whitelisted"
  | "india_consent_required"
  | "india_consent_template_required"
  | "india_consent_reacquisition_wait"
  | "india_recipient_preference_blocked"
  | "india_preference_scrubbed_by_access_provider"
  | "india_telemarketer_chain_required"
  | "india_telemarketer_chain_pending"
  | "india_telemarketer_chain_too_long"
  | "india_route_required"
  | "india_route_not_ready"
  | "india_route_not_domestic";

export type ComplianceReason = {
  readonly code: ComplianceReasonCode;
  readonly jurisdiction?: string;
  readonly registrationId?: string;
  readonly registrationType?: RegistrationType;
};

export type ComplianceRemediationAction =
  | "submit_toll_free_verification"
  | "attach_sender"
  | "register_brand"
  | "register_campaign"
  | "verify_sender_class"
  | "adopt_provider_account"
  | "recipient_must_resubscribe"
  | "set_purpose"
  | "record_consent"
  | "link_registration"
  | "complete_registration"
  | "replace_registration"
  | "enable_endpoint"
  | "confirm_inbound_route"
  | "register_principal_entity"
  | "register_header"
  | "register_content_template"
  | "use_registered_template"
  | "correct_template_variables"
  | "whitelist_resource"
  | "register_consent_template"
  | "acquire_consent"
  | "register_telemarketer_chain"
  | "configure_route"
  | "contact_support";

export type ComplianceRemediation = {
  readonly action: ComplianceRemediationAction;
  readonly registrationType?: RegistrationType;
  readonly registrationId?: string;
};

/**
 * When the decision is taken: as the message is admitted, and again just before the provider is
 * asked. A scheduled message (a later phase) is admitted when scheduled and dispatched later, and
 * a STOP or a suspension in between must still stop it.
 */
export type ComplianceStage = "admission" | "dispatch";

/** Everything a decision is made from. Provider-neutral: a provider is only a key here. */
export type MessagingComplianceContext = {
  readonly organizationId: string;
  readonly recipient: string;
  readonly endpoint: MessagingEndpointRef;
  readonly provider: string;
  readonly senderClass: SmsSenderClass;
  /** ISO 3166-1 alpha-2 of the recipient's number, when the numbering plan says. */
  readonly destinationCountry: string | null;
  /** ISO 3166-1 alpha-2 the endpoint sends from, when known. */
  readonly senderCountry: string | null;
  readonly purpose: MessagingPurpose;
  /**
   * What is sent. `template`: the send named a registered template and supplied values, which its
   * owner rendered (or failed to: `problems`); null for a free-form body. Never persisted with a
   * decision beyond the template id and version.
   */
  readonly content: { readonly body: string; readonly template: TemplateUse | null };
  /** The recipient's consent facts, as recorded (the ledger), for policies that read history. */
  readonly consentEvents: readonly ConsentEvent[];
  /**
   * What a jurisdiction's own records say about this send (India: the PE, Header, Template, chain
   * and route), gathered by that jurisdiction's facts gatherer, by jurisdiction code. Opaque here.
   */
  readonly jurisdictionFacts: Readonly<Record<string, unknown>>;
  /**
   * The endpoint's provider has no implemented transport yet, and the sender's jurisdiction asks to
   * be evaluated first: the engine judges compliance as if transport existed, and the caller then
   * refuses for the missing transport -- so a business sees what its registrations lack before it
   * learns no provider carries the route.
   */
  readonly transportPreflight: boolean;
  readonly capabilities: SmsProviderCapabilities;
  readonly consent: CurrentConsentState;
  /** The registrations linked to the endpoint. */
  readonly registrations: readonly RegistrationSnapshot[];
  readonly stage: ComplianceStage;
  readonly now: Date;
};

export type PolicyRef = { readonly id: string; readonly version: string; readonly jurisdiction: string };

/** A registered template a send used. */
export type TemplateUse = {
  readonly id: string;
  readonly version: number;
  readonly problems: readonly { readonly variable: string; readonly code: string }[];
};

export type MessagingComplianceDecision = {
  readonly allowed: boolean;
  readonly code: ComplianceDecisionCode;
  /** The policy that decided (for ALLOW: the destination's); the platform's own for platform checks. */
  readonly policy: PolicyRef;
  /** Every policy consulted, in order, as id@version. */
  readonly policiesEvaluated: readonly string[];
  readonly jurisdiction: string | null;
  readonly reasons: readonly ComplianceReason[];
  /** Whether the same request could succeed later without anyone acting (it never can today). */
  readonly retryable: boolean;
  readonly remediation: readonly ComplianceRemediation[];
  readonly stage: ComplianceStage;
  readonly evaluatedAt: Date;
};

/** The checks the engine itself owns (ownership, eligibility, global suppression), versioned like a policy. */
export const PLATFORM_POLICY: PolicyRef = { id: "acalys-platform", version: "2026-10-03", jurisdiction: "*" };
