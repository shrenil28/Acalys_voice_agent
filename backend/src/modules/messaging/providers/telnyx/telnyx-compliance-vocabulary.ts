import type { RegistrationStatus } from "../../compliance/registration-domain.js";

/**
 * Telnyx's registration status words, as Acalys' generic lifecycle (SMS phase 3B). Only this file
 * knows them; the raw word is kept beside the normalized status as diagnostics.
 *
 * Sources (retrieved 2026-10-04, developers.telnyx.com): Get Brand (`status`, `identityStatus`),
 * 10DLC Brand Registration guide (identity statuses), Get Campaign (`campaignStatus`,
 * `submissionStatus`, `status`), 10DLC Event Notifications (campaign status flow), Phone Number
 * Campaigns (`assignmentStatus`), Toll-Free Verification Requests (`verificationStatus`).
 *
 * Approval is read strictly. A campaign's `status: ACTIVE` is NOT approval -- the API reference says
 * a newly created campaign defaults to ACTIVE -- only `campaignStatus: MNO_PROVISIONED` (the state
 * Telnyx's VERIFIED event announces: provisioned with the carriers) is. A brand is approved only
 * when registered (`OK`) AND its identity is verified (`VERIFIED` / `VETTED_VERIFIED`);
 * `SELF_DECLARED` is "created, not yet verified".
 */

/** A brand: registration `status` and `identityStatus` together. */
export function telnyxBrandStatus(status: string, identity: string): RegistrationStatus | null {
  if (status === "REGISTRATION_FAILED") return "rejected";
  if (status === "REGISTRATION_PENDING") return "pending";
  if (status !== "OK") return null;
  switch (identity) {
    case "VERIFIED": case "VETTED_VERIFIED": return "approved";
    // Verification failed: the business must correct or appeal.
    case "UNVERIFIED": return "rejected";
    // Registered, identity not verified yet (a sole proprietor before its PIN, too).
    case "SELF_DECLARED": case "PENDING": case "": return "pending";
    default: return null;
  }
}

const CAMPAIGN: Readonly<Record<string, RegistrationStatus>> = {
  TCR_PENDING: "submitted",
  TCR_ACCEPTED: "pending",
  TELNYX_ACCEPTED: "pending",
  MNO_PENDING: "pending",
  MNO_ACCEPTED: "pending",
  MNO_PROVISIONED: "approved",
  TCR_FAILED: "rejected",
  TELNYX_FAILED: "rejected",
  MNO_REJECTED: "rejected",
  MNO_PROVISIONING_FAILED: "rejected",
  TCR_SUSPENDED: "suspended",
  TCR_EXPIRED: "expired",
};

/**
 * A campaign: `campaignStatus` decides; an expired subscription (`status: EXPIRED`) or a T-Mobile
 * suspension overrides an approval; before TCR has a status, the submission's own.
 */
export function telnyxCampaignStatus(input: {
  campaignStatus: string; submissionStatus: string; status: string; tMobileSuspended: boolean;
}): RegistrationStatus | null {
  const mapped = CAMPAIGN[input.campaignStatus] ?? null;
  if (input.status === "EXPIRED") return "expired";
  // Suspended on one carrier is not a campaign Acalys sends on.
  if (input.tMobileSuspended && (mapped === "approved" || mapped === "pending")) return "suspended";
  if (mapped) return mapped;
  if (input.submissionStatus === "FAILED") return "rejected";
  if (input.submissionStatus === "PENDING" || input.submissionStatus === "CREATED") return "submitted";
  return null;
}

const TOLL_FREE: Readonly<Record<string, RegistrationStatus>> = {
  "Verified": "approved",
  "Rejected": "rejected",
  // Telnyx asks the business for something: it must act.
  "Waiting For Customer": "action_required",
  "Waiting For Vendor": "pending",
  "Waiting For Telnyx": "pending",
  "In Progress": "pending",
};

export function telnyxTollFreeStatus(status: string): RegistrationStatus | null {
  return TOLL_FREE[status] ?? null;
}

/**
 * A refused registration mutation (HTTP 4xx other than 408) as an Acalys code. Telnyx's 10DLC
 * errors carry no closed code vocabulary Acalys can rely on, so the HTTP status decides; nothing of
 * the body's text is kept. 429 is the provider throttling: nothing happened, and it may be retried.
 */
export function telnyxComplianceRefusal(httpStatus: number): { code: string; retryable: boolean } {
  switch (httpStatus) {
    case 401: case 403: return { code: "provider_credentials_refused", retryable: false };
    case 402: return { code: "provider_payment_required", retryable: false };
    case 404: return { code: "provider_resource_not_found", retryable: false };
    case 409: return { code: "provider_conflict", retryable: false };
    case 429: return { code: "provider_rate_limited", retryable: true };
    case 400: case 422: return { code: "provider_validation_failed", retryable: false };
    default: return { code: "provider_refused", retryable: false };
  }
}

/** Telnyx's toll-free verification enumerations (Submit Verification Request, retrieved 2026-10-04). */
export const TELNYX_TOLL_FREE_ENUMS = {
  useCase: [
    "2FA", "App Notifications", "Appointments", "Auctions", "Auto Repair Services", "Bank Transfers", "Billing", "Booking Confirmations",
    "Business Updates", "COVID-19 Alerts", "Career Training", "Chatbot", "Conversational / Alerts", "Courier Services & Deliveries",
    "Emergency Alerts", "Events & Planning", "Financial Services", "Fraud Alerts", "Fundraising", "General Marketing", "General School Updates",
    "HR / Staffing", "Healthcare Alerts", "Housing Community Updates", "Insurance Services", "Job Dispatch", "Legal Services", "Mixed",
    "Motivational Reminders", "Notary Notifications", "Order Notifications", "Political", "Public Works", "Real Estate Services",
    "Religious Services", "Repair and Diagnostics Alerts", "Rewards Program", "Surveys", "System Alerts", "Voting Reminders",
    "Waitlist Alerts", "Webinar Reminders", "Workshop Alerts",
  ],
  messageVolume: ["10", "100", "1,000", "10,000", "100,000", "250,000", "500,000", "750,000", "1,000,000", "5,000,000", "10,000,000+"],
} as const;

/** Telnyx's 10DLC brand enumerations (Create Brand, retrieved 2026-10-04). */
export const TELNYX_BRAND_ENUMS = {
  entityTypes: ["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"],
  stockExchanges: [
    "NONE", "NASDAQ", "NYSE", "AMEX", "AMX", "ASX", "B3", "BME", "BSE", "FRA", "ICEX", "JPX", "JSE", "KRX", "LON", "NSE", "OMX", "SEHK",
    "SSE", "STO", "SWX", "SZSE", "TSX", "TWSE", "VSE",
  ],
  altBusinessIdTypes: ["NONE", "DUNS", "GIIN", "LEI"],
} as const;
