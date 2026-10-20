import type { ConsentPurpose, MessagingPurpose } from "./messaging-purpose.js";

/**
 * The consent and revocation ledger (SMS phase 2A): what happened, as facts.
 *
 * Append-only and per organization and recipient, whatever the provider, account or sender: a
 * STOP to any of an organization's senders, through any provider, suppresses that recipient for
 * all of them. History is never rewritten; a correction is a new `superseded` event.
 *
 * A fact is not an interpretation. "The recipient texted START" and "the business says it holds a
 * signed form" are recorded here as what they are; whether either is enough for a given purpose in
 * a given country is a jurisdiction policy's decision, never this module's.
 */

export type ConsentEventKind =
  /** Consent given, for a purpose or (purpose null) in general. */
  | "granted"
  /** Consent brought in from another system of record (a CRM, a previous platform). */
  | "imported"
  /** Consent withdrawn: for one purpose, or (purpose null) everything. */
  | "revoked"
  /** The recipient asked to receive texts again (START). Lifts suppression; grants no purpose. */
  | "resubscribed"
  /** A grant stopped applying. */
  | "expired"
  /** An earlier organization-recorded event was a mistake; it no longer counts. */
  | "superseded";

export const CONSENT_EVENT_KINDS: readonly ConsentEventKind[] = [
  "granted", "imported", "revoked", "resubscribed", "expired", "superseded",
];

export type ConsentEventSource =
  | "inbound_keyword"
  | "inbound_free_text"
  | "web_form"
  | "api"
  | "dashboard"
  | "provider"
  | "crm_import"
  | "checkout"
  | "account_signup"
  | "system"
  | "other";

export const CONSENT_EVENT_SOURCES: readonly ConsentEventSource[] = [
  "inbound_keyword", "inbound_free_text", "web_form", "api", "dashboard", "provider", "crm_import", "checkout",
  "account_signup", "system", "other",
];

/** Sources only the platform itself observes; an organization can never claim one. */
export const SYSTEM_OBSERVED_SOURCES: readonly ConsentEventSource[] = ["inbound_keyword", "inbound_free_text", "provider", "system"];

export type ConsentActorType = "recipient" | "organization_user" | "organization_api_key" | "system" | "provider";

/**
 * Whose word a fact is. A revocation by the recipient (or their carrier, on their behalf) is
 * theirs, and only they can lift it; one the organization recorded is the organization's.
 */
export function recipientOwned(actorType: ConsentActorType): boolean {
  return actorType === "recipient" || actorType === "provider";
}

export type ConsentEvent = {
  readonly id: string;
  readonly orgId: string;
  readonly recipient: string;
  readonly channel: "sms";
  /** Null: every purpose (and transport-level suppression). */
  readonly purpose: ConsentPurpose | null;
  readonly kind: ConsentEventKind;
  readonly source: ConsentEventSource;
  readonly actorType: ConsentActorType;
  readonly actorId: string | null;
  readonly endpointId: string | null;
  readonly campaignId: string | null;
  readonly sourceMessageId: string | null;
  readonly keyword: string | null;
  readonly evidenceType: string | null;
  readonly evidenceReference: string | null;
  readonly disclosureVersion: string | null;
  readonly supersedesEventId: string | null;
  readonly occurredAt: Date;
  readonly effectiveAt: Date;
  readonly expiresAt: Date | null;
  readonly recordedAt: Date;
  readonly metadata: Readonly<Record<string, unknown>>;
};

export type PurposeConsentFact = {
  readonly state: "granted" | "revoked" | "expired";
  readonly eventId: string;
  readonly source: ConsentEventSource;
  readonly effectiveAt: Date;
  readonly expiresAt: Date | null;
};

/**
 * What the ledger says now, for one organization, recipient and (optionally) purpose. Facts, not
 * a verdict: `granted` is never a claim that the consent is legally sufficient.
 */
export type CurrentConsentState = {
  /** A revocation of everything is in effect: nothing may be sent, whatever the purpose. */
  readonly globallySuppressed: boolean;
  /**
   * A revocation applies to this purpose. For `unknown` purpose, any purpose's revocation counts:
   * a text whose purpose nobody stated could be exactly the kind the recipient refused.
   */
  readonly purposeSuppressed: boolean;
  /** A grant is in effect for this purpose (or in general). Resubscribing (START) is not a grant. */
  readonly granted: boolean;
  readonly grantScope: "purpose" | "all" | null;
  /** The source of the decisive fact, when there is one. */
  readonly source: ConsentEventSource | null;
  /** The event that decided the transport-level (global) state; null when the recipient has none. */
  readonly lastEventId: string | null;
  readonly effectiveAt: Date | null;
  readonly expiresAt: Date | null;
  /**
   * `known`: the decisive fact is one the platform observed (the recipient's own message, their
   * carrier) or a grant the organization recorded with evidence. `unknown`: nothing is recorded,
   * or what is recorded carries no evidence. Suppression is enforced either way.
   */
  readonly certainty: "known" | "unknown";
  /** Every purpose with a fact in effect, for display and policy. */
  readonly purposes: Readonly<Partial<Record<ConsentPurpose, PurposeConsentFact>>>;
};

/** The order facts take effect in: when they apply, then when they were recorded, then id. */
export function effectiveOrder(a: ConsentEvent, b: ConsentEvent): number {
  return a.effectiveAt.getTime() - b.effectiveAt.getTime()
    || a.recordedAt.getTime() - b.recordedAt.getTime()
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The events that still count at `now`: in effect, and not superseded by a later correction. */
export function effectiveEvents(events: readonly ConsentEvent[], now: Date): ConsentEvent[] {
  const superseded = new Set(events.filter((event) => event.kind === "superseded" && event.supersedesEventId)
    .map((event) => event.supersedesEventId!));
  return events
    .filter((event) => event.kind !== "superseded" && !superseded.has(event.id) && event.effectiveAt.getTime() <= now.getTime())
    .sort(effectiveOrder);
}

/** The transport-level (all-purpose) events: what the legacy projection and global suppression follow. */
const GLOBAL_KINDS: ReadonlySet<ConsentEventKind> = new Set(["granted", "imported", "revoked", "resubscribed"]);
const PURPOSE_KINDS: ReadonlySet<ConsentEventKind> = new Set(["granted", "imported", "revoked", "expired"]);

/** The fact that decides global suppression: the latest all-purpose grant, revocation or resubscription. */
export function decisiveGlobalEvent(events: readonly ConsentEvent[], now: Date): ConsentEvent | null {
  return effectiveEvents(events, now).filter((event) => event.purpose === null && GLOBAL_KINDS.has(event.kind)).at(-1) ?? null;
}

function hasEvidence(event: ConsentEvent): boolean {
  return recipientOwned(event.actorType) || (event.evidenceType !== null && event.evidenceReference !== null);
}

function purposeFact(event: ConsentEvent, now: Date): PurposeConsentFact {
  const lapsed = event.expiresAt !== null && event.expiresAt.getTime() <= now.getTime();
  const state = event.kind === "revoked" ? "revoked" : event.kind === "expired" || lapsed ? "expired" : "granted";
  return { state, eventId: event.id, source: event.source, effectiveAt: event.effectiveAt, expiresAt: event.expiresAt };
}

/**
 * The current state, derived from the ledger alone. Deterministic and pure: the database
 * projection (`sms_recipient_consents`) follows the same rule for the global part, and a test
 * holds the two equal.
 */
export function deriveConsentState(
  events: readonly ConsentEvent[],
  input: { purpose?: MessagingPurpose | null | undefined; now: Date },
): CurrentConsentState {
  const now = input.now;
  const effective = effectiveEvents(events, now);
  const global = effective.filter((event) => event.purpose === null && GLOBAL_KINDS.has(event.kind)).at(-1) ?? null;

  const purposes: Partial<Record<ConsentPurpose, PurposeConsentFact>> = {};
  const decisive: Partial<Record<ConsentPurpose, ConsentEvent>> = {};
  for (const event of effective) {
    if (event.purpose === null || !PURPOSE_KINDS.has(event.kind)) continue;
    decisive[event.purpose] = event;
    purposes[event.purpose] = purposeFact(event, now);
  }

  const globallySuppressed = global?.kind === "revoked";
  const asked = input.purpose ?? "unknown";
  const ownFact = asked === "unknown" ? undefined : purposes[asked];
  const ownEvent = asked === "unknown" ? undefined : decisive[asked];
  const purposeSuppressed = asked === "unknown"
    ? Object.values(purposes).some((fact) => fact?.state === "revoked")
    : ownFact?.state === "revoked";

  // A grant for this purpose, else a general grant (purpose null) that nothing narrower overrides.
  const globalGrant = global && (global.kind === "granted" || global.kind === "imported")
    && (global.expiresAt === null || global.expiresAt.getTime() > now.getTime()) ? global : null;
  let granted = false;
  let grantScope: CurrentConsentState["grantScope"] = null;
  let grantEvent: ConsentEvent | null = null;
  if (!globallySuppressed && !purposeSuppressed) {
    if (ownFact?.state === "granted") {
      granted = true; grantScope = "purpose"; grantEvent = ownEvent ?? null;
    } else if (!ownFact && globalGrant) {
      granted = true; grantScope = "all"; grantEvent = globalGrant;
    }
  }

  const decisiveEvent = globallySuppressed ? global
    : purposeSuppressed ? (ownEvent ?? effective.filter((event) => event.purpose !== null && event.kind === "revoked").at(-1) ?? null)
      : grantEvent ?? global;
  const certainty = decisiveEvent && (decisiveEvent.kind === "revoked" ? true : hasEvidence(decisiveEvent)) ? "known" : "unknown";

  return {
    globallySuppressed,
    purposeSuppressed,
    granted,
    grantScope,
    source: decisiveEvent?.source ?? null,
    lastEventId: global?.id ?? null,
    effectiveAt: decisiveEvent?.effectiveAt ?? null,
    expiresAt: grantEvent?.expiresAt ?? null,
    certainty,
    purposes,
  };
}
