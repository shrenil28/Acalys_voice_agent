import type { TelephonyProviderCredentials } from "../../telephony/providers/telephony-provider-specs.js";
import type { RegistrationStatus, RegistrationType } from "./registration-domain.js";

/**
 * The contract between Acalys' registration lifecycle and a provider's compliance APIs (SMS
 * phase 3A; generalized in 3B for a second provider).
 *
 * A second responsibility, deliberately separate from transport (`SmsProviderAdapter`): a
 * transport adapter sends, receives, reports delivery and prices; a compliance provider knows how
 * a provider records the registrations the US messaging ecosystem requires -- business profiles,
 * A2P 10DLC brands and campaigns, where a campaign's senders are assigned, toll-free verifications
 * -- and nothing about Acalys' policy, persistence or tenants.
 *
 * Providers differ in SHAPE, and the shape is declared, never inferred from a provider's name:
 * whether a campaign lives in a container (a messaging service its senders join) or stands alone,
 * whether brands are registered by API, whether a toll-free verification names a business profile
 * or carries the business's details itself, whether a submission can carry Acalys' own reference.
 * The onboarding service branches on these capabilities only.
 *
 * Every value crossing this boundary is normalized: a generic lifecycle status beside the
 * provider's own status as opaque diagnostic text, and the provider's error codes as codes only.
 * Credentials are handed in per call by the core (through the existing encrypted resolver) and
 * never held. Read operations have no side effects; every mutation reports `outcome_unknown`
 * distinctly, because a lost answer must be reconciled, never blindly repeated.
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
  /** For finding a brand whose create answer was lost: what it was submitted as. */
  readonly displayName?: string | null;
  readonly entityType?: string | null;
  readonly createdAt?: Date | null;
};

export type ProviderMessagingService = {
  readonly sid: string;
  readonly friendlyName: string | null;
  /** True: each sender's own inbound webhook is used, which is what keeps Acalys' inbound route working. */
  readonly useInboundWebhookOnNumber: boolean;
  readonly hasRegisteredCampaign: boolean;
};

/** Where a campaign is: its id, and its container's when the provider keeps one. */
export type CampaignRef = {
  readonly sid: string;
  readonly messagingServiceSid: string | null;
};

/** Which campaigns to list: a container's (`messaging_service` providers), or a brand's (`none`). */
export type CampaignScope = { readonly messagingServiceSid: string } | { readonly brandSid: string };

export type ProviderCampaign = NormalizedProviderStatus & {
  readonly sid: string;
  /** The container it lives in; null for a provider whose campaigns stand alone. */
  readonly messagingServiceSid: string | null;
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
  /** Acalys' own reference, echoed back, for a provider that takes one (`campaignReference`). */
  readonly referenceId?: string | null;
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
  /** When the provider recorded it, for a provider that echoes no reference (`tollFreeReference: "none"`). */
  readonly createdAt?: Date | null;
};

/**
 * A sender (phone number) as the provider identifies it, and where its inbound texts go, as one
 * comparable reference: the URL configured on the number (or `application:<sid>` when a messaging application
 * overrides it), or `binding:<id>` for a provider that routes through a binding. The core compares
 * it with the route Acalys owns; it never interprets it.
 */
export type ProviderSender = {
  readonly resourceId: string;
  readonly address: string;
  readonly inboundRouteRef: string | null;
};

/** The route reference a sender on Acalys' binding shows (see `ProviderSender.inboundRouteRef`). */
export function bindingRouteRef(bindingRemoteId: string): string {
  return `binding:${bindingRemoteId}`;
}

/** Where the provider says a sender is with respect to one campaign. */
export type SenderAssignmentState =
  | { readonly state: "assigned" }
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly code: string }
  | { readonly state: "absent" }
  /** Assigned, to ANOTHER campaign: one sender, one campaign. */
  | { readonly state: "elsewhere" };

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
  /** The container, for `messaging_service` providers; null otherwise. */
  readonly messagingServiceSid: string | null;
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
  /** Acalys' own unique reference (the campaign row id), for a provider that takes one. */
  readonly referenceId: string;
  /** The business accepted the provider's campaign terms, for a provider that asks (`campaignTermsAcknowledgement`). */
  readonly providerTermsAccepted: boolean;
};

/** The business's own contact and address, for a provider whose verification carries them. */
export type TollFreeBusinessContact = {
  readonly contactFirstName: string;
  readonly contactLastName: string;
  readonly contactEmail: string;
  readonly contactPhone: string;
  readonly addressLine1: string;
  readonly addressLine2: string | null;
  readonly city: string;
  readonly state: string;
  readonly postalCode: string;
};

export type TollFreeVerificationSubmission = {
  readonly senderResourceId: string;
  readonly tollfreeNumber: string;
  /** The approved business profile, for a provider that requires one; null otherwise. */
  readonly customerProfileSid: string | null;
  readonly businessName: string;
  readonly businessWebsite: string;
  readonly notificationEmail: string | null;
  readonly businessType: string;
  readonly businessRegistrationNumber: string | null;
  readonly businessRegistrationAuthority: string | null;
  readonly businessRegistrationCountry: string | null;
  readonly doingBusinessAs: string | null;
  readonly useCaseCategories: readonly string[];
  readonly useCaseSummary: string;
  readonly productionMessageSample: string;
  /** How people opt in, as the provider's type code; null for a provider that takes a description. */
  readonly optInType: string | null;
  /** How people opt in, described; null for a provider that takes a type. */
  readonly optInWorkflow: string | null;
  readonly optInImageUrls: readonly string[];
  readonly messageVolume: string;
  readonly optInConfirmationMessage: string | null;
  readonly helpMessageSample: string | null;
  readonly optInKeywords: readonly string[];
  readonly ageGatedContent: boolean;
  readonly additionalInformation: string | null;
  readonly privacyPolicyUrl: string | null;
  readonly termsAndConditionsUrl: string | null;
  /** For a provider whose verification carries the business's contact and address itself. */
  readonly contact: TollFreeBusinessContact | null;
  /** Echoed back by a provider that takes it, so a lost answer can be found again. */
  readonly externalReferenceId: string;
};

/** A brand drafted in Acalys, for a provider that takes brands by API. */
export type BrandSubmission = {
  readonly entityType: string;
  readonly displayName: string;
  readonly companyName: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly ein: string | null;
  readonly phone: string | null;
  readonly mobilePhone: string | null;
  readonly street: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postalCode: string | null;
  readonly country: string;
  readonly email: string;
  readonly businessContactEmail: string | null;
  readonly website: string | null;
  readonly vertical: string | null;
  readonly stockSymbol: string | null;
  readonly stockExchange: string | null;
  readonly altBusinessId: string | null;
  readonly altBusinessIdType: string | null;
};

/** A sole proprietor's one-time PIN, as the provider reports it. */
export type BrandOtpStatus = {
  /** PENDING, DELIVERED_HANDSET, DELIVERY_FAILED, VERIFIED, EXPIRED -- the provider's words, opaque. */
  readonly deliveryStatus: string;
  readonly requestedAt: Date | null;
  readonly verified: boolean;
};

/**
 * How far this provider's integration reaches, and its shape, so the API and dashboard never offer
 * what is not built and the onboarding service never names a provider. `console_only`: the provider
 * documents only its own console for this step for the account model Acalys uses; Acalys discovers
 * the result.
 */
export type ComplianceProviderCapabilities = {
  readonly businessProfile: "discover" | "not_supported";
  readonly brandRegistration: "console_only" | "api" | "not_supported";
  /** A sole proprietor brand proves its owner by a one-time PIN texted to their mobile. */
  readonly soleProprietorVerification: "otp" | "not_supported";
  readonly campaignRegistration: "api" | "console_only" | "not_supported";
  /** Where a campaign lives: in a messaging service the senders join, or nowhere (senders are assigned to it directly). */
  readonly campaignContainer: "messaging_service" | "none";
  /** Whether a campaign submission carries Acalys' own unique reference (finding a lost answer exactly). */
  readonly campaignReference: "reference_id" | "none";
  /** Whether the provider asks the business to accept its campaign terms on submission. */
  readonly campaignTermsAcknowledgement: boolean;
  readonly senderAssignment: "api" | "not_supported";
  readonly tollFreeVerification: "api" | "not_supported";
  /** A toll-free verification names an approved business profile, or carries the business's contact and address. */
  readonly tollFreeBusinessIdentity: "business_profile" | "contact_and_address";
  /** Whether the provider echoes Acalys' reference on a verification (finding a lost answer exactly). */
  readonly tollFreeReference: "external_reference_id" | "none";
  readonly shortCode: "not_supported";
};

/**
 * What a provider asks for in each submission, beyond Acalys' own rules -- shown by the API so a
 * form asks for exactly this, and enforced by the onboarding service before anything is submitted.
 */
export type ComplianceProviderRequirements = {
  readonly tollFree: {
    readonly useCaseCategories: { readonly values: readonly string[]; readonly min: number; readonly max: number };
    readonly optIn: { readonly kind: "type"; readonly values: readonly string[] } | { readonly kind: "workflow"; readonly maxLength: number };
    readonly messageVolume: readonly string[] | null;
    readonly businessRegistrationAuthority: readonly string[] | null;
    /** Whether a registration number is required of every business, or of all but a sole proprietor. */
    readonly businessRegistrationRequired: "always" | "except_sole_proprietor";
    readonly notificationEmailRequired: boolean;
    readonly additionalInformationRequired: boolean;
    readonly fieldMaxLength: { readonly useCaseSummary: number; readonly productionMessageSample: number; readonly additionalInformation: number };
  };
  readonly brand: {
    readonly entityTypes: readonly string[];
    readonly stockExchanges: readonly string[];
    readonly altBusinessIdTypes: readonly string[];
  } | null;
  readonly campaign: {
    readonly sampleCount: { readonly min: number; readonly max: number };
  };
};

export interface MessagingComplianceProvider {
  readonly provider: string;
  readonly capabilities: ComplianceProviderCapabilities;
  readonly requirements: ComplianceProviderRequirements;
  supportedRegistrationTypes(): readonly RegistrationType[];

  accountIdentity(credentials: ComplianceCredentials): Promise<ProviderAccountIdentity>;

  listBusinessProfiles(credentials: ComplianceCredentials): Promise<ProviderBusinessProfile[]>;
  getBusinessProfile(credentials: ComplianceCredentials, sid: string): Promise<ProviderBusinessProfile | null>;
  listBrands(credentials: ComplianceCredentials): Promise<ProviderBrand[]>;
  getBrand(credentials: ComplianceCredentials, sid: string): Promise<ProviderBrand | null>;
  listCampaigns(credentials: ComplianceCredentials, scope: CampaignScope): Promise<ProviderCampaign[]>;
  getCampaign(credentials: ComplianceCredentials, campaign: CampaignRef): Promise<ProviderCampaign | null>;
  /** The use cases the provider offers a brand, as its own codes (through a container when it keeps one). */
  listCampaignUseCases(credentials: ComplianceCredentials, input: { brandSid: string; messagingServiceSid: string | null }): Promise<string[]>;
  findSender(credentials: ComplianceCredentials, address: string): Promise<ProviderSender | null>;
  /** The senders the provider shows assigned to a campaign (its container's, when it keeps one). */
  listCampaignSenders(credentials: ComplianceCredentials, campaign: CampaignRef): Promise<string[]>;
  senderAssignment(credentials: ComplianceCredentials, campaign: CampaignRef, sender: ProviderSender): Promise<SenderAssignmentState>;
  listTollFreeVerifications(
    credentials: ComplianceCredentials, filter: { senderResourceId?: string; tollfreeNumber?: string },
  ): Promise<ProviderTollFreeVerification[]>;
  getTollFreeVerification(credentials: ComplianceCredentials, sid: string): Promise<ProviderTollFreeVerification | null>;

  createCampaign(credentials: ComplianceCredentials, input: CampaignSubmission): Promise<ComplianceMutationResult<ProviderCampaign>>;
  assignSender(credentials: ComplianceCredentials, campaign: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>>;
  unassignSender(credentials: ComplianceCredentials, campaign: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>>;
  createTollFreeVerification(credentials: ComplianceCredentials, input: TollFreeVerificationSubmission): Promise<ComplianceMutationResult<ProviderTollFreeVerification>>;
  updateTollFreeVerification(credentials: ComplianceCredentials, sid: string, input: TollFreeVerificationSubmission): Promise<ComplianceMutationResult<ProviderTollFreeVerification>>;

  // Container providers (`campaignContainer: "messaging_service"`) only.
  listMessagingServices?(credentials: ComplianceCredentials): Promise<ProviderMessagingService[]>;
  getMessagingService?(credentials: ComplianceCredentials, sid: string): Promise<ProviderMessagingService | null>;
  createMessagingService?(credentials: ComplianceCredentials, input: { friendlyName: string }): Promise<ComplianceMutationResult<ProviderMessagingService>>;

  // Providers that take brands by API (`brandRegistration: "api"`) only.
  createBrand?(credentials: ComplianceCredentials, input: BrandSubmission): Promise<ComplianceMutationResult<ProviderBrand>>;
  // Sole proprietor verification (`soleProprietorVerification: "otp"`) only.
  requestBrandOtp?(credentials: ComplianceCredentials, brandSid: string): Promise<ComplianceMutationResult<{ referenceId: string }>>;
  brandOtpStatus?(credentials: ComplianceCredentials, brandSid: string): Promise<BrandOtpStatus | null>;
  verifyBrandOtp?(credentials: ComplianceCredentials, brandSid: string, pin: string): Promise<ComplianceMutationResult<null>>;
}

/** The DI token under which every production compliance provider is provided, as one array. */
export const MESSAGING_COMPLIANCE_PROVIDERS = Symbol("MESSAGING_COMPLIANCE_PROVIDERS");
