import { isPublicHttpsUrl } from "../../../../common/security/outbound-http.js";
import type { ComplianceProviderCapabilities, ComplianceProviderRequirements } from "../compliance-provider.js";
import { requirementInEffect, US_REQUIREMENT } from "../policies/us-policy-sources.js";

/**
 * What a US registration must contain before Acalys submits it (SMS phase 3A; per-provider in 3B).
 * Checked locally, so an obviously incomplete submission -- which costs the business a fee and a
 * review cycle -- is never sent to the provider to find out.
 *
 * Two layers, both enforced: Acalys' own rules, the same for every provider (lengths, sample counts,
 * public https URLs, the dated policy-URL requirements below), and what the provider itself asks
 * for, as its compliance integration declares it (`ComplianceProviderRequirements`) -- its
 * enumerations, whether it takes a business profile or the business's own contact and address.
 *
 * Requirements that took effect on a date apply by the SUBMISSION date (the database's time when the
 * business presses submit), never retroactively to what was already submitted: privacy policy and
 * terms URLs are required for A2P campaigns submitted from 2026-06-30 and for toll-free
 * verifications submitted from 2026-09-15 (us-policy-sources.ts), whichever provider carries them.
 *
 * URLs are checked for shape and public reachability rules only (https, a public hostname, no
 * credentials, no localhost, private, link-local or metadata address); Acalys does not fetch them.
 */

export type ValidationProblem = { readonly field: string; readonly code: string };

const between = (value: string | null | undefined, min: number, max: number) =>
  typeof value === "string" && value.trim().length >= min && value.length <= max;

function url(problems: ValidationProblem[], field: string, value: string | null | undefined, required: boolean): void {
  if (value === null || value === undefined || value === "") {
    if (required) problems.push({ field, code: "required" });
    return;
  }
  if (value.length > 2048 || !isPublicHttpsUrl(value)) problems.push({ field, code: "public_https_url_required" });
}

const KEYWORD = /^[A-Za-z0-9]{1,30}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** NANP: what a US or Canadian brand's phones must be. */
const NANP = /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/;

export type CampaignDraftFacts = {
  readonly useCase: string;
  readonly description: string | null;
  readonly messageFlow: string | null;
  readonly messageSamples: readonly string[];
  readonly hasEmbeddedLinks: boolean | null;
  readonly hasEmbeddedPhone: boolean | null;
  readonly optInMessage: string | null;
  readonly optOutMessage: string | null;
  readonly helpMessage: string | null;
  readonly optInKeywords: readonly string[];
  readonly optOutKeywords: readonly string[];
  readonly helpKeywords: readonly string[];
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
};

/**
 * A campaign: description 40-4096 characters, a message flow (how people opt in) 40-2048, sample
 * messages of 20-1024 characters (two to five, or the provider's own range inside that), opt-in /
 * opt-out / help messages 20-320 when given, alphanumeric keywords, and both URLs for a submission
 * on or after 2026-06-30.
 */
export function validateCampaign(
  facts: CampaignDraftFacts,
  submissionTime: Date,
  requirements?: Pick<ComplianceProviderRequirements, "campaign">,
): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  const samples = requirements?.campaign.sampleCount ?? { min: 2, max: 5 };
  const min = Math.max(2, samples.min);
  const max = Math.min(5, samples.max);
  if (!/^[A-Z0-9_]{2,64}$/.test(facts.useCase)) problems.push({ field: "useCase", code: "invalid" });
  if (!between(facts.description, 40, 4096)) problems.push({ field: "description", code: "length_40_4096" });
  if (!between(facts.messageFlow, 40, 2048)) problems.push({ field: "messageFlow", code: "length_40_2048" });
  if (facts.messageSamples.length < min || facts.messageSamples.length > max) problems.push({ field: "messageSamples", code: "two_to_five_required" });
  facts.messageSamples.forEach((sample, index) => {
    if (!between(sample, 20, 1024)) problems.push({ field: `messageSamples.${index}`, code: "length_20_1024" });
  });
  if (facts.hasEmbeddedLinks === null) problems.push({ field: "hasEmbeddedLinks", code: "required" });
  if (facts.hasEmbeddedPhone === null) problems.push({ field: "hasEmbeddedPhone", code: "required" });
  for (const [field, value] of [["optInMessage", facts.optInMessage], ["optOutMessage", facts.optOutMessage], ["helpMessage", facts.helpMessage]] as const) {
    if (value !== null && !between(value, 20, 320)) problems.push({ field, code: "length_20_320" });
  }
  for (const [field, keywords] of [["optInKeywords", facts.optInKeywords], ["optOutKeywords", facts.optOutKeywords], ["helpKeywords", facts.helpKeywords]] as const) {
    if (keywords.some((keyword) => !KEYWORD.test(keyword))) problems.push({ field, code: "alphanumeric_keywords" });
  }
  const urlsRequired = requirementInEffect(US_REQUIREMENT.a2pCampaignPolicyUrls, submissionTime);
  url(problems, "privacyPolicyUrl", facts.privacyPolicyUrl, urlsRequired);
  url(problems, "termsAndConditionsUrl", facts.termsAndConditionsUrl, urlsRequired);
  return problems;
}

/** The business's own contact and address on a toll-free verification, as drafted (any part may be missing). */
export type TollFreeContactDraft = {
  readonly contactFirstName?: string | null;
  readonly contactLastName?: string | null;
  readonly contactEmail?: string | null;
  readonly contactPhone?: string | null;
  readonly addressLine1?: string | null;
  readonly addressLine2?: string | null;
  readonly city?: string | null;
  readonly state?: string | null;
  readonly postalCode?: string | null;
};

export type TollFreeDraftFacts = {
  readonly customerProfileSid: string | null;
  readonly businessName: string | null;
  readonly businessWebsite: string | null;
  readonly notificationEmail: string | null;
  readonly businessType: string | null;
  readonly businessRegistrationNumber: string | null;
  readonly businessRegistrationAuthority: string | null;
  readonly businessRegistrationCountry: string | null;
  readonly useCaseCategories: readonly string[];
  readonly useCaseSummary: string | null;
  readonly productionMessageSample: string | null;
  readonly optInType: string | null;
  readonly optInWorkflow?: string | null;
  readonly optInImageUrls: readonly string[];
  readonly messageVolume: string | null;
  readonly additionalInformation?: string | null;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
  readonly contact?: TollFreeContactDraft | null;
};

/** The business-profile shape, the default for callers that predate per-provider requirements. */
const DEFAULT_TOLL_FREE: ComplianceProviderRequirements["tollFree"] = {
  useCaseCategories: { values: [], min: 1, max: 14 },
  optIn: { kind: "type", values: [] },
  messageVolume: null,
  businessRegistrationAuthority: null,
  businessRegistrationRequired: "except_sole_proprietor",
  notificationEmailRequired: true,
  additionalInformationRequired: false,
  fieldMaxLength: { useCaseSummary: 2048, productionMessageSample: 1024, additionalInformation: 2048 },
};

/**
 * A toll-free verification: the business's name, website, type, use case, a production message
 * sample, how people opt in and an image of it, monthly volume, a registration number and its
 * authority (except where the provider exempts a sole proprietor), both URLs for a submission on or
 * after 2026-09-15 -- and the business's identity as the provider takes it: an approved business
 * profile, or its contact and address. Enumerations are the provider's.
 */
export function validateTollFree(
  facts: TollFreeDraftFacts,
  submissionTime: Date,
  provider?: { requirements: Pick<ComplianceProviderRequirements, "tollFree">; capabilities: Pick<ComplianceProviderCapabilities, "tollFreeBusinessIdentity"> },
): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  const rules = provider?.requirements.tollFree ?? DEFAULT_TOLL_FREE;
  const identity = provider?.capabilities.tollFreeBusinessIdentity ?? "business_profile";
  if (identity === "business_profile" && !facts.customerProfileSid) problems.push({ field: "businessProfileId", code: "required" });
  if (identity === "contact_and_address") contactProblems(problems, facts.contact ?? null);
  if (!between(facts.businessName, 1, 200)) problems.push({ field: "businessName", code: "required" });
  url(problems, "businessWebsite", facts.businessWebsite, true);
  if (rules.notificationEmailRequired && (!facts.notificationEmail || !EMAIL.test(facts.notificationEmail))) {
    problems.push({ field: "notificationEmail", code: "email_required" });
  }
  if (!facts.businessType) problems.push({ field: "businessType", code: "required" });
  if (rules.businessRegistrationRequired === "always" || facts.businessType !== "SOLE_PROPRIETOR") {
    if (!between(facts.businessRegistrationNumber, 1, 64)) problems.push({ field: "businessRegistrationNumber", code: "required" });
    if (!facts.businessRegistrationAuthority) problems.push({ field: "businessRegistrationAuthority", code: "required" });
    if (!facts.businessRegistrationCountry) problems.push({ field: "businessRegistrationCountry", code: "required" });
  }
  if (facts.businessRegistrationAuthority && rules.businessRegistrationAuthority && !rules.businessRegistrationAuthority.includes(facts.businessRegistrationAuthority)) {
    problems.push({ field: "businessRegistrationAuthority", code: "not_offered_by_provider" });
  }
  const categories = rules.useCaseCategories;
  if (facts.useCaseCategories.length === 0) problems.push({ field: "useCaseCategories", code: "required" });
  else if (facts.useCaseCategories.length < categories.min || facts.useCaseCategories.length > categories.max) {
    problems.push({ field: "useCaseCategories", code: `count_${categories.min}_${categories.max}` });
  }
  if (categories.values.length > 0 && facts.useCaseCategories.some((category) => !categories.values.includes(category))) {
    problems.push({ field: "useCaseCategories", code: "not_offered_by_provider" });
  }
  if (!between(facts.useCaseSummary, 1, rules.fieldMaxLength.useCaseSummary)) problems.push({ field: "useCaseSummary", code: "required" });
  if (!between(facts.productionMessageSample, 1, rules.fieldMaxLength.productionMessageSample)) {
    problems.push({ field: "productionMessageSample", code: "required" });
  }
  if (rules.optIn.kind === "type") {
    if (!facts.optInType) problems.push({ field: "optInType", code: "required" });
    else if (rules.optIn.values.length > 0 && !rules.optIn.values.includes(facts.optInType)) problems.push({ field: "optInType", code: "not_offered_by_provider" });
  } else if (!between(facts.optInWorkflow, 1, rules.optIn.maxLength)) {
    problems.push({ field: "optInWorkflow", code: "required" });
  }
  if (facts.optInImageUrls.length === 0) problems.push({ field: "optInImageUrls", code: "required" });
  facts.optInImageUrls.forEach((value, index) => url(problems, `optInImageUrls.${index}`, value, true));
  if (!facts.messageVolume) problems.push({ field: "messageVolume", code: "required" });
  else if (rules.messageVolume && !rules.messageVolume.includes(facts.messageVolume)) problems.push({ field: "messageVolume", code: "not_offered_by_provider" });
  if (rules.additionalInformationRequired && !between(facts.additionalInformation, 1, rules.fieldMaxLength.additionalInformation)) {
    problems.push({ field: "additionalInformation", code: "required" });
  } else if (facts.additionalInformation && facts.additionalInformation.length > rules.fieldMaxLength.additionalInformation) {
    problems.push({ field: "additionalInformation", code: "too_long" });
  }
  const urlsRequired = requirementInEffect(US_REQUIREMENT.tollFreePolicyUrls, submissionTime);
  url(problems, "privacyPolicyUrl", facts.privacyPolicyUrl, urlsRequired);
  url(problems, "termsAndConditionsUrl", facts.termsAndConditionsUrl, urlsRequired);
  return problems;
}

function contactProblems(problems: ValidationProblem[], contact: TollFreeContactDraft | null): void {
  const value = contact ?? {};
  if (!between(value.contactFirstName, 1, 100)) problems.push({ field: "contact.contactFirstName", code: "required" });
  if (!between(value.contactLastName, 1, 100)) problems.push({ field: "contact.contactLastName", code: "required" });
  if (!value.contactEmail || !EMAIL.test(value.contactEmail)) problems.push({ field: "contact.contactEmail", code: "email_required" });
  if (!value.contactPhone || !E164.test(value.contactPhone)) problems.push({ field: "contact.contactPhone", code: "e164_required" });
  if (!between(value.addressLine1, 1, 200)) problems.push({ field: "contact.addressLine1", code: "required" });
  if (!between(value.city, 1, 100)) problems.push({ field: "contact.city", code: "required" });
  if (!between(value.state, 2, 100)) problems.push({ field: "contact.state", code: "required" });
  if (!between(value.postalCode, 3, 20)) problems.push({ field: "contact.postalCode", code: "required" });
}

/** A brand drafted for a provider that takes brands by API. */
export type BrandDraftFacts = {
  readonly entityType: string | null;
  readonly displayName: string | null;
  readonly companyName: string | null;
  readonly vertical: string | null;
  readonly website: string | null;
  readonly country: string | null;
  readonly stockSymbol: string | null;
  readonly stockExchange: string | null;
  readonly altBusinessIdType: string | null;
  readonly ein: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly phone: string | null;
  readonly mobilePhone: string | null;
  readonly email: string | null;
  readonly businessContactEmail: string | null;
  readonly street: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postalCode: string | null;
  readonly altBusinessId: string | null;
};

/**
 * A brand, against The Campaign Registry's rules as the provider documents them: an entity type
 * the provider offers; a display name; a US or Canadian address with a two-letter state and a
 * postal code of that country's shape; a contact e-mail and phone; for a business, its legal name,
 * tax id (a US EIN is nine digits), website and vertical; for a public company, its stock symbol,
 * exchange and a business contact e-mail; for a sole proprietor, the owner's name and the mobile
 * phone the one-time PIN goes to.
 */
export function validateBrand(facts: BrandDraftFacts, requirements: NonNullable<ComplianceProviderRequirements["brand"]>): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  const sole = facts.entityType === "SOLE_PROPRIETOR";
  if (!facts.entityType || !requirements.entityTypes.includes(facts.entityType)) problems.push({ field: "entityType", code: "required" });
  if (!between(facts.displayName, 1, 100)) problems.push({ field: "displayName", code: "required" });
  if (facts.country !== "US" && facts.country !== "CA") problems.push({ field: "country", code: "us_or_ca_required" });
  if (!facts.email || !EMAIL.test(facts.email) || facts.email.length > 100) problems.push({ field: "email", code: "email_required" });
  if (!facts.phone || !NANP.test(facts.phone)) problems.push({ field: "phone", code: "nanp_phone_required" });
  if (!between(facts.street, 1, 100)) problems.push({ field: "street", code: "required" });
  if (!between(facts.city, 1, 100)) problems.push({ field: "city", code: "required" });
  if (!facts.state || !/^[A-Z]{2}$/.test(facts.state)) problems.push({ field: "state", code: "two_letter_code_required" });
  const postal = facts.country === "CA" ? /^[A-Z][0-9][A-Z] ?[0-9][A-Z][0-9]$/ : /^[0-9]{5}$/;
  if (!facts.postalCode || !postal.test(facts.postalCode)) problems.push({ field: "postalCode", code: "postal_code_required" });
  if (!facts.vertical || !/^[A-Z_]{2,50}$/.test(facts.vertical)) problems.push({ field: "vertical", code: "required" });
  if (sole) {
    if (!between(facts.firstName, 1, 100)) problems.push({ field: "firstName", code: "required" });
    if (!between(facts.lastName, 1, 100)) problems.push({ field: "lastName", code: "required" });
    // The one-time PIN is texted here: it must be a mobile the owner holds.
    if (!facts.mobilePhone || !NANP.test(facts.mobilePhone)) problems.push({ field: "mobilePhone", code: "nanp_mobile_required" });
  } else {
    if (!between(facts.companyName, 1, 100)) problems.push({ field: "companyName", code: "required" });
    const ein = facts.country === "US" ? /^[0-9]{2}-?[0-9]{7}$/ : /^[0-9A-Z -]{1,20}$/;
    if (!facts.ein || !ein.test(facts.ein)) problems.push({ field: "ein", code: "tax_id_required" });
    url(problems, "website", facts.website, true);
    if (facts.website && facts.website.length > 100) problems.push({ field: "website", code: "too_long" });
  }
  if (facts.entityType === "PUBLIC_PROFIT") {
    if (!facts.stockSymbol || !/^[A-Z0-9.]{1,10}$/.test(facts.stockSymbol)) problems.push({ field: "stockSymbol", code: "required" });
    if (!facts.stockExchange || !requirements.stockExchanges.includes(facts.stockExchange)) problems.push({ field: "stockExchange", code: "required" });
    if (!facts.businessContactEmail || !EMAIL.test(facts.businessContactEmail)) problems.push({ field: "businessContactEmail", code: "email_required" });
  }
  if (facts.altBusinessIdType && !requirements.altBusinessIdTypes.includes(facts.altBusinessIdType)) problems.push({ field: "altBusinessIdType", code: "invalid" });
  if (facts.altBusinessIdType && facts.altBusinessIdType !== "NONE" && !between(facts.altBusinessId, 1, 50)) problems.push({ field: "altBusinessId", code: "required" });
  return problems;
}
