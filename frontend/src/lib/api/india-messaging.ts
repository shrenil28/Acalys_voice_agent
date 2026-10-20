import { api } from "./client";
import type { MessagingRegistration, MessagingRequirement } from "./messaging";

/**
 * India messaging setup (SMS phase 4A). Every rule lives in the backend: whether a template's
 * structure can be registered, what a Header still needs, whether anything can be sent. The
 * dashboard renders what it is told. No DLT id is ever made up here: the business copies them from
 * its DLT portal, and only Acalys records an approval.
 */

export type IndiaHeaderCategory = "promotional" | "service" | "transactional" | "government";
export type IndiaTemplateCategory = "promotional" | "service_implicit" | "service_explicit" | "transactional" | "government";
export type IndiaVariableTag = "numeric" | "alphanumeric" | "url" | "urlott" | "cbn" | "email";
export type IndiaSegment = { type: "fixed"; value: string } | { type: "variable"; key: string };
export type IndiaVariable = { key: string; tag: IndiaVariableTag; maxLength: number; label?: string | null };

export type IndiaPrincipalEntity = {
  id: string; legalName: string; principalEntityId: string | null; registration: MessagingRegistration;
};
export type IndiaHeader = {
  id: string; principalEntityId: string; header: string; category: IndiaHeaderCategory; dltHeaderId: string | null;
  endpointId: string | null; activityState: string; direction: "outbound_only"; registration: MessagingRegistration;
};
export type IndiaContentTemplate = {
  id: string; headerId: string; principalEntityId: string; consentTemplateId: string | null; dltTemplateId: string | null;
  category: IndiaTemplateCategory; version: number; supersedesTemplateId: string | null;
  segments: IndiaSegment[]; variables: IndiaVariable[]; canonicalBody: string; fixedCharacters: number; variableCount: number;
  variableExceptionReference: string | null; activityState: string; contentFrozen: boolean; registration: MessagingRegistration;
};
export type IndiaConsentTemplate = { id: string; principalEntityId: string; brandName: string; scope: string; registration: MessagingRegistration };
export type IndiaChain = {
  id: string; principalEntityId: string; chainReference: string | null;
  hops: Array<{ position: number; function: "aggregator" | "delivery"; telemarketerName: string }>; registration: MessagingRegistration;
};
export type IndiaRoute = { id: string; endpointId: string; telemarketerChainId: string | null; routeClass: "domestic"; status: string; verifiedAt: string | null };
/** What a sender's provider-side transport is (SMS phase 4B); `sender` only for providers that need it verified. */
export type IndiaTransport = {
  available: boolean; code: string | null; provider?: string; outbound?: boolean; inbound?: boolean; twoWay?: boolean;
  deliveryReceipts?: boolean; certification?: "untested" | "fake_tested" | "live_verified";
  sender?: { status: "not_configured" | "action_required" | "disabled" | "ready"; reasons: string[]; verification: string; verifiedAt: string | null;
    accountMessaging: "unknown" | "enabled" | "not_enabled"; enabled: boolean; actionCode: string | null; lastAcceptedAt: string | null } | null;
};
export type IndiaReadiness = {
  headerId: string; header: string; endpointId: string | null; status: string; reasons: string[];
  /** The India policy alone; `status` is ready only when the transport is usable too. */
  policyReady?: boolean;
  requirements: MessagingRequirement[]; transport: IndiaTransport;
  /** The organization's existing provider connection the Header sends on. */
  deliveryAccount?: { id: string; provider: string; name: string; verificationStatus: string } | null;
};
/** A sender's transport diagnostics: never a secret. */
export type SenderTransportDiagnostics = {
  endpointId: string; provider: string; country: string | null; senderClass: string;
  capabilities: { implemented: boolean; certification: string; outbound: boolean; inbound: boolean; twoWay: boolean; deliveryReceipts: boolean };
  account: { id: string; name: string; verificationStatus: string; credentialsReadable: boolean; region: string | null } | null;
  sender: NonNullable<IndiaTransport["sender"]> | null;
  deliveryCallbacks: { configured: boolean; authentication: "provider_signature" | "message_token" | null };
  readiness: { status: string; policyReady: boolean; reasons: string[] };
};
export type IndiaStructureCheck = {
  valid: boolean; problems: Array<{ field: string; code: string }>; canonicalBody: string; fixedCharacters: number;
  variableCount: number; variableCapacity: number; fixedRatio: number; fixedEncoding: "GSM-7" | "UCS-2";
};
export type IndiaTemplatePreview = {
  sent: false; body: string | null; problems: Array<{ variable: string; code: string }>;
  encoding: { encoding: "GSM-7" | "UCS-2"; segments: number; characters: number; units: number } | null;
};
export type IndiaDeliveryProvider = {
  provider: string; outbound: boolean; inbound: boolean; twoWay: boolean; deliveryReceipts: boolean; certification: "untested" | "fake_tested" | "live_verified";
};
export type IndiaRequirements = {
  policy: { id: string; version: string | null; enforcement: string };
  deliveryProviders: IndiaDeliveryProvider[];
  inbound: string;
  sources: Array<{ id: string; title: string; sourceUrl: string; status: string; applicability: string; effectiveFrom: string | null }>;
};

const base = "/messaging/india";
const path = (kind: string, id: string, suffix = "") => `${base}/${kind}/${encodeURIComponent(id)}${suffix}`;

export const indiaMessagingApi = {
  requirements: (signal?: AbortSignal) => api.get<IndiaRequirements>(`${base}/requirements`, { signal }),
  readiness: (signal?: AbortSignal) => api.get<{ items: IndiaReadiness[] }>(`${base}/readiness`, { signal }),
  transport: (endpointId: string, signal?: AbortSignal) =>
    api.get<SenderTransportDiagnostics>(`/messaging/endpoints/${encodeURIComponent(endpointId)}/transport`, { signal }),
  setTransportEnabled: (endpointId: string, enabled: boolean) =>
    api.patch<{ status: string; reasons: string[]; enabled: boolean }>(`/messaging/endpoints/${encodeURIComponent(endpointId)}/transport`, { enabled }),
  principalEntities: (signal?: AbortSignal) => api.get<{ items: IndiaPrincipalEntity[] }>(`${base}/principal-entities`, { signal }),
  createPrincipalEntity: (input: { legalName: string; principalEntityId?: string }) => api.post<IndiaPrincipalEntity>(`${base}/principal-entities`, input),
  headers: (signal?: AbortSignal) => api.get<{ items: IndiaHeader[] }>(`${base}/headers`, { signal }),
  createHeader: (input: { principalEntityId: string; header: string; category: IndiaHeaderCategory; dltHeaderId?: string }) => api.post<IndiaHeader>(`${base}/headers`, input),
  setDelivery: (headerId: string, telephonyProviderAccountId: string) => api.post<IndiaHeader>(path("headers", headerId, "/delivery"), { telephonyProviderAccountId }),
  templates: (signal?: AbortSignal) => api.get<{ items: IndiaContentTemplate[] }>(`${base}/templates`, { signal }),
  validateTemplate: (input: { segments: IndiaSegment[]; variables: IndiaVariable[]; variableExceptionReference?: string }) =>
    api.post<IndiaStructureCheck>(`${base}/templates/validate`, input),
  createTemplate: (input: { headerId: string; category: IndiaTemplateCategory; segments: IndiaSegment[]; variables: IndiaVariable[];
    consentTemplateId?: string; dltTemplateId?: string; variableExceptionReference?: string }) => api.post<IndiaContentTemplate>(`${base}/templates`, input),
  newTemplateVersion: (id: string) => api.post<IndiaContentTemplate>(path("templates", id, "/versions")),
  previewTemplate: (id: string, variables: Record<string, string>) => api.post<IndiaTemplatePreview>(path("templates", id, "/preview"), { variables }),
  consentTemplates: (signal?: AbortSignal) => api.get<{ items: IndiaConsentTemplate[] }>(`${base}/consent-templates`, { signal }),
  chains: (signal?: AbortSignal) => api.get<{ items: IndiaChain[] }>(`${base}/telemarketer-chains`, { signal }),
  createChain: (input: { principalEntityId: string; hops: Array<{ function: "aggregator" | "delivery"; telemarketerName: string }> }) =>
    api.post<IndiaChain>(`${base}/telemarketer-chains`, input),
  routes: (signal?: AbortSignal) => api.get<{ items: IndiaRoute[] }>(`${base}/routes`, { signal }),
  createRoute: (input: { headerId: string; telemarketerChainId?: string }) => api.post<IndiaRoute>(`${base}/routes`, input),
  /** The business filed this record on its DLT portal. Never an approval. */
  submit: (kind: "principal-entities" | "headers" | "templates" | "consent-templates" | "telemarketer-chains", id: string, externalRegistrationId?: string) =>
    api.post<MessagingRegistration>(path(kind, id, "/submit"), externalRegistrationId ? { externalRegistrationId } : {}),
};
