import { isPublicHttpsUrl } from "../../../../common/security/outbound-http.js";
import { requirementInEffect, US_REQUIREMENT } from "../policies/us-policy-sources.js";

/**
 * What a US registration must contain before Acalys submits it (SMS phase 3A). Checked locally, so
 * an obviously incomplete submission -- which costs the business a fee and a review cycle -- is
 * never sent to the provider to find out.
 *
 * Requirements that took effect on a date apply by the SUBMISSION date (the database's time when the
 * business presses submit), never retroactively to what was already submitted: privacy policy and
 * terms URLs are required for A2P campaigns submitted from 2026-06-30 and for toll-free
 * verifications submitted from 2026-09-15 (us-policy-sources.ts).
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
 * A campaign, against the provider's documented field rules: description 40-4096 characters, a
 * message flow (how people opt in) 40-2048, two to five sample messages of 20-1024 characters,
 * opt-in/opt-out/help messages 20-320 when given, alphanumeric keywords, and both URLs for a
 * submission on or after 2026-06-30.
 */
export function validateCampaign(facts: CampaignDraftFacts, submissionTime: Date): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  if (!/^[A-Z0-9_]{2,64}$/.test(facts.useCase)) problems.push({ field: "useCase", code: "invalid" });
  if (!between(facts.description, 40, 4096)) problems.push({ field: "description", code: "length_40_4096" });
  if (!between(facts.messageFlow, 40, 2048)) problems.push({ field: "messageFlow", code: "length_40_2048" });
  if (facts.messageSamples.length < 2 || facts.messageSamples.length > 5) problems.push({ field: "messageSamples", code: "two_to_five_required" });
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
  readonly optInImageUrls: readonly string[];
  readonly messageVolume: string | null;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
};

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;

/**
 * A toll-free verification, against the provider's documented required fields: the business
 * profile, business name, website, notification e-mail, use-case categories, summary, a production
 * message sample, opt-in type and image URLs, monthly volume, business type, a registration number
 * and its authority (except for a sole proprietor), and both URLs for a submission on or after
 * 2026-09-15.
 */
export function validateTollFree(facts: TollFreeDraftFacts, submissionTime: Date): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  if (!facts.customerProfileSid) problems.push({ field: "businessProfileId", code: "required" });
  if (!between(facts.businessName, 1, 200)) problems.push({ field: "businessName", code: "required" });
  url(problems, "businessWebsite", facts.businessWebsite, true);
  if (!facts.notificationEmail || !EMAIL.test(facts.notificationEmail)) problems.push({ field: "notificationEmail", code: "email_required" });
  if (!facts.businessType) problems.push({ field: "businessType", code: "required" });
  if (facts.businessType !== "SOLE_PROPRIETOR") {
    if (!between(facts.businessRegistrationNumber, 1, 64)) problems.push({ field: "businessRegistrationNumber", code: "required" });
    if (!facts.businessRegistrationAuthority) problems.push({ field: "businessRegistrationAuthority", code: "required" });
    if (!facts.businessRegistrationCountry) problems.push({ field: "businessRegistrationCountry", code: "required" });
  }
  if (facts.useCaseCategories.length === 0) problems.push({ field: "useCaseCategories", code: "required" });
  if (!between(facts.useCaseSummary, 1, 2048)) problems.push({ field: "useCaseSummary", code: "required" });
  if (!between(facts.productionMessageSample, 1, 1024)) problems.push({ field: "productionMessageSample", code: "required" });
  if (!facts.optInType) problems.push({ field: "optInType", code: "required" });
  if (facts.optInImageUrls.length === 0) problems.push({ field: "optInImageUrls", code: "required" });
  facts.optInImageUrls.forEach((value, index) => url(problems, `optInImageUrls.${index}`, value, true));
  if (!facts.messageVolume) problems.push({ field: "messageVolume", code: "required" });
  const urlsRequired = requirementInEffect(US_REQUIREMENT.tollFreePolicyUrls, submissionTime);
  url(problems, "privacyPolicyUrl", facts.privacyPolicyUrl, urlsRequired);
  url(problems, "termsAndConditionsUrl", facts.termsAndConditionsUrl, urlsRequired);
  return problems;
}
