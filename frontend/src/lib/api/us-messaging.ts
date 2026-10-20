import { api } from "./client";

/**
 * US messaging registration (SMS phase 3A; any provider since 3B). Every rule lives in the backend:
 * what is required, which transition is allowed, whether a submission may happen, whether a sender
 * is ready -- and what each provider's integration can do and asks for. The dashboard renders what
 * it is told, and never decides by a provider's name.
 */

export type UsLifecycle = {
  registrationId: string;
  status: "draft" | "action_required" | "submitted" | "pending" | "approved" | "rejected" | "suspended" | "expired" | "cancelled";
  /** One machine-readable code, e.g. US_A2P_BRAND_PENDING. */
  statusCode: string;
  source: string;
  verified: boolean;
  usable: boolean;
  providerStatus: string | null;
  providerErrorCodes: string[];
  lastReconciledAt: string | null;
};

export type UsOperation = {
  id: string;
  operation: string;
  state: "started" | "succeeded" | "refused" | "outcome_unknown" | "verified_absent";
  failureCode: string | null;
} | null;

export type UsBusinessProfile = UsLifecycle & { id: string; providerAccountId: string; friendlyName: string | null; customerProfileSid: string };
export type UsBrandDraftFields = {
  displayName?: string;
  companyName?: string | null;
  vertical?: string | null;
  website?: string | null;
  country?: "US" | "CA" | null;
  stockSymbol?: string | null;
  stockExchange?: string | null;
  ein?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  mobilePhone?: string | null;
  email?: string | null;
  businessContactEmail?: string | null;
  street?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
};

export type UsBrand = UsLifecycle & {
  id: string;
  providerAccountId: string;
  brandRegistrationSid: string | null;
  brandType: string | null;
  identityStatus: string | null;
  tcrBrandId: string | null;
  origin: "discovered" | "acalys";
  /** What the business entered, for a brand drafted here; sensitive values masked. */
  draft: { entityType: string | null; displayName: string | null; einMasked: string | null; mobilePhoneMasked: string | null } | null;
  /** A sole proprietor's one-time PIN. */
  otp: { requestedAt: string | null; status: string | null } | null;
  lastOperation?: UsOperation;
};

export type UsCampaignFields = {
  useCase: string;
  messagingServiceSid?: string | null;
  description?: string | null;
  messageFlow?: string | null;
  messageSamples?: string[];
  hasEmbeddedLinks?: boolean | null;
  hasEmbeddedPhone?: boolean | null;
  optInMessage?: string | null;
  optOutMessage?: string | null;
  helpMessage?: string | null;
  privacyPolicyUrl?: string | null;
  termsAndConditionsUrl?: string | null;
};

export type UsCampaign = UsLifecycle & Required<Pick<UsCampaignFields, "useCase">> & {
  id: string;
  providerAccountId: string;
  brandId: string;
  campaignSid: string | null;
  campaignContainer: "messaging_service" | "none";
  messagingServiceSid: string | null;
  serviceUsesSenderWebhook: boolean | null;
  description: string | null;
  messageFlow: string | null;
  messageSamples: string[];
  hasEmbeddedLinks: boolean | null;
  hasEmbeddedPhone: boolean | null;
  privacyPolicyUrl: string | null;
  termsAndConditionsUrl: string | null;
  origin: "discovered" | "acalys";
  senders: Array<{ endpointId: string; assignmentStatus: string; assignmentFailureCode: string | null }>;
  lastOperation: UsOperation;
};

export type UsTollFreeFields = {
  businessProfileId?: string | null;
  businessName?: string | null;
  businessWebsite?: string | null;
  notificationEmail?: string | null;
  businessType?: string | null;
  businessRegistrationNumber?: string | null;
  businessRegistrationAuthority?: string | null;
  businessRegistrationCountry?: string | null;
  useCaseCategories?: string[];
  useCaseSummary?: string | null;
  productionMessageSample?: string | null;
  optInType?: string | null;
  optInWorkflow?: string | null;
  optInImageUrls?: string[];
  messageVolume?: string | null;
  additionalInformation?: string | null;
  privacyPolicyUrl?: string | null;
  termsAndConditionsUrl?: string | null;
  contact?: UsTollFreeContact | null;
};

export type UsTollFreeContact = {
  contactFirstName?: string | null;
  contactLastName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
};

export type UsTollFreeVerification = UsLifecycle & {
  id: string;
  endpointId: string;
  tollfreeNumber: string;
  businessName: string | null;
  businessWebsite: string | null;
  businessType: string | null;
  businessRegistrationNumberMasked: string | null;
  businessRegistrationAuthority: string | null;
  businessRegistrationCountry: string | null;
  notificationEmail: string | null;
  useCaseCategories: string[];
  useCaseSummary: string | null;
  productionMessageSample: string | null;
  optInType: string | null;
  optInWorkflow: string | null;
  optInImageUrls: string[];
  messageVolume: string | null;
  additionalInformation: string | null;
  privacyPolicyUrl: string | null;
  termsAndConditionsUrl: string | null;
  contact: { contactFirstName: string | null; contactLastName: string | null; contactEmail: string | null; contactPhoneMasked: string | null;
    city: string | null; state: string | null; addressProvided: boolean; postalCodeProvided: boolean } | null;
  editAllowed: boolean | null;
  editExpiration: string | null;
  lastOperation: UsOperation;
};

/** What a provider's compliance integration can do, and its shape (backend: ComplianceProviderCapabilities). */
export type UsProviderCapabilities = {
  businessProfile: "discover" | "not_supported";
  brandRegistration: "console_only" | "api" | "not_supported";
  soleProprietorVerification: "otp" | "not_supported";
  campaignRegistration: "api" | "console_only" | "not_supported";
  campaignContainer: "messaging_service" | "none";
  campaignReference: "reference_id" | "none";
  campaignTermsAcknowledgement: boolean;
  senderAssignment: "api" | "not_supported";
  tollFreeVerification: "api" | "not_supported";
  tollFreeBusinessIdentity: "business_profile" | "contact_and_address";
  tollFreeReference: "external_reference_id" | "none";
};

/** What a provider asks for in a submission (backend: ComplianceProviderRequirements). */
export type UsProviderRequirements = {
  tollFree: {
    useCaseCategories: { values: string[]; min: number; max: number };
    optIn: { kind: "type"; values: string[] } | { kind: "workflow"; maxLength: number };
    messageVolume: string[] | null;
    businessRegistrationAuthority: string[] | null;
    businessRegistrationRequired: "always" | "except_sole_proprietor";
    notificationEmailRequired: boolean;
    additionalInformationRequired: boolean;
  };
  brand: { entityTypes: string[]; stockExchanges: string[]; altBusinessIdTypes: string[] } | null;
  campaign: { sampleCount: { min: number; max: number } };
};

export type UsRequirements = {
  policy: { id: string; version: string; enforcement: string };
  existingSenderGraceUntil: string | null;
  /** By provider key: what Acalys can do with each provider that has a compliance integration. */
  providerCapabilities: Record<string, UsProviderCapabilities>;
  providerRequirements: Record<string, UsProviderRequirements>;
};

/** A fresh key per user action: a retry of the same action reuses it, a new action never does. */
export function actionKey(): string {
  return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const base = "/messaging/us";

export const usMessagingApi = {
  requirements: (signal?: AbortSignal) => api.get<UsRequirements>(`${base}/requirements`, { signal }),
  sync: (providerAccountId: string) => api.post<Record<string, number>>(`${base}/accounts/${encodeURIComponent(providerAccountId)}/sync`),
  businessProfiles: (signal?: AbortSignal) => api.get<{ items: UsBusinessProfile[] }>(`${base}/business-profiles`, { signal }),
  brands: (signal?: AbortSignal) => api.get<{ items: UsBrand[] }>(`${base}/brands`, { signal }),
  createBrand: (input: UsBrandDraftFields & { providerAccountId: string; entityType: string; displayName: string }) => api.post<UsBrand>(`${base}/brands`, input),
  updateBrand: (id: string, input: UsBrandDraftFields) => api.patch<UsBrand>(`${base}/brands/${encodeURIComponent(id)}`, input),
  submitBrand: (id: string, acknowledgeFees: boolean, key: string) =>
    api.postIdempotent<UsBrand>(`${base}/brands/${encodeURIComponent(id)}/submit`, { acknowledgeFees }, key),
  requestBrandOtp: (id: string, key: string) => api.postIdempotent<UsBrand>(`${base}/brands/${encodeURIComponent(id)}/otp`, undefined, key),
  verifyBrandOtp: (id: string, pin: string, key: string) => api.postIdempotent<UsBrand>(`${base}/brands/${encodeURIComponent(id)}/otp/verify`, { pin }, key),
  useCases: (brandId: string) => api.get<{ brandId: string; useCases: string[] }>(`${base}/brands/${encodeURIComponent(brandId)}/use-cases`),
  campaigns: (signal?: AbortSignal) => api.get<{ items: UsCampaign[] }>(`${base}/campaigns`, { signal }),
  createCampaign: (input: UsCampaignFields & { brandId: string }) => api.post<UsCampaign>(`${base}/campaigns`, input),
  updateCampaign: (id: string, input: Partial<UsCampaignFields>) => api.patch<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}`, input),
  submitCampaign: (id: string, acknowledgeFees: boolean, key: string, acknowledgeProviderTerms?: boolean) =>
    api.postIdempotent<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}/submit`,
      { acknowledgeFees, ...(acknowledgeProviderTerms !== undefined ? { acknowledgeProviderTerms } : {}) }, key),
  attachSender: (id: string, endpointId: string, key: string) =>
    api.postIdempotent<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}/senders`, { endpointId }, key),
  tollFree: (signal?: AbortSignal) => api.get<{ items: UsTollFreeVerification[] }>(`${base}/toll-free-verifications`, { signal }),
  createTollFree: (input: UsTollFreeFields & { endpointId: string }) => api.post<UsTollFreeVerification>(`${base}/toll-free-verifications`, input),
  updateTollFree: (id: string, input: UsTollFreeFields) => api.patch<UsTollFreeVerification>(`${base}/toll-free-verifications/${encodeURIComponent(id)}`, input),
  submitTollFree: (id: string, key: string) => api.postIdempotent<UsTollFreeVerification>(`${base}/toll-free-verifications/${encodeURIComponent(id)}/submit`, {}, key),
  reconcile: (registrationId: string) => api.post<void>(`${base}/registrations/${encodeURIComponent(registrationId)}/reconcile`),
};
