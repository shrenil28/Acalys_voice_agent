import type {
  messagingEndpointRegistrations, messagingRegistrationOperations, messagingRegistrations, usA2pBrands, usA2pCampaigns,
  usMessagingBusinessProfiles, usTollFreeVerifications,
} from "../../../../common/db/schema.js";
import { registrationUsable, VERIFIED_SOURCES, type RegistrationSource, type RegistrationStatus, type RegistrationType } from "../registration-domain.js";
import { snapshotOf } from "../messaging-registration.service.js";

type Registration = typeof messagingRegistrations.$inferSelect;
type Link = typeof messagingEndpointRegistrations.$inferSelect;
type Operation = typeof messagingRegistrationOperations.$inferSelect;

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

const KIND_CODE: Partial<Record<RegistrationType, string>> = {
  us_business_profile: "US_BUSINESS_PROFILE",
  us_a2p_brand: "US_A2P_BRAND",
  us_a2p_campaign: "US_A2P_CAMPAIGN",
  us_toll_free: "US_TFV",
};

const STATUS_CODE: Record<RegistrationStatus, string> = {
  draft: "DRAFT",
  action_required: "ACTION_REQUIRED",
  submitted: "PENDING",
  pending: "PENDING",
  approved: "APPROVED",
  rejected: "REJECTED",
  suspended: "SUSPENDED",
  expired: "EXPIRED",
  cancelled: "CANCELLED",
};

/**
 * A registration's state as one machine-readable code (US_A2P_BRAND_PENDING, US_TFV_REJECTED ...),
 * so a client branches on a code, never on text. An approval only the customer reported reads as
 * pending: it is not usable.
 */
export function usRegistrationCode(registration: Registration): string {
  const kind = KIND_CODE[registration.registrationType as RegistrationType] ?? "US_REGISTRATION";
  const status = registration.status as RegistrationStatus;
  if (status === "approved" && !VERIFIED_SOURCES.includes(registration.source as RegistrationSource)) return `${kind}_PENDING`;
  return `${kind}_${STATUS_CODE[status]}`;
}

/** The lifecycle facts every US record shares, from its generic row. */
export function presentLifecycle(registration: Registration, now = new Date()) {
  return {
    registrationId: registration.id,
    status: registration.status as RegistrationStatus,
    statusCode: usRegistrationCode(registration),
    source: registration.source as RegistrationSource,
    verified: VERIFIED_SOURCES.includes(registration.source as RegistrationSource),
    usable: registrationUsable(snapshotOf(registration), now),
    // The provider's own word and error codes: diagnostics, never an explanation.
    providerStatus: registration.providerStatus,
    providerErrorCodes: registration.providerErrorCodes,
    lastReconciledAt: iso(registration.lastReconciledAt),
    submittedAt: iso(registration.submittedAt),
    approvedAt: iso(registration.approvedAt),
    rejectedAt: iso(registration.rejectedAt),
    suspendedAt: iso(registration.suspendedAt),
  };
}

export function presentBusinessProfile(profile: typeof usMessagingBusinessProfiles.$inferSelect, registration: Registration) {
  return {
    id: profile.id,
    providerAccountId: profile.telephonyProviderAccountId,
    provider: profile.provider,
    customerProfileSid: profile.customerProfileSid,
    friendlyName: profile.friendlyName,
    ...presentLifecycle(registration),
  };
}

/** A phone number as its last four digits only: enough to recognize, not to reuse. */
export function maskPhone(value: string | null | undefined): string | null {
  if (!value) return null;
  return `••••${value.slice(-4)}`;
}

type BrandSensitiveView = {
  ein: string | null; firstName: string | null; lastName: string | null; phone: string | null; mobilePhone: string | null;
  email: string | null; businessContactEmail: string | null; street: string | null; city: string | null; state: string | null;
  postalCode: string | null; altBusinessId: string | null;
};

/**
 * A brand. For one drafted here, what the business entered -- with its tax ids masked, phones shown
 * by their last four digits and the street address and postal code only as "provided": the
 * dashboard confirms the draft without the API ever returning those in full.
 */
export function presentBrand(
  brand: typeof usA2pBrands.$inferSelect,
  registration: Registration,
  sensitive: BrandSensitiveView | null = null,
  lastOperation: Operation | null = null,
) {
  return {
    id: brand.id,
    providerAccountId: brand.telephonyProviderAccountId,
    provider: brand.provider,
    businessProfileId: brand.businessProfileId,
    brandRegistrationSid: brand.brandRegistrationSid,
    brandType: brand.brandType,
    identityStatus: brand.identityStatus,
    tcrBrandId: brand.tcrBrandId,
    brandScore: brand.brandScore,
    origin: brand.origin,
    draft: brand.origin === "acalys" ? {
      entityType: brand.entityType,
      displayName: brand.displayName,
      companyName: brand.companyName,
      vertical: brand.vertical,
      website: brand.website,
      country: brand.country,
      stockSymbol: brand.stockSymbol,
      stockExchange: brand.stockExchange,
      altBusinessIdType: brand.altBusinessIdType,
      einMasked: maskRegistrationNumber(sensitive?.ein ?? null),
      altBusinessIdMasked: maskRegistrationNumber(sensitive?.altBusinessId ?? null),
      firstName: sensitive?.firstName ?? null,
      lastName: sensitive?.lastName ?? null,
      email: sensitive?.email ?? null,
      businessContactEmail: sensitive?.businessContactEmail ?? null,
      phoneMasked: maskPhone(sensitive?.phone),
      mobilePhoneMasked: maskPhone(sensitive?.mobilePhone),
      city: sensitive?.city ?? null,
      state: sensitive?.state ?? null,
      streetProvided: Boolean(sensitive?.street),
      postalCodeProvided: Boolean(sensitive?.postalCode),
    } : null,
    // A sole proprietor's one-time PIN: whether one was sent and what the provider last said of it.
    otp: brand.brandType === "SOLE_PROPRIETOR" ? { requestedAt: iso(brand.otpRequestedAt), status: brand.otpStatus } : null,
    lastOperation: presentOperation(lastOperation),
    ...presentLifecycle(registration),
  };
}

export function presentOperation(operation: Operation | null) {
  if (!operation) return null;
  return {
    id: operation.id,
    operation: operation.operation,
    state: operation.state,
    failureCode: operation.failureCode,
    startedAt: operation.startedAt.toISOString(),
    completedAt: iso(operation.completedAt),
  };
}

export function presentCampaign(
  campaign: typeof usA2pCampaigns.$inferSelect,
  registration: Registration,
  links: readonly Link[],
  lastOperation: Operation | null,
) {
  return {
    id: campaign.id,
    providerAccountId: campaign.telephonyProviderAccountId,
    provider: campaign.provider,
    brandId: campaign.brandId,
    // Where the provider keeps the campaign: a messaging service, or nowhere (senders are assigned to it directly).
    campaignContainer: campaign.campaignContainer,
    messagingServiceSid: campaign.messagingServiceSid,
    // Whether the messaging service sends each sender's inbound texts to that sender's own webhook.
    serviceUsesSenderWebhook: campaign.serviceUsesSenderWebhook,
    campaignSid: campaign.campaignSid,
    tcrCampaignId: campaign.tcrCampaignId,
    useCase: campaign.useCase,
    description: campaign.description,
    messageFlow: campaign.messageFlow,
    messageSamples: campaign.messageSamples,
    optInMessage: campaign.optInMessage,
    optOutMessage: campaign.optOutMessage,
    helpMessage: campaign.helpMessage,
    optInKeywords: campaign.optInKeywords,
    optOutKeywords: campaign.optOutKeywords,
    helpKeywords: campaign.helpKeywords,
    hasEmbeddedLinks: campaign.hasEmbeddedLinks,
    hasEmbeddedPhone: campaign.hasEmbeddedPhone,
    subscriberOptIn: campaign.subscriberOptIn,
    ageGated: campaign.ageGated,
    directLending: campaign.directLending,
    privacyPolicyUrl: campaign.privacyPolicyUrl,
    termsAndConditionsUrl: campaign.termsAndConditionsUrl,
    origin: campaign.origin,
    senders: links.map((link) => ({
      endpointId: link.endpointId,
      assignmentStatus: link.assignmentStatus,
      assignmentFailureCode: link.assignmentFailureCode,
      assignmentCheckedAt: iso(link.assignmentCheckedAt),
    })),
    lastOperation: presentOperation(lastOperation),
    ...presentLifecycle(registration),
  };
}

/** The registration number, as its last four characters only: enough to recognize, not to reuse. */
export function maskRegistrationNumber(value: string | null): string | null {
  if (!value) return null;
  return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`;
}

export function presentTollFree(
  verification: typeof usTollFreeVerifications.$inferSelect,
  registration: Registration,
  sensitive: {
    businessRegistrationNumber: string | null;
    notificationEmail: string | null;
    contact?: {
      contactFirstName?: string | null; contactLastName?: string | null; contactEmail?: string | null; contactPhone?: string | null;
      addressLine1?: string | null; addressLine2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null;
    } | null;
  },
  lastOperation: Operation | null,
) {
  return {
    id: verification.id,
    providerAccountId: verification.telephonyProviderAccountId,
    provider: verification.provider,
    endpointId: verification.endpointId,
    tollfreeNumber: verification.tollfreeNumber,
    verificationSid: verification.verificationSid,
    customerProfileSid: verification.customerProfileSid,
    businessName: verification.businessName,
    businessWebsite: verification.businessWebsite,
    businessType: verification.businessType,
    businessRegistrationNumberMasked: maskRegistrationNumber(sensitive.businessRegistrationNumber),
    businessRegistrationAuthority: verification.businessRegistrationAuthority,
    businessRegistrationCountry: verification.businessRegistrationCountry,
    doingBusinessAs: verification.doingBusinessAs,
    notificationEmail: sensitive.notificationEmail,
    useCaseCategories: verification.useCaseCategories,
    useCaseSummary: verification.useCaseSummary,
    productionMessageSample: verification.productionMessageSample,
    optInType: verification.optInType,
    optInWorkflow: verification.optInWorkflow,
    optInImageUrls: verification.optInImageUrls,
    messageVolume: verification.messageVolume,
    optInConfirmationMessage: verification.optInConfirmationMessage,
    helpMessageSample: verification.helpMessageSample,
    optInKeywords: verification.optInKeywords,
    ageGatedContent: verification.ageGatedContent,
    additionalInformation: verification.additionalInformation,
    privacyPolicyUrl: verification.privacyPolicyUrl,
    termsAndConditionsUrl: verification.termsAndConditionsUrl,
    // The business's own contact and address, for a provider whose verification carries them.
    contact: sensitive.contact ? {
      contactFirstName: sensitive.contact.contactFirstName ?? null,
      contactLastName: sensitive.contact.contactLastName ?? null,
      contactEmail: sensitive.contact.contactEmail ?? null,
      contactPhoneMasked: maskPhone(sensitive.contact.contactPhone),
      city: sensitive.contact.city ?? null,
      state: sensitive.contact.state ?? null,
      addressProvided: Boolean(sensitive.contact.addressLine1),
      postalCodeProvided: Boolean(sensitive.contact.postalCode),
    } : null,
    // Whether a rejected verification may be corrected and resubmitted, and until when.
    editAllowed: verification.editAllowed,
    editExpiration: iso(verification.editExpiration),
    origin: verification.origin,
    lastOperation: presentOperation(lastOperation),
    ...presentLifecycle(registration),
  };
}
