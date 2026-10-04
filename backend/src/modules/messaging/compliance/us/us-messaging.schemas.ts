import { z } from "zod";

/**
 * US registration request bodies (SMS phase 3A). Shapes only: what is REQUIRED for a submission is
 * decided at submission time by `us-registration-validation.ts`, under the rules in force then, so a
 * draft can be saved incomplete. Nothing here accepts a status, a source or a provider id that
 * would make a record look approved: those come from the provider.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const keywords = z.array(z.string().trim().regex(/^[A-Za-z0-9]{1,30}$/, "Keywords are alphanumeric.")).max(20);
const httpsUrl = z.string().trim().max(2048).regex(/^https:\/\//, "Use an https:// URL.");

export const CampaignDraftSchema = z.object({
  brandId: text(100),
  useCase: z.string().trim().regex(/^[A-Z0-9_]{2,64}$/, "Use a use-case code from the brand's list."),
  messagingServiceSid: z.string().trim().regex(/^MG[0-9a-fA-F]{32}$/).nullable().optional(),
  description: text(4096).nullable().optional(),
  messageFlow: text(2048).nullable().optional(),
  messageSamples: z.array(text(1024)).max(5).optional(),
  hasEmbeddedLinks: z.boolean().nullable().optional(),
  hasEmbeddedPhone: z.boolean().nullable().optional(),
  optInMessage: text(320).nullable().optional(),
  optOutMessage: text(320).nullable().optional(),
  helpMessage: text(320).nullable().optional(),
  optInKeywords: keywords.optional(),
  optOutKeywords: keywords.optional(),
  helpKeywords: keywords.optional(),
  subscriberOptIn: z.boolean().nullable().optional(),
  ageGated: z.boolean().optional(),
  directLending: z.boolean().optional(),
  privacyPolicyUrl: httpsUrl.nullable().optional(),
  termsAndConditionsUrl: httpsUrl.nullable().optional(),
}).strict();

export const CampaignDraftPatchSchema = CampaignDraftSchema.omit({ brandId: true }).partial().strict();

/** A submission costs money and starts a review: the caller says so explicitly. */
export const SubmitCampaignSchema = z.object({ acknowledgeFees: z.boolean() }).strict();

export const SenderSchema = z.object({ endpointId: text(100) }).strict();

const TFV_CATEGORIES = [
  "TWO_FACTOR_AUTHENTICATION", "ACCOUNT_NOTIFICATIONS", "CUSTOMER_CARE", "CHARITY_NONPROFIT", "DELIVERY_NOTIFICATIONS",
  "FRAUD_ALERT_MESSAGING", "EVENTS", "HIGHER_EDUCATION", "K12", "MARKETING", "POLLING_AND_VOTING_NON_POLITICAL",
  "POLITICAL_ELECTION_CAMPAIGNS", "PUBLIC_SERVICE_ANNOUNCEMENT", "SECURITY_ALERT",
] as const;

/** The provider's documented enumerations (Tollfree Verification resource, retrieved 2026-10-03). */
export const TOLL_FREE_ENUMS = {
  useCaseCategories: TFV_CATEGORIES,
  optInType: ["VERBAL", "WEB_FORM", "PAPER_FORM", "VIA_TEXT", "MOBILE_QR_CODE", "IMPORT", "IMPORT_PLEASE_REPLACE"] as const,
  businessType: ["PRIVATE_PROFIT", "PUBLIC_PROFIT", "SOLE_PROPRIETOR", "NON_PROFIT", "GOVERNMENT"] as const,
  businessRegistrationAuthority: [
    "EIN", "CBN", "CRN", "PROVINCIAL_NUMBER", "VAT", "ACN", "ABN", "BRN", "SIREN", "SIRET", "NZBN", "USt-IdNr", "CIF", "NIF", "CNPJ", "UID", "NEQ", "OTHER",
  ] as const,
};

export const TollFreeDraftSchema = z.object({
  endpointId: text(100),
  businessProfileId: text(100).nullable().optional(),
  businessName: text(200).nullable().optional(),
  businessWebsite: z.string().trim().max(2048).regex(/^https?:\/\//).nullable().optional(),
  notificationEmail: z.string().trim().max(254).email().nullable().optional(),
  businessType: z.enum(TOLL_FREE_ENUMS.businessType).nullable().optional(),
  businessRegistrationNumber: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9 ./-]+$/).nullable().optional(),
  businessRegistrationAuthority: z.enum(TOLL_FREE_ENUMS.businessRegistrationAuthority).nullable().optional(),
  businessRegistrationCountry: z.string().trim().regex(/^[A-Z]{2}$/).nullable().optional(),
  doingBusinessAs: text(200).nullable().optional(),
  useCaseCategories: z.array(z.enum(TFV_CATEGORIES)).max(14).optional(),
  useCaseSummary: text(2048).nullable().optional(),
  productionMessageSample: text(1024).nullable().optional(),
  optInType: z.enum(TOLL_FREE_ENUMS.optInType).nullable().optional(),
  optInImageUrls: z.array(httpsUrl).max(10).optional(),
  messageVolume: z.string().trim().regex(/^[0-9][0-9,]{0,15}\+?$/).nullable().optional(),
  optInConfirmationMessage: text(1024).nullable().optional(),
  helpMessageSample: text(1024).nullable().optional(),
  optInKeywords: keywords.optional(),
  ageGatedContent: z.boolean().optional(),
  additionalInformation: text(2048).nullable().optional(),
  privacyPolicyUrl: httpsUrl.nullable().optional(),
  termsAndConditionsUrl: httpsUrl.nullable().optional(),
}).strict();

export const TollFreeDraftPatchSchema = TollFreeDraftSchema.omit({ endpointId: true }).partial().strict();

export const SubmitTollFreeSchema = z.object({}).strict();
