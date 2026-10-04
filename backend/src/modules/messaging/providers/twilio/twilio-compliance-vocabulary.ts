import type { RegistrationStatus } from "../../compliance/registration-domain.js";

/**
 * Twilio's registration status words, as Acalys' generic lifecycle (SMS phase 3A). Only this file
 * knows them; the raw word is kept beside the normalized status as diagnostics.
 *
 * Sources (retrieved 2026-10-03): Trust Hub CustomerProfile `status`; BrandRegistration `status`;
 * UsAppToPerson `campaign_status`; Tollfree Verification `status`. A word not listed here is not
 * guessed at: it normalizes to `null`, and the caller leaves the record's status as it was.
 */

/** Trust Hub CustomerProfile / TrustProduct `status`. */
const PROFILE: Readonly<Record<string, RegistrationStatus>> = {
  "draft": "draft",
  "pending-review": "submitted",
  "in-review": "pending",
  "twilio-approved": "approved",
  "twilio-rejected": "rejected",
};

/** BrandRegistration `status`. Deletion is the end of a brand, never a pause. */
const BRAND: Readonly<Record<string, RegistrationStatus>> = {
  PENDING: "submitted",
  IN_REVIEW: "pending",
  APPROVED: "approved",
  FAILED: "rejected",
  SUSPENDED: "suspended",
  DELETION_PENDING: "cancelled",
  DELETION_FAILED: "cancelled",
};

/** UsAppToPerson `campaign_status`: IN_PROGRESS while vetting, then VERIFIED or FAILED; rarely SUSPENDED. */
const CAMPAIGN: Readonly<Record<string, RegistrationStatus>> = {
  IN_PROGRESS: "pending",
  VERIFIED: "approved",
  FAILED: "rejected",
  SUSPENDED: "suspended",
};

/** Tollfree Verification `status`. */
const TOLL_FREE: Readonly<Record<string, RegistrationStatus>> = {
  PENDING_REVIEW: "submitted",
  IN_REVIEW: "pending",
  TWILIO_APPROVED: "approved",
  TWILIO_REJECTED: "rejected",
};

export function twilioProfileStatus(word: string): RegistrationStatus | null {
  return PROFILE[word] ?? null;
}

export function twilioBrandStatus(word: string): RegistrationStatus | null {
  return BRAND[word] ?? null;
}

export function twilioCampaignStatus(word: string): RegistrationStatus | null {
  return CAMPAIGN[word] ?? null;
}

export function twilioTollFreeStatus(word: string): RegistrationStatus | null {
  return TOLL_FREE[word] ?? null;
}

/**
 * Twilio refusal codes a compliance mutation can return, as Acalys' closed codes. Only codes whose
 * meaning Twilio documents: 21712 (sender in another Messaging Service), 30933/30934 (campaign
 * missing its Privacy Policy / Terms URL). Anything else is classified by HTTP status alone.
 */
export function twilioComplianceRefusal(httpStatus: number | null, code: number | null): { code: string; retryable: boolean } {
  if (code === 21712) return { code: "sender_in_other_service", retryable: false };
  if (code === 30933) return { code: "privacy_policy_url_required", retryable: false };
  if (code === 30934) return { code: "terms_and_conditions_url_required", retryable: false };
  if (httpStatus === 401 || httpStatus === 403) return { code: "provider_authentication_failed", retryable: false };
  if (httpStatus === 404) return { code: "provider_resource_not_found", retryable: false };
  if (httpStatus === 409) return { code: "provider_conflict", retryable: false };
  if (httpStatus === 429) return { code: "provider_rate_limited", retryable: true };
  return { code: "provider_rejected", retryable: false };
}

/** Twilio's documented toll-free verification enumerations (Tollfree Verification resource, retrieved 2026-10-03). */
export const TWILIO_TOLL_FREE_ENUMS = {
  useCaseCategories: [
    "TWO_FACTOR_AUTHENTICATION", "ACCOUNT_NOTIFICATIONS", "CUSTOMER_CARE", "CHARITY_NONPROFIT", "DELIVERY_NOTIFICATIONS",
    "FRAUD_ALERT_MESSAGING", "EVENTS", "HIGHER_EDUCATION", "K12", "MARKETING", "POLLING_AND_VOTING_NON_POLITICAL",
    "POLITICAL_ELECTION_CAMPAIGNS", "PUBLIC_SERVICE_ANNOUNCEMENT", "SECURITY_ALERT",
  ],
  optInType: ["VERBAL", "WEB_FORM", "PAPER_FORM", "VIA_TEXT", "MOBILE_QR_CODE", "IMPORT", "IMPORT_PLEASE_REPLACE"],
  businessRegistrationAuthority: [
    "EIN", "CBN", "CRN", "PROVINCIAL_NUMBER", "VAT", "ACN", "ABN", "BRN", "SIREN", "SIRET", "NZBN", "USt-IdNr", "CIF", "NIF", "CNPJ", "UID", "NEQ", "OTHER",
  ],
} as const;
