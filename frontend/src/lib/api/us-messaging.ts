import { api } from "./client";

/**
 * US messaging registration (SMS phase 3A). Every rule lives in the backend: what is required,
 * which transition is allowed, whether a submission may happen, whether a sender is ready. The
 * dashboard renders what it is told.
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
export type UsBrand = UsLifecycle & { id: string; providerAccountId: string; brandType: string | null; tcrBrandId: string | null; origin: string };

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
  optInImageUrls?: string[];
  messageVolume?: string | null;
  privacyPolicyUrl?: string | null;
  termsAndConditionsUrl?: string | null;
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
  optInImageUrls: string[];
  messageVolume: string | null;
  privacyPolicyUrl: string | null;
  termsAndConditionsUrl: string | null;
  editAllowed: boolean | null;
  editExpiration: string | null;
  lastOperation: UsOperation;
};

export type UsRequirements = {
  policy: { id: string; version: string; enforcement: string };
  existingSenderGraceUntil: string | null;
  enumerations: { useCaseCategories: string[]; optInType: string[]; businessType: string[]; businessRegistrationAuthority: string[] };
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
  useCases: (brandId: string) => api.get<{ brandId: string; useCases: string[] }>(`${base}/brands/${encodeURIComponent(brandId)}/use-cases`),
  campaigns: (signal?: AbortSignal) => api.get<{ items: UsCampaign[] }>(`${base}/campaigns`, { signal }),
  createCampaign: (input: UsCampaignFields & { brandId: string }) => api.post<UsCampaign>(`${base}/campaigns`, input),
  updateCampaign: (id: string, input: Partial<UsCampaignFields>) => api.patch<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}`, input),
  submitCampaign: (id: string, acknowledgeFees: boolean, key: string) =>
    api.postIdempotent<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}/submit`, { acknowledgeFees }, key),
  attachSender: (id: string, endpointId: string, key: string) =>
    api.postIdempotent<UsCampaign>(`${base}/campaigns/${encodeURIComponent(id)}/senders`, { endpointId }, key),
  tollFree: (signal?: AbortSignal) => api.get<{ items: UsTollFreeVerification[] }>(`${base}/toll-free-verifications`, { signal }),
  createTollFree: (input: UsTollFreeFields & { endpointId: string }) => api.post<UsTollFreeVerification>(`${base}/toll-free-verifications`, input),
  updateTollFree: (id: string, input: UsTollFreeFields) => api.patch<UsTollFreeVerification>(`${base}/toll-free-verifications/${encodeURIComponent(id)}`, input),
  submitTollFree: (id: string, key: string) => api.postIdempotent<UsTollFreeVerification>(`${base}/toll-free-verifications/${encodeURIComponent(id)}/submit`, {}, key),
  reconcile: (registrationId: string) => api.post<void>(`${base}/registrations/${encodeURIComponent(registrationId)}/reconcile`),
};
