import { api } from "./client";

/**
 * Messaging compliance (SMS phase 2): a sender's readiness and the registrations it relies on.
 * Records and controls, never a legal certification.
 */
export type MessagingReadinessStatus = "ready" | "action_required" | "pending" | "blocked" | "legacy";

export type MessagingRegistration = {
  id: string;
  type:
    | "us_a2p_brand" | "us_a2p_campaign" | "us_toll_free" | "us_short_code"
    | "india_principal_entity" | "india_header" | "india_content_template" | "india_consent_template" | "india_telemarketer_chain";
  jurisdiction: string;
  label: string;
  status: "draft" | "action_required" | "submitted" | "pending" | "approved" | "rejected" | "suspended" | "expired" | "cancelled";
  source: "provider_api" | "external_portal" | "manual_verified" | "imported" | "system";
  /** Whether the status comes from a provider or an Acalys check, not only the customer's account. */
  verified: boolean;
  /** Approved, verified and not lapsed: a send may rely on it. */
  usable: boolean;
  externalRegistrationId: string | null;
  expiresAt: string | null;
};

export type MessagingRequirement = {
  type: "us_a2p_brand" | "us_a2p_campaign" | "endpoint_assignment" | "us_toll_free" | "sender_class" | string;
  status: "met" | "pending" | "action_required" | "blocked" | "missing";
  registrationId: string | null;
  reasons: string[];
};

export type MessagingEndpoint = {
  id: string;
  kind: "e164" | "alphanumeric" | "short_code";
  address: string;
  country: string | null;
  provider: string;
  providerAccountId: string | null;
  senderClass: string;
  phoneNumberId: string | null;
  active: boolean;
  /**
   * For a provider that routes inbound texts through a messaging profile Acalys owns: whether this
   * sender is confirmed on it (only then may it send). Null for a provider that routes by the
   * number's own webhook.
   */
  inboundRoute?: { status: "unverified" | "pending" | "confirmed" | "failed" | "removed"; failureCode: string | null } | null;
  messagingCompliance: {
    status: MessagingReadinessStatus;
    /** Closed reason codes, e.g. registration_pending. */
    reasons: string[];
    jurisdiction: string | null;
    policy: { id: string; version: string; enforcement: "legacy_compatible" | "enforced" } | null;
    suppressionPolicy: "organization_recipient";
    registrations: string[];
    /** The route registrations are judged on: 10dlc, toll_free, unknown_sender_class, not_applicable (US). */
    route: string | null;
    requirements: MessagingRequirement[];
    /** A sender from before US enforcement, sending inside its grace period while it lacks registration. */
    grace: boolean;
    /** Whether any provider can carry this sender's texts. Compliance alone never makes a sender ready. */
    transport?: { available: boolean; code: string | null };
  };
  registrations: MessagingRegistration[];
};

export const messagingApi = {
  /** Every sender of the organization, with readiness. */
  endpoints: (signal?: AbortSignal) => api.get<{ items: MessagingEndpoint[] }>("/messaging/endpoints", { signal }),
  /** The sender a phone number is (or was), with its readiness. */
  endpointsForNumber: (phoneNumberId: string, signal?: AbortSignal) =>
    api.get<{ items: MessagingEndpoint[] }>(`/messaging/endpoints?phoneNumberId=${encodeURIComponent(phoneNumberId)}`, { signal }),
  /** Assign the sender to its account's messaging profile if it is not, and read it back. */
  reconcileInboundRoute: (endpointId: string) =>
    api.post<{ outcome: string }>(`/messaging/endpoints/${encodeURIComponent(endpointId)}/inbound-route/reconcile`),
};
