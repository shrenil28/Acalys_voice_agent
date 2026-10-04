import type { TelephonyProviderCredentials } from "../../telephony/providers/telephony-provider-specs.js";
import type { RegistrationStatus, RegistrationType } from "./registration-domain.js";

/**
 * The contract between Acalys' registration lifecycle and a provider's compliance APIs (SMS
 * phase 3A).
 *
 * A second responsibility, deliberately separate from transport (`SmsProviderAdapter`): a
 * transport adapter sends, receives, reports delivery and prices; a compliance provider knows how
 * a provider records the registrations the US messaging ecosystem requires -- business profiles,
 * A2P 10DLC brands and campaigns, the messaging service a sender is pooled in, toll-free
 * verifications -- and nothing about Acalys' policy, persistence or tenants.
 *
 * Every value crossing this boundary is normalized: a generic lifecycle status beside the
 * provider's own status as opaque diagnostic text, and the provider's error codes as codes only.
 * Credentials are handed in per call by the core (through the existing encrypted resolver) and
 * never held. Read operations have no side effects; every mutation reports `outcome_unknown`
 * distinctly, because none of these provider APIs takes an idempotency key and a lost answer must
 * be reconciled, never blindly repeated.
 */

export type ComplianceCredentials = TelephonyProviderCredentials;

/** A provider's own status, normalized, with the original kept for diagnostics. */
export type NormalizedProviderStatus = {
  readonly status: RegistrationStatus;
  /** The provider's status word, opaque. Never shown as an explanation. */
  readonly providerStatus: string;
};

export type ProviderBusinessProfile = NormalizedProviderStatus & {
  readonly sid: string;
  readonly friendlyName: string | null;
  readonly errorCodes: readonly string[];
};

export type ProviderBrand = NormalizedProviderStatus & {
  readonly sid: string;
  readonly customerProfileSid: string | null;
  readonly trustProductSid: string | null;
  readonly brandType: string | null;
  readonly identityStatus: string | null;
  readonly tcrBrandId: string | null;
  readonly brandScore: number | null;
  readonly errorCodes: readonly string[];
};

export type ProviderMessagingService = {
  readonly sid: string;
  readonly friendlyName: string | null;
  /** True: each sender's own inbound webhook is used, which is what keeps Acalys' inbound route working. */
  readonly useInboundWebhookOnNumber: boolean;
  readonly hasRegisteredCampaign: boolean;
};

export type ProviderCampaign = NormalizedProviderStatus & {
  readonly sid: string;
  readonly messagingServiceSid: string;
  readonly brandSid: string | null;
  readonly useCase: string | null;
  readonly tcrCampaignId: string | null;
  readonly description: string | null;
  readonly messageFlow: string | null;
  readonly messageSamples: readonly string[];
  readonly hasEmbeddedLinks: boolean | null;
  readonly hasEmbeddedPhone: boolean | null;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
  readonly errorCodes: readonly string[];
};

export type ProviderTollFreeVerification = NormalizedProviderStatus & {
  readonly sid: string;
  readonly senderResourceId: string | null;
  readonly tollfreeNumber: string | null;
  readonly customerProfileSid: string | null;
  readonly editAllowed: boolean | null;
  readonly editExpiration: Date | null;
  readonly rejectionCodes: readonly string[];
  readonly externalReferenceId: string | null;
};

/** A sender (phone number) as the provider identifies it, and where its inbound texts go. */
export type ProviderSender = {
  readonly resourceId: string;
  readonly address: string;
  readonly smsUrl: string | null;
  /** When set, the provider routes the sender's inbound texts to this application and ignores `smsUrl`. */
  readonly smsApplicationId: string | null;
};

export type ProviderAccountIdentity = {
  readonly accountId: string;
  /** The account this one belongs to, when it is a subaccount; null for an independent account. */
  readonly parentAccountId: string | null;
};

/** What a mutation did. `outcome_unknown`: it may have happened; reconcile before anything else. */
export type ComplianceMutationResult<T> =
  | { readonly type: "succeeded"; readonly value: T }
  | { readonly type: "refused"; readonly code: string; readonly retryable: boolean }
  | { readonly type: "outcome_unknown" };

export type CampaignSubmission = {
  readonly messagingServiceSid: string;
  readonly brandSid: string;
  readonly useCase: string;
  readonly description: string;
  readonly messageFlow: string;
  readonly messageSamples: readonly string[];
  readonly hasEmbeddedLinks: boolean;
  readonly hasEmbeddedPhone: boolean;
  readonly optInMessage: string | null;
  readonly optOutMessage: string | null;
  readonly helpMessage: string | null;
  readonly optInKeywords: readonly string[];
  readonly optOutKeywords: readonly string[];
  readonly helpKeywords: readonly string[];
  readonly subscriberOptIn: boolean | null;
  readonly ageGated: boolean;
  readonly directLending: boolean;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
};

export type TollFreeVerificationSubmission = {
  readonly senderResourceId: string;
  readonly customerProfileSid: string;
  readonly businessName: string;
  readonly businessWebsite: string;
  readonly notificationEmail: string;
  readonly businessType: string;
  readonly businessRegistrationNumber: string | null;
  readonly businessRegistrationAuthority: string | null;
  readonly businessRegistrationCountry: string | null;
  readonly doingBusinessAs: string | null;
  readonly useCaseCategories: readonly string[];
  readonly useCaseSummary: string;
  readonly productionMessageSample: string;
  readonly optInType: string;
  readonly optInImageUrls: readonly string[];
  readonly messageVolume: string;
  readonly optInConfirmationMessage: string | null;
  readonly helpMessageSample: string | null;
  readonly optInKeywords: readonly string[];
  readonly ageGatedContent: boolean;
  readonly additionalInformation: string | null;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
  /** Echoed back by the provider, so a lost answer can be found again. */
  readonly externalReferenceId: string;
};

/**
 * How far this provider's integration reaches, so the API and dashboard never offer what is not
 * built. `console_only`: the provider documents only its own console for this step for the
 * account model Acalys uses; Acalys discovers the result.
 */
export type ComplianceProviderCapabilities = {
  readonly businessProfile: "discover" | "not_supported";
  readonly brandRegistration: "console_only" | "api" | "not_supported";
  readonly campaignRegistration: "api" | "console_only" | "not_supported";
  readonly senderAssignment: "api" | "not_supported";
  readonly tollFreeVerification: "api" | "not_supported";
  readonly shortCode: "not_supported";
};

export interface MessagingComplianceProvider {
  readonly provider: string;
  readonly capabilities: ComplianceProviderCapabilities;
  supportedRegistrationTypes(): readonly RegistrationType[];

  accountIdentity(credentials: ComplianceCredentials): Promise<ProviderAccountIdentity>;

  listBusinessProfiles(credentials: ComplianceCredentials): Promise<ProviderBusinessProfile[]>;
  getBusinessProfile(credentials: ComplianceCredentials, sid: string): Promise<ProviderBusinessProfile | null>;
  listBrands(credentials: ComplianceCredentials): Promise<ProviderBrand[]>;
  getBrand(credentials: ComplianceCredentials, sid: string): Promise<ProviderBrand | null>;
  listMessagingServices(credentials: ComplianceCredentials): Promise<ProviderMessagingService[]>;
  getMessagingService(credentials: ComplianceCredentials, sid: string): Promise<ProviderMessagingService | null>;
  listCampaigns(credentials: ComplianceCredentials, messagingServiceSid: string): Promise<ProviderCampaign[]>;
  getCampaign(credentials: ComplianceCredentials, messagingServiceSid: string, sid: string): Promise<ProviderCampaign | null>;
  /** The use cases the provider offers a brand on a messaging service, as its own codes. */
  listCampaignUseCases(credentials: ComplianceCredentials, messagingServiceSid: string, brandSid: string): Promise<string[]>;
  findSender(credentials: ComplianceCredentials, address: string): Promise<ProviderSender | null>;
  listServiceSenders(credentials: ComplianceCredentials, messagingServiceSid: string): Promise<string[]>;
  listTollFreeVerifications(credentials: ComplianceCredentials, filter: { senderResourceId?: string }): Promise<ProviderTollFreeVerification[]>;
  getTollFreeVerification(credentials: ComplianceCredentials, sid: string): Promise<ProviderTollFreeVerification | null>;

  createMessagingService(credentials: ComplianceCredentials, input: { friendlyName: string }): Promise<ComplianceMutationResult<ProviderMessagingService>>;
  createCampaign(credentials: ComplianceCredentials, input: CampaignSubmission): Promise<ComplianceMutationResult<ProviderCampaign>>;
  attachSender(credentials: ComplianceCredentials, messagingServiceSid: string, senderResourceId: string): Promise<ComplianceMutationResult<null>>;
  detachSender(credentials: ComplianceCredentials, messagingServiceSid: string, senderResourceId: string): Promise<ComplianceMutationResult<null>>;
  createTollFreeVerification(credentials: ComplianceCredentials, input: TollFreeVerificationSubmission): Promise<ComplianceMutationResult<ProviderTollFreeVerification>>;
  updateTollFreeVerification(credentials: ComplianceCredentials, sid: string, input: TollFreeVerificationSubmission): Promise<ComplianceMutationResult<ProviderTollFreeVerification>>;
}

/** The DI token under which every production compliance provider is provided, as one array. */
export const MESSAGING_COMPLIANCE_PROVIDERS = Symbol("MESSAGING_COMPLIANCE_PROVIDERS");
