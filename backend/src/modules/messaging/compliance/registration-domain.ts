/**
 * Sender registrations, as a generic lifecycle (SMS phase 2B).
 *
 * A registration is a record that a regulator or carrier ecosystem knows a sender: a US A2P brand
 * or campaign, a toll-free verification, an India DLT principal entity, header or template. Acalys
 * submits none of them yet. A record says what is known about one and where that knowledge came
 * from; it is never a legal certification, and `approved` here means only "approved, according to
 * the source recorded".
 *
 * Country-specific details (a brand's EIN, a DLT template's variables) belong in typed tables of
 * their own when those workflows exist; this lifecycle is what every kind shares.
 */

export type RegistrationType =
  | "us_business_profile"
  | "us_a2p_brand"
  | "us_a2p_campaign"
  | "us_toll_free"
  | "us_short_code"
  | "india_principal_entity"
  | "india_header"
  | "india_content_template"
  | "india_consent_template"
  | "india_telemarketer_chain";

/** Each kind belongs to exactly one jurisdiction; the database holds the two in agreement. */
export const REGISTRATION_TYPE_JURISDICTION: Readonly<Record<RegistrationType, string>> = {
  us_business_profile: "US",
  us_a2p_brand: "US",
  us_a2p_campaign: "US",
  us_toll_free: "US",
  us_short_code: "US",
  india_principal_entity: "IN",
  india_header: "IN",
  india_content_template: "IN",
  india_consent_template: "IN",
  india_telemarketer_chain: "IN",
};

export const REGISTRATION_TYPES = Object.keys(REGISTRATION_TYPE_JURISDICTION) as RegistrationType[];

export type RegistrationStatus =
  | "draft"
  | "action_required"
  | "submitted"
  | "pending"
  | "approved"
  | "rejected"
  | "suspended"
  | "expired"
  | "cancelled";

export const REGISTRATION_STATUSES: readonly RegistrationStatus[] = [
  "draft", "action_required", "submitted", "pending", "approved", "rejected", "suspended", "expired", "cancelled",
];

/**
 * Where what a record says comes from. `manual_verified` is an Acalys operator who checked the
 * regulator's or provider's own record; it is not `provider_api`, and neither is `external_portal`
 * (the customer's account of a registration made elsewhere) or `imported`.
 */
export type RegistrationSource = "provider_api" | "external_portal" | "manual_verified" | "imported" | "system";

export const REGISTRATION_SOURCES: readonly RegistrationSource[] = [
  "provider_api", "external_portal", "manual_verified", "imported", "system",
];

/** The sources whose `approved` a send may rely on. A customer's own account of approval is not one. */
export const VERIFIED_SOURCES: readonly RegistrationSource[] = ["provider_api", "manual_verified", "system"];

/** Who is asking for a status change. */
export type RegistrationAuthority = "customer" | "operator" | "provider";

/** Every move the lifecycle allows. Expired and cancelled are final: a renewal is a new record. */
export const REGISTRATION_TRANSITIONS: Readonly<Record<RegistrationStatus, readonly RegistrationStatus[]>> = {
  draft: ["action_required", "submitted", "cancelled"],
  action_required: ["draft", "submitted", "cancelled"],
  submitted: ["pending", "approved", "rejected", "action_required", "cancelled"],
  pending: ["approved", "rejected", "action_required", "cancelled"],
  approved: ["suspended", "expired", "cancelled"],
  suspended: ["approved", "expired", "cancelled"],
  rejected: ["draft", "submitted", "cancelled"],
  expired: [],
  cancelled: [],
};

/**
 * The statuses a customer may set on their own record: saying they submitted it elsewhere,
 * reopening it, or withdrawing it. Everything a regulator decides -- pending, approved, rejected,
 * suspended, expired, action required -- needs an operator or a provider integration.
 */
const CUSTOMER_TARGETS: ReadonlySet<RegistrationStatus> = new Set(["draft", "submitted", "cancelled"]);

export type TransitionRefusal = "invalid_transition" | "not_authorized";

export function registrationTransitionRefusal(
  from: RegistrationStatus,
  to: RegistrationStatus,
  authority: RegistrationAuthority,
): TransitionRefusal | null {
  if (!REGISTRATION_TRANSITIONS[from].includes(to)) return "invalid_transition";
  if (authority === "customer" && !CUSTOMER_TARGETS.has(to)) return "not_authorized";
  return null;
}

/** The status-time column a transition stamps, when it has one. */
export const STATUS_TIMESTAMP: Partial<Record<RegistrationStatus, "submittedAt" | "approvedAt" | "rejectedAt" | "suspendedAt" | "cancelledAt">> = {
  submitted: "submittedAt",
  approved: "approvedAt",
  rejected: "rejectedAt",
  suspended: "suspendedAt",
  cancelled: "cancelledAt",
};

/** Where a sender is relative to the registration it is linked to, as observed on the provider (0148). */
export type AssignmentStatus = "not_required" | "unverified" | "pending" | "confirmed" | "failed" | "removed";

/**
 * A registration as compliance evaluation sees it: identity, state and provenance, plus the facts
 * a jurisdiction's policy needs to check it belongs to THIS sender (the account it lives on, what
 * it hangs from, whether the sender was confirmed in it). Never the registration's content.
 */
export type RegistrationSnapshot = {
  readonly id: string;
  readonly type: RegistrationType;
  readonly jurisdiction: string;
  readonly status: RegistrationStatus;
  readonly source: RegistrationSource;
  readonly provider: string | null;
  readonly expiresAt: Date | null;
  /** The provider account the registration lives on. */
  readonly providerAccountId?: string | null;
  /** What it hangs from: a campaign's brand. */
  readonly parentId?: string | null;
  /** For the registration linked to the sender being evaluated: its assignment, as observed. */
  readonly assignment?: AssignmentStatus | null;
  /** The provider's use-case codes (an A2P campaign's use case, a toll-free verification's categories). */
  readonly useCases?: readonly string[];
  /** The one sender a per-sender registration covers (a toll-free verification's number). */
  readonly coversAddress?: string | null;
};

/** Whether a send may rely on this registration now: approved, by a verified source, not lapsed. */
export function registrationUsable(registration: RegistrationSnapshot, now: Date): boolean {
  return registration.status === "approved"
    && VERIFIED_SOURCES.includes(registration.source)
    && (registration.expiresAt === null || registration.expiresAt.getTime() > now.getTime());
}

/**
 * The shortest walk through the lifecycle from one status to another, for a provider that reports
 * a status several steps on (a campaign seen first as approved, a rejected verification resubmitted
 * and approved). Null when the lifecycle has no such walk -- expired never becomes approved -- and
 * the caller keeps the record where it is, noting the provider's word.
 */
export function transitionPath(from: RegistrationStatus, to: RegistrationStatus): RegistrationStatus[] | null {
  if (from === to) return [];
  const previous = new Map<RegistrationStatus, RegistrationStatus>();
  const queue: RegistrationStatus[] = [from];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of REGISTRATION_TRANSITIONS[current]) {
      if (next === from || previous.has(next)) continue;
      previous.set(next, current);
      if (next === to) {
        const path: RegistrationStatus[] = [to];
        let step = current;
        while (step !== from) { path.unshift(step); step = previous.get(step)!; }
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}

/** When to look at a provider record again, by its status: often while in review, rarely once settled. */
export function nextReconcileDelayMs(status: RegistrationStatus): number | null {
  switch (status) {
    case "submitted":
    case "pending":
    case "action_required":
      return 30 * 60_000;
    case "approved":
      // Approved is not forever: suspensions and removed senders are found on this cadence.
      return 12 * 60 * 60_000;
    case "rejected":
    case "suspended":
      return 24 * 60 * 60_000;
    case "draft":
    case "expired":
    case "cancelled":
      return null;
  }
}
