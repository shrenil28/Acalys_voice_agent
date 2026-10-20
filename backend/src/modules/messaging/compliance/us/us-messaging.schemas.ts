import { z } from "zod";

/**
 * US registration request bodies (SMS phase 3A; per-provider in 3B). Shapes only: what is REQUIRED
 * for a submission, and which enumeration values a provider offers, is decided at submission time
 * by `us-registration-validation.ts` against that provider's declared requirements (published at
 * GET /messaging/us/requirements), so a draft can be saved incomplete. Nothing here accepts a
 * status, a source or a provider id that would make a record look approved: those come from the
 * provider.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const keywords = z.array(z.string().trim().regex(/^[A-Za-z0-9]{1,30}$/, "Keywords are alphanumeric.")).max(20);
const httpsUrl = z.string().trim().max(2048).regex(/^https:\/\//, "Use an https:// URL.");
/** A provider's enumeration value: checked against that provider's list, never against one provider's list here. */
const enumValue = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9 _&/,+.()-]+$/, "Use a value from the provider's list.");
const e164 = z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Use E.164, e.g. +14155550100.");

export const CampaignDraftSchema = z.object({
  brandId: text(100),
  useCase: z.string().trim().regex(/^[A-Z0-9_]{2,64}$/, "Use a use-case code from the brand's list."),
  /** The provider's container for the campaign, for a provider that keeps campaigns in one. */
  messagingServiceSid: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(),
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

/**
 * A submission costs money and starts a review: the caller says so explicitly. Where the provider
 * asks the business to accept its campaign terms, the caller says that too.
 */
export const SubmitCampaignSchema = z.object({
  acknowledgeFees: z.boolean(),
  acknowledgeProviderTerms: z.boolean().optional(),
}).strict();

export const SenderSchema = z.object({ endpointId: text(100) }).strict();

/** The business's own contact and address, for a provider whose verification carries them. */
const TollFreeContactSchema = z.object({
  contactFirstName: text(100).nullable().optional(),
  contactLastName: text(100).nullable().optional(),
  contactEmail: z.string().trim().max(254).email().nullable().optional(),
  contactPhone: e164.nullable().optional(),
  addressLine1: text(200).nullable().optional(),
  addressLine2: text(200).nullable().optional(),
  city: text(100).nullable().optional(),
  state: text(100).nullable().optional(),
  postalCode: text(20).nullable().optional(),
}).strict();

export const TollFreeDraftSchema = z.object({
  endpointId: text(100),
  businessProfileId: text(100).nullable().optional(),
  businessName: text(200).nullable().optional(),
  businessWebsite: z.string().trim().max(2048).regex(/^https?:\/\//).nullable().optional(),
  notificationEmail: z.string().trim().max(254).email().nullable().optional(),
  businessType: z.enum(["PRIVATE_PROFIT", "PUBLIC_PROFIT", "SOLE_PROPRIETOR", "NON_PROFIT", "GOVERNMENT"]).nullable().optional(),
  businessRegistrationNumber: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9 ./-]+$/).nullable().optional(),
  businessRegistrationAuthority: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9 _-]+$/).nullable().optional(),
  businessRegistrationCountry: z.string().trim().regex(/^[A-Z]{2}$/).nullable().optional(),
  doingBusinessAs: text(200).nullable().optional(),
  useCaseCategories: z.array(enumValue).max(14).optional(),
  useCaseSummary: text(2048).nullable().optional(),
  productionMessageSample: text(1024).nullable().optional(),
  optInType: enumValue.nullable().optional(),
  optInWorkflow: text(500).nullable().optional(),
  optInImageUrls: z.array(httpsUrl).max(10).optional(),
  messageVolume: z.string().trim().regex(/^[0-9][0-9,]{0,15}\+?$/).nullable().optional(),
  optInConfirmationMessage: text(1024).nullable().optional(),
  helpMessageSample: text(1024).nullable().optional(),
  optInKeywords: keywords.optional(),
  ageGatedContent: z.boolean().optional(),
  additionalInformation: text(2048).nullable().optional(),
  privacyPolicyUrl: httpsUrl.nullable().optional(),
  termsAndConditionsUrl: httpsUrl.nullable().optional(),
  contact: TollFreeContactSchema.nullable().optional(),
}).strict();

export const TollFreeDraftPatchSchema = TollFreeDraftSchema.omit({ endpointId: true }).partial().strict();

export const SubmitTollFreeSchema = z.object({}).strict();

/** A brand drafted for a provider that takes brands by API, on one of the organization's provider accounts. */
export const BrandDraftSchema = z.object({
  providerAccountId: text(100),
  entityType: z.enum(["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"]),
  displayName: text(100),
  companyName: text(100).nullable().optional(),
  vertical: z.string().trim().regex(/^[A-Z_]{2,50}$/).nullable().optional(),
  website: httpsUrl.max(100).nullable().optional(),
  country: z.enum(["US", "CA"]).nullable().optional(),
  stockSymbol: z.string().trim().regex(/^[A-Z0-9.]{1,10}$/).nullable().optional(),
  stockExchange: z.string().trim().regex(/^[A-Z0-9]{2,10}$/).nullable().optional(),
  altBusinessIdType: z.enum(["NONE", "DUNS", "GIIN", "LEI"]).nullable().optional(),
  altBusinessId: z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9 -]+$/).nullable().optional(),
  ein: z.string().trim().min(1).max(20).regex(/^[0-9A-Z -]+$/).nullable().optional(),
  firstName: text(100).nullable().optional(),
  lastName: text(100).nullable().optional(),
  phone: e164.nullable().optional(),
  mobilePhone: e164.nullable().optional(),
  email: z.string().trim().max(100).email().nullable().optional(),
  businessContactEmail: z.string().trim().max(100).email().nullable().optional(),
  street: text(100).nullable().optional(),
  city: text(100).nullable().optional(),
  state: z.string().trim().regex(/^[A-Z]{2}$/).nullable().optional(),
  postalCode: z.string().trim().max(10).regex(/^[A-Z0-9 ]+$/).nullable().optional(),
}).strict();

export const BrandDraftPatchSchema = BrandDraftSchema.omit({ providerAccountId: true, entityType: true }).partial().strict();

/** Registering a brand costs money (the provider's brand fee): the caller says so explicitly. */
export const SubmitBrandSchema = z.object({ acknowledgeFees: z.boolean() }).strict();

/** The one-time PIN the provider texted to a sole proprietor's mobile. Never stored, logged or echoed. */
export const BrandOtpVerifySchema = z.object({ pin: z.string().trim().regex(/^[0-9A-Za-z]{4,10}$/, "Enter the PIN from the text.") }).strict();
