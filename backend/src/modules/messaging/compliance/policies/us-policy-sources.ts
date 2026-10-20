/**
 * The authoritative sources behind the United States messaging policy (SMS phase 3A).
 *
 * Every rule `us-messaging-policy.ts` activates names one of these. A source is recorded with
 * when it was retrieved, when it was published, and when it takes (or took) effect: publication
 * is not effect, and a rule adopted but not yet in force is `future` (or `uncertain`, when the
 * date it will take effect is not known), never active.
 *
 * Retrieved 2026-10-03. When a source changes, add a new entry and a new policy version; never
 * edit an entry a released policy version cites.
 */

export type MessagingPolicySourceStatus = "active" | "future" | "superseded" | "uncertain";

export type MessagingPolicySource = {
  readonly id: string;
  readonly authority: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly retrievedAt: Date;
  readonly publishedAt: Date | null;
  readonly effectiveFrom: Date | null;
  readonly effectiveUntil: Date | null;
  readonly status: MessagingPolicySourceStatus;
  /** The requirement ids (below) this source establishes. */
  readonly requirementIds: readonly string[];
  /** What the source says, in one sentence, as Acalys reads it. Not legal advice. */
  readonly summary: string;
};

const RETRIEVED = new Date("2026-10-03T00:00:00Z");

/** Requirement ids, referenced by policy reasons and tests. */
export const US_REQUIREMENT = {
  a2p10dlcRegistration: "us.a2p_10dlc.registration",
  a2pCampaignPolicyUrls: "us.a2p_10dlc.campaign_privacy_terms_urls",
  a2pOneServicePerSender: "us.a2p_10dlc.one_messaging_service_per_sender",
  tollFreeVerification: "us.toll_free.verification",
  tollFreePolicyUrls: "us.toll_free.privacy_terms_urls",
  revocationReasonableMeans: "us.tcpa.revocation_reasonable_means",
  revocationKeywords: "us.tcpa.revocation_keywords",
  revocationTiming: "us.tcpa.revocation_ten_business_days",
  revocationConfirmationText: "us.tcpa.one_time_confirmation_text",
  revokeAllUnrelated: "us.tcpa.revoke_all_unrelated",
  marketingWrittenConsent: "us.tcpa.marketing_prior_express_written_consent",
} as const;

export const US_MESSAGING_POLICY_SOURCES: readonly MessagingPolicySource[] = [
  {
    id: "twilio.a2p_10dlc.overview",
    authority: "Twilio",
    title: "What is A2P 10DLC?",
    sourceUrl: "https://www.twilio.com/docs/messaging/compliance/a2p-10dlc",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2026-07-07T16:51:30Z"),
    effectiveFrom: null,
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.a2p10dlcRegistration],
    summary: "Anyone sending SMS/MMS over a 10DLC number from an application to the US must register for A2P 10DLC (a Brand and a Campaign).",
  },
  {
    id: "twilio.a2p_10dlc.isv_api_guide",
    authority: "Twilio",
    title: "A2P 10DLC - Standard and Low-Volume Standard Brand Onboarding Guide for ISVs",
    sourceUrl: "https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/onboarding-isv-api",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2026-09-15T10:43:11Z"),
    effectiveFrom: null,
    effectiveUntil: null,
    status: "active",
    // The URL requirement is dated by its changelog entry below, not by this undated guide.
    requirementIds: [US_REQUIREMENT.a2p10dlcRegistration],
    summary: "Customer Profile, TrustProduct, BrandRegistration, Messaging Service, UsAppToPerson campaign (only after the Brand is APPROVED), then the 10DLC number added to the Messaging Service; the ISV's Primary Business Profile must be assignable from the customer's account.",
  },
  {
    id: "twilio.changelog.a2p_campaign_privacy_terms",
    authority: "Twilio",
    title: "A2P 10DLC campaign registration will require privacy policy and terms & conditions URLs starting June 30, 2026",
    sourceUrl: "https://www.twilio.com/en-us/changelog/a2p-10dlc-campaign-registration-will-require-privacy-policy-and-",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2026-04-06T00:00:00Z"),
    effectiveFrom: new Date("2026-06-30T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.a2pCampaignPolicyUrls],
    summary: "New A2P 10DLC campaign submissions after June 30, 2026 must include PrivacyPolicyUrl and TermsAndConditionsUrl; existing campaigns are not affected.",
  },
  {
    id: "twilio.errors.21712",
    authority: "Twilio",
    title: "21712: Phone number already associated with another Messaging Service",
    sourceUrl: "https://www.twilio.com/docs/api/errors/21712",
    retrievedAt: RETRIEVED,
    publishedAt: null,
    effectiveFrom: null,
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.a2pOneServicePerSender],
    summary: "A sender can belong to only one Messaging Service at a time; each A2P campaign is registered on one Messaging Service.",
  },
  {
    id: "twilio.toll_free.api_onboarding",
    authority: "Twilio",
    title: "Get started with toll-free verification using the API",
    sourceUrl: "https://www.twilio.com/docs/messaging/compliance/toll-free/api-onboarding",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2026-09-18T17:57:13Z"),
    effectiveFrom: null,
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.tollFreeVerification],
    summary: "NANP toll-free numbers must be verified (TFV) before sending SMS; a TFV request names the business's Twilio-approved Primary Customer Profile; status PENDING_REVIEW, IN_REVIEW, TWILIO_APPROVED or TWILIO_REJECTED.",
  },
  {
    id: "twilio.changelog.tfv_privacy_terms",
    authority: "Twilio",
    title: "Toll-Free Verification requires Privacy Policy and Terms and Conditions URLs",
    sourceUrl: "https://www.twilio.com/docs/messaging/api/tollfree-verification-resource",
    retrievedAt: RETRIEVED,
    publishedAt: null,
    effectiveFrom: new Date("2026-09-15T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.tollFreePolicyUrls],
    summary: "New Toll-Free Verification submissions on or after September 15, 2026 must include separate privacy_policy_url and terms_and_conditions_url; existing verified numbers are unaffected.",
  },
  {
    id: "fcc.24-24.revocation",
    authority: "FCC",
    title: "47 CFR 64.1200(a)(10) and (a)(12), Report and Order FCC 24-24 (Strengthening the Ability of Consumers To Stop Robocalls)",
    sourceUrl: "https://www.federalregister.gov/documents/2024/03/05/2024-04587/strengthening-the-ability-of-consumers-to-stop-robocalls",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2024-03-05T00:00:00Z"),
    effectiveFrom: new Date("2025-04-11T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    requirementIds: [
      US_REQUIREMENT.revocationReasonableMeans, US_REQUIREMENT.revocationKeywords,
      US_REQUIREMENT.revocationTiming, US_REQUIREMENT.revocationConfirmationText,
    ],
    summary: "Consent may be revoked by any reasonable means; a reply of stop, quit, end, revoke, opt out, cancel or unsubscribe is a revocation per se, as is other wording a reasonable person would read as one; revocations must be honored within ten business days; one confirmation text without marketing content is permitted.",
  },
  {
    id: "fcc.revoke_all.delay_2026_01_06",
    authority: "FCC",
    title: "Order further delaying the effective date of the 'revoke-all' portion of 47 CFR 64.1200(a)(10)",
    sourceUrl: "https://www.consumerfinancialserviceslawmonitor.com/2026/01/fcc-further-extends-effective-date-for-tcpa-revoke-all-rule/",
    retrievedAt: RETRIEVED,
    publishedAt: new Date("2026-01-06T00:00:00Z"),
    effectiveFrom: new Date("2027-01-31T00:00:00Z"),
    effectiveUntil: null,
    // Adopted on 2026-09-30 and not yet in the Federal Register: a new order narrows revoke-all
    // and takes effect 30 days after publication, superseding this date. Not active either way.
    status: "uncertain",
    requirementIds: [US_REQUIREMENT.revokeAllUnrelated],
    summary: "The requirement that one revocation stops all unrelated calls and texts from the sender is not in effect; it was delayed to January 31, 2027, and an order adopted September 30, 2026 (not yet published) narrows it.",
  },
  {
    id: "fcc.revocation.order_2026_09_30",
    authority: "FCC",
    title: "Report and Order and FNPRM revising TCPA consent revocation rules (adopted at the September 30, 2026 Open Meeting)",
    sourceUrl: "https://mslawgroup.com/fcc-finalizes-new-tcpa-revocation-rules",
    retrievedAt: RETRIEVED,
    publishedAt: null,
    effectiveFrom: null,
    effectiveUntil: null,
    status: "future",
    requirementIds: [US_REQUIREMENT.revokeAllUnrelated, US_REQUIREMENT.revocationReasonableMeans],
    summary: "Adopted, not yet published in the Federal Register; effective 30 days after publication. Narrows revoke-all to the category revoked (marketing revocations still cover all marketing) and lets senders designate an exclusive opt-out method. Not activated.",
  },
  {
    id: "fcc.64.1200.a.2",
    authority: "FCC",
    title: "47 CFR 64.1200(a)(2): prior express written consent for telemarketing robocalls and robotexts",
    sourceUrl: "https://www.law.cornell.edu/cfr/text/47/64.1200",
    retrievedAt: RETRIEVED,
    publishedAt: null,
    effectiveFrom: null,
    effectiveUntil: null,
    status: "active",
    requirementIds: [US_REQUIREMENT.marketingWrittenConsent],
    summary: "Advertising or telemarketing texts sent with an autodialer require the recipient's prior express written consent.",
  },
];

/** The sources for a requirement that are in effect at `now` (status active and inside their dates). */
export function activeSources(requirementId: string, now: Date): MessagingPolicySource[] {
  return US_MESSAGING_POLICY_SOURCES.filter((source) => source.requirementIds.includes(requirementId)
    && source.status === "active"
    && (source.effectiveFrom === null || source.effectiveFrom.getTime() <= now.getTime())
    && (source.effectiveUntil === null || source.effectiveUntil.getTime() > now.getTime()));
}

/** Whether a requirement is in effect at `now`, by its sources. */
export function requirementInEffect(requirementId: string, now: Date): boolean {
  return activeSources(requirementId, now).length > 0;
}
