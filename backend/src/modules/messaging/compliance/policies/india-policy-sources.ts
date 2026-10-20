/**
 * The authoritative sources behind the India messaging policy (SMS phase 4A).
 *
 * Every rule `india-messaging-policy.ts` enforces names a requirement here, and every requirement
 * is established by a dated source. Publication is not commencement: a rule is in effect only from
 * its own `effectiveFrom`, and a source whose commencement date is not yet verified (the Third
 * Amendment 2026: "thirty days from the date of their publication in the Official Gazette", the
 * Gazette date unconfirmed) is `future` with no date -- never active, whatever today is.
 *
 * Retrieved 2026-10-05 from trai.gov.in. When a source changes, add an entry and a new policy
 * version; never edit an entry a released policy version cites. Not legal advice: what each source
 * says, as Acalys reads it, and what Acalys therefore checks.
 */

export type IndiaSourceStatus = "active" | "future" | "superseded" | "transitional" | "uncertain";

/** Whom a rule binds and therefore who can check it: the Sender (Acalys can), or the Access Provider (Acalys cannot). */
export type IndiaRuleApplicability = "sms" | "voice" | "both";

export type IndiaMessagingRequirementSource = {
  readonly id: string;
  readonly authority: "TRAI" | "DoT" | "ACCESS_PROVIDER";
  readonly title: string;
  readonly sourceUrl: string;
  readonly publicationDate: Date | null;
  /** Gazette publication, when verified. Commencement is counted from it. */
  readonly gazetteDate: Date | null;
  readonly effectiveFrom: Date | null;
  readonly effectiveUntil: Date | null;
  readonly status: IndiaSourceStatus;
  readonly applicability: IndiaRuleApplicability;
  readonly requirementIds: readonly string[];
  readonly verifiedAt: Date;
  readonly summary: string;
};

const VERIFIED = new Date("2026-10-05T00:00:00Z");

/** Requirement ids, referenced by policy reasons and tests. */
export const INDIA_REQUIREMENT = {
  registeredSender: "in.tcccpr.registered_sender",
  registeredHeader: "in.tcccpr.registered_header",
  registeredTemplate: "in.tcccpr.registered_content_template",
  templateOneHeader: "in.tcccpr.template_one_header",
  categories: "in.tcccpr.categories_2025",
  mixedPromotional: "in.tcccpr.mixed_content_promotional",
  promotionalOptOut: "in.tcccpr.promotional_opt_out_mechanism",
  serviceExplicitConsent: "in.tcccpr.service_explicit_consent_7_days",
  consentReacquisitionWait: "in.tcccpr.consent_reacquisition_90_days",
  consentSeekingShortCode: "in.tcccpr.consent_seeking_127xxx",
  preferenceScrubbing: "in.tcccpr.preference_scrubbing_by_access_provider",
  telemarketerChainLimit: "in.tcccpr.two_telemarketers",
  variableLimit: "in.tcccpr.variables_more_than_three_exception",
  fixedContentMinimum: "in.tcccpr.thirty_percent_fixed_content",
  variableLength: "in.tcccpr.variable_thirty_characters",
  contiguousVariables: "in.tcccpr.contiguous_same_type_variables_exception",
  unusedDeactivation: "in.tcccpr.unused_ninety_days_deactivation",
  resourceWhitelist: "in.tcccpr.whitelisted_urls_apks_ott_cbn",
  variablePreTagging: "in.trai.variable_pre_tagging",
  variableTagValidation: "in.trai.variable_tag_validation_reject",
  // Third Amendment 2026: adopted, commencement not yet verified.
  legacyConsentRegistration: "in.tcccpr.legacy_consent_registration_2026",
  inquiryRelationship: "in.tcccpr.inquiry_relationship_7_days_2026",
  serviceOtpClassification: "in.tcccpr.service_otp_authentication_2026",
  serviceExplicitRenewal: "in.tcccpr.service_explicit_consent_renewal_2026",
  headerTemplateMisuseSuspension: "in.tcccpr.misuse_suspension_six_hours_2026",
  wrongCategorySuspension: "in.tcccpr.wrong_category_suspension_2026",
  // Third Amendment 2026, Schedule II item 1 Note-3: BLOCK PROMO blocks promotional content only,
  // never transactional, service or government communications.
  promotionalOnlyPreferenceBlock: "in.tcccpr.block_promo_spares_service_2026",
  // Voice only: recorded so it is never mistaken for an SMS rule.
  commercialVoiceNumberingSeries: "in.trai.voice_140_1600_series",
  a2pCallDeclaration: "in.tcccpr.a2p_call_declaration_2026",
} as const;

/** Verified for SMS phase 4B: the Third Amendment's commencement, from its Gazette publication. */
const VERIFIED_4B = new Date("2026-10-21T00:00:00Z");
/** Gazette of India, Extraordinary, Part III Section 4, 28 September 2026 (CG-DL-E-28092026-276548). */
const THIRD_AMENDMENT_GAZETTE = new Date("2026-09-28T00:00:00Z");
const THIRD_AMENDMENT_GAZETTE_ID = "CG-DL-E-28092026-276548";
const THIRD_AMENDMENT_URL = "https://www.trai.gov.in/sites/default/files/2026-09/Regulation_18092026.pdf";
const THIRD_AMENDMENT_TITLE = "TCCCPR (Third Amendment) Regulations, 2026 (05 of 2026)";

export const INDIA_MESSAGING_POLICY_SOURCES: readonly IndiaMessagingRequirementSource[] = [
  {
    id: "trai.tcccpr.2018",
    authority: "TRAI",
    title: "Telecom Commercial Communications Customer Preference Regulations, 2018 (6 of 2018)",
    sourceUrl: "https://trai.gov.in/node/3199",
    publicationDate: new Date("2018-07-19T00:00:00Z"),
    gazetteDate: new Date("2018-07-19T00:00:00Z"),
    effectiveFrom: new Date("2018-07-19T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "both",
    verifiedAt: VERIFIED,
    requirementIds: [INDIA_REQUIREMENT.registeredSender, INDIA_REQUIREMENT.registeredHeader, INDIA_REQUIREMENT.registeredTemplate],
    summary: "Commercial communication only by registered Senders (Principal Entities), through registered Headers and registered Content Templates on the Access Providers' DLT platforms, with Consent and Preference registers.",
  },
  {
    id: "trai.tcccpr.second_amendment_2025",
    authority: "TRAI",
    title: "TCCCPR (Second Amendment) Regulations, 2025 (1 of 2025), notification of 12 February 2025",
    sourceUrl: "https://trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf",
    publicationDate: new Date("2025-02-12T00:00:00Z"),
    gazetteDate: null,
    // In force thirty days (sixty for regulations 8, 17, 20(a)(b), 21(b)) after Gazette publication:
    // by mid-April 2025 at the latest on any Gazette date in February 2025. Active either way.
    effectiveFrom: new Date("2025-04-30T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "both",
    verifiedAt: VERIFIED,
    requirementIds: [
      INDIA_REQUIREMENT.categories, INDIA_REQUIREMENT.mixedPromotional, INDIA_REQUIREMENT.promotionalOptOut,
      INDIA_REQUIREMENT.serviceExplicitConsent, INDIA_REQUIREMENT.consentReacquisitionWait, INDIA_REQUIREMENT.consentSeekingShortCode,
      INDIA_REQUIREMENT.preferenceScrubbing, INDIA_REQUIREMENT.telemarketerChainLimit, INDIA_REQUIREMENT.variableLimit,
      INDIA_REQUIREMENT.fixedContentMinimum, INDIA_REQUIREMENT.variableLength, INDIA_REQUIREMENT.contiguousVariables,
      INDIA_REQUIREMENT.unusedDeactivation, INDIA_REQUIREMENT.resourceWhitelist, INDIA_REQUIREMENT.templateOneHeader,
    ],
    summary: "Categories promotional / service (implicit, or explicit consent valid seven days) / transactional (customer-initiated, within thirty minutes) / government; promotional mixed into any other is promotional and carries an opt-out; at most two Telemarketers; consent re-acquisition only ninety days after revocation, sought through short code 127xxx; Header and Content Template unused ninety days deactivated; more than three variables only with recorded justification, pre-tagging and at least thirty percent fixed content; variables of thirty characters, contiguous same-type variables only when justified; one Template per Header; scrubbing against whitelisted URLs, APKs, OTT links and callback numbers.",
  },
  {
    id: "trai.direction.2023_02_16",
    authority: "TRAI",
    title: "Direction RG-25/(6)/2022-QoS of 16 February 2023 on variables in Content Templates",
    sourceUrl: "https://www.trai.gov.in/sites/default/files/2025-11/Directions_18112025_0.PDF",
    publicationDate: new Date("2023-02-16T00:00:00Z"),
    gazetteDate: null,
    effectiveFrom: new Date("2023-02-16T00:00:00Z"),
    effectiveUntil: null,
    // Recited by the 18 November 2025 Direction as not implemented; the 2025 amendment's rule on
    // more than three variables is what is enforced. Kept for the history of the variable limits.
    status: "transitional",
    applicability: "sms",
    verifiedAt: VERIFIED,
    requirementIds: [],
    summary: "Two variables, a third in exigency; variables non-contiguous and not separated only by space, comma or special characters.",
  },
  {
    id: "trai.direction.2025_11_18",
    authority: "TRAI",
    title: "Direction F.No. D-2711/(2)/2024-QoS of 18 November 2025: pre-tagging of variables in SMS Content Templates",
    sourceUrl: "https://www.trai.gov.in/sites/default/files/2025-11/Directions_18112025_0.PDF",
    publicationDate: new Date("2025-11-18T00:00:00Z"),
    gazetteDate: null,
    // New templates after ten days; scrubbing within thirty; remaining templates and the end of
    // logger mode sixty days after scrubbing began: all past by mid-February 2026.
    effectiveFrom: new Date("2026-02-16T00:00:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "sms",
    verifiedAt: VERIFIED,
    requirementIds: [INDIA_REQUIREMENT.variablePreTagging, INDIA_REQUIREMENT.variableTagValidation],
    summary: "Every variable of every SMS Content Template pre-tagged: #numeric# (digits only), #alphanumeric# (letters and numbers, up to 40 characters), #url# and #urlott# (validated against registered CTAs), #cbn# (registered callback numbers), #email#; a message failing validation is rejected.",
  },
  {
    id: "trai.tcccpr.third_amendment_2026",
    authority: "TRAI",
    title: "TCCCPR (Third Amendment) Regulations, 2026 (05 of 2026), notification of 18 September 2026",
    sourceUrl: "https://www.trai.gov.in/sites/default/files/2026-09/Regulation_18092026.pdf",
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    // "Shall come into force after thirty days from the date of their publication in the Official
    // Gazette" (sixty for regulations 4, 6, 8(a), 18; ninety for the Annexure). The Gazette date is
    // not yet verified, so no commencement is assumed: future until a dated version is added.
    gazetteDate: null,
    effectiveFrom: null,
    effectiveUntil: null,
    status: "future",
    applicability: "both",
    verifiedAt: VERIFIED,
    requirementIds: [
      INDIA_REQUIREMENT.legacyConsentRegistration, INDIA_REQUIREMENT.inquiryRelationship, INDIA_REQUIREMENT.serviceOtpClassification,
      INDIA_REQUIREMENT.serviceExplicitRenewal, INDIA_REQUIREMENT.headerTemplateMisuseSuspension, INDIA_REQUIREMENT.wrongCategorySuspension,
    ],
    summary: "Legacy consents count once registered in the Consent Register; relationship by written or digital inquiry (seven days) or application (three months); OTPs for authentication are service messages; explicit service consent valid seven days or until revoked, renewable by the customer; misused Headers and Templates suspended within six hours; templates in a wrong category suspended. Not in effect until its Gazette commencement is verified.",
  },
  {
    id: "trai.pr_119_2026",
    authority: "TRAI",
    title: "Press Release 119/2026 of 18 September 2026 on the Third Amendment",
    sourceUrl: "https://www.trai.gov.in/sites/default/files/2026-09/PR_No119of2026.pdf",
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    gazetteDate: null,
    effectiveFrom: null,
    effectiveUntil: null,
    status: "future",
    applicability: "voice",
    verifiedAt: VERIFIED,
    requirementIds: [INDIA_REQUIREMENT.commercialVoiceNumberingSeries],
    summary: "140xx (promotional) and 1600xx/1601xx (service and transactional) are VOICE numbering series for commercial calls; A2P call declaration. Not SMS rules: never applied to SMS.",
  },
  // The Third Amendment, dated (SMS phase 4B). The undated `future` entry above stays as phase 4A
  // recorded it; these supersede it with the commencement counted from the Gazette publication of
  // 28 September 2026, in three stages (regulation 1(3)), each from 00:00 IST of its day.
  {
    id: "trai.tcccpr.third_amendment_2026.stage_30_days",
    authority: "TRAI",
    title: `${THIRD_AMENDMENT_TITLE}: every provision except regulations 4, 6, 8(a), 18 and the Annexure (${THIRD_AMENDMENT_GAZETTE_ID})`,
    sourceUrl: THIRD_AMENDMENT_URL,
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    gazetteDate: THIRD_AMENDMENT_GAZETTE,
    effectiveFrom: new Date("2026-10-28T18:30:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "sms",
    verifiedAt: VERIFIED_4B,
    requirementIds: [
      INDIA_REQUIREMENT.legacyConsentRegistration, INDIA_REQUIREMENT.inquiryRelationship, INDIA_REQUIREMENT.serviceOtpClassification,
      INDIA_REQUIREMENT.serviceExplicitRenewal, INDIA_REQUIREMENT.promotionalOnlyPreferenceBlock,
    ],
    summary: "Regulation 2: consent is explicit or inferred; explicit consent includes consent obtained outside the Consent Registration Function and registered in the Consent Register; service messages are (i) implicit (including OTPs for authentication) without explicit consent or (ii) under explicit consent valid seven days or until revoked, renewable by the customer; a transactional message carrying service information is a service message. Schedule II: BLOCK PROMO blocks promotional content only, never transactional, service or government communications; FULLY BLOCK preferences migrate to BLOCK PROMO within fifteen days. Acalys changes one rule: a recorded network preference refusal holds back promotional texts only. The rest binds Senders' record-keeping or Access Providers, or is already enforced (seven-day explicit consent).",
  },
  {
    id: "trai.tcccpr.third_amendment_2026.stage_60_days",
    authority: "TRAI",
    title: `${THIRD_AMENDMENT_TITLE}: regulations 4, 6, 8(a) and 18 (${THIRD_AMENDMENT_GAZETTE_ID})`,
    sourceUrl: THIRD_AMENDMENT_URL,
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    gazetteDate: THIRD_AMENDMENT_GAZETTE,
    effectiveFrom: new Date("2026-11-27T18:30:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "sms",
    verifiedAt: VERIFIED_4B,
    requirementIds: [INDIA_REQUIREMENT.headerTemplateMisuseSuspension],
    summary: "Regulation 8(a): a misused Header or Content Template is suspended across Access Providers within six hours, and the Sender must reset credentials, file a complaint and review its records before restoration. Access Provider procedure: Acalys already refuses a suspended Header or Template (activity state); no SMS rule changes. Regulations 4 and 18 (A2P calls) are voice; regulation 6 (VNO interfaces) binds Access Providers.",
  },
  {
    id: "trai.tcccpr.third_amendment_2026.stage_60_days.voice",
    authority: "TRAI",
    title: `${THIRD_AMENDMENT_TITLE}: regulation 4 (A2P call declaration) and regulation 18 (A2P call charge)`,
    sourceUrl: THIRD_AMENDMENT_URL,
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    gazetteDate: THIRD_AMENDMENT_GAZETTE,
    effectiveFrom: new Date("2026-11-27T18:30:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "voice",
    verifiedAt: VERIFIED_4B,
    requirementIds: [INDIA_REQUIREMENT.a2pCallDeclaration],
    summary: "Every Sender declares its use of A2P (automated or artificial-voice) calls and the CLI ranges used to its Originating Access Provider in advance; undeclared A2P calls are UCC. VOICE only: never applied to SMS. Relevant to Acalys outbound voice, owed separately.",
  },
  {
    id: "trai.tcccpr.third_amendment_2026.annexure_90_days",
    authority: "TRAI",
    title: `${THIRD_AMENDMENT_TITLE}: Annexure amendments (${THIRD_AMENDMENT_GAZETTE_ID})`,
    sourceUrl: THIRD_AMENDMENT_URL,
    publicationDate: new Date("2026-09-18T00:00:00Z"),
    gazetteDate: THIRD_AMENDMENT_GAZETTE,
    effectiveFrom: new Date("2026-12-27T18:30:00Z"),
    effectiveUntil: null,
    status: "active",
    applicability: "sms",
    verifiedAt: VERIFIED_4B,
    requirementIds: [INDIA_REQUIREMENT.wrongCategorySuspension],
    summary: "Regulation 9(a): complainants may appeal. Regulation 11: Access Providers corroborate complaints with AI/ML suspected-UCC data; a Content Template registered in a wrong category is blacklisted, and five blacklisted in ninety days suspend the Sender for a month. Access Provider procedure: Acalys already refuses a blacklisted Template (activity state); no SMS rule changes.",
  },
];

function inEffect(source: IndiaMessagingRequirementSource, now: Date): boolean {
  if (source.status !== "active" && source.status !== "transitional") return false;
  if (source.effectiveFrom === null || source.effectiveFrom.getTime() > now.getTime()) return false;
  return source.effectiveUntil === null || source.effectiveUntil.getTime() > now.getTime();
}

/** The sources for a requirement in effect at `now`, applicable to SMS. */
export function activeIndiaSources(requirementId: string, now: Date): IndiaMessagingRequirementSource[] {
  return INDIA_MESSAGING_POLICY_SOURCES.filter((source) => source.requirementIds.includes(requirementId)
    && source.applicability !== "voice" && inEffect(source, now));
}

/** Whether an India requirement is in effect for SMS at `now`, by its sources. */
export function indiaRequirementInEffect(requirementId: string, now: Date): boolean {
  return activeIndiaSources(requirementId, now).length > 0;
}

export const INDIA_SOURCES_VERIFIED_AT = VERIFIED;
