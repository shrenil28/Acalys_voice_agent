import { Injectable } from "@nestjs/common";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { isPostgresCode } from "../../../common/db/postgres-error.js";
import { auditEvents, messagingConsentEvents } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import type { Principal } from "../../../common/http/request-context.js";
import { sha256Hex } from "../../../common/security/hashing.js";
import { newId } from "../../../common/security/ids.js";
import {
  deriveConsentState, recipientOwned, SYSTEM_OBSERVED_SOURCES,
  type ConsentActorType, type ConsentEvent, type ConsentEventKind, type ConsentEventSource, type CurrentConsentState,
} from "./consent-ledger.js";
import type { ConsentPurpose, MessagingPurpose } from "./messaging-purpose.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Reader = Pick<Database["db"], "select" | "execute">;
type Row = typeof messagingConsentEvents.$inferSelect;

export function consentEventOf(row: Row): ConsentEvent {
  return {
    id: row.id,
    orgId: row.orgId,
    recipient: row.recipient,
    channel: "sms",
    purpose: row.purpose as ConsentPurpose | null,
    kind: row.kind as ConsentEventKind,
    source: row.source as ConsentEventSource,
    actorType: row.actorType as ConsentActorType,
    actorId: row.actorId,
    endpointId: row.endpointId,
    campaignId: row.campaignId,
    sourceMessageId: row.sourceMessageId,
    keyword: row.keyword,
    evidenceType: row.evidenceType,
    evidenceReference: row.evidenceReference,
    disclosureVersion: row.disclosureVersion,
    supersedesEventId: row.supersedesEventId,
    occurredAt: row.occurredAt!,
    effectiveAt: row.effectiveAt!,
    expiresAt: row.expiresAt,
    recordedAt: row.recordedAt,
    metadata: row.metadata,
  };
}

/** A consent event as the API returns it: facts and provenance, never message text. */
export function presentConsentEvent(event: ConsentEvent) {
  return {
    id: event.id,
    recipient: event.recipient,
    channel: event.channel,
    purpose: event.purpose,
    event: event.kind,
    source: event.source,
    actorType: event.actorType,
    // Who in the organization recorded it; the recipient and the platform have no actor id.
    actorId: event.actorType === "organization_user" || event.actorType === "organization_api_key" ? event.actorId : null,
    endpointId: event.endpointId,
    sourceMessageId: event.sourceMessageId,
    keyword: event.keyword,
    evidenceType: event.evidenceType,
    evidenceReference: event.evidenceReference,
    disclosureVersion: event.disclosureVersion,
    supersedesEventId: event.supersedesEventId,
    occurredAt: event.occurredAt.toISOString(),
    effectiveAt: event.effectiveAt.toISOString(),
    expiresAt: event.expiresAt?.toISOString() ?? null,
    recordedAt: event.recordedAt.toISOString(),
  };
}

export function presentConsentState(recipient: string, purpose: MessagingPurpose, state: CurrentConsentState) {
  return {
    recipient,
    purpose,
    // The one-word answer the dashboard shows; the facts follow.
    status: state.globallySuppressed || state.purposeSuppressed ? "suppressed" : "active",
    globallySuppressed: state.globallySuppressed,
    purposeSuppressed: state.purposeSuppressed,
    granted: state.granted,
    grantScope: state.grantScope,
    source: state.source,
    lastEventId: state.lastEventId,
    effectiveAt: state.effectiveAt?.toISOString() ?? null,
    expiresAt: state.expiresAt?.toISOString() ?? null,
    certainty: state.certainty,
    purposes: Object.fromEntries(Object.entries(state.purposes).map(([key, fact]) => [key, {
      state: fact!.state, eventId: fact!.eventId, source: fact!.source,
      effectiveAt: fact!.effectiveAt.toISOString(), expiresAt: fact!.expiresAt?.toISOString() ?? null,
    }])),
  };
}

/** A fact the platform itself observed, written in the transaction that observed it. */
export type ObservedConsentFact = {
  readonly orgId: string;
  readonly recipient: string;
  readonly kind: "revoked" | "resubscribed";
  readonly source: "inbound_keyword" | "inbound_free_text" | "provider";
  readonly endpointId: string | null;
  /** The recorded message it came in; null for a text Acalys did not record (to an endpoint that is off). */
  readonly sourceMessageId: string | null;
  /** What makes a replay the same fact: the recorded message, else the provider's own message id. */
  readonly dedupeKey?: string;
  readonly keyword?: string | null;
  readonly metadata?: Record<string, unknown>;
};

/** What an organization may record through the API. */
export type OrganizationConsentInput = {
  readonly event: "granted" | "imported" | "revoked" | "superseded";
  readonly purpose: ConsentPurpose | null;
  readonly source: ConsentEventSource;
  readonly evidenceType?: string | undefined;
  readonly evidenceReference?: string | undefined;
  readonly disclosureVersion?: string | undefined;
  readonly occurredAt?: Date | undefined;
  readonly expiresAt?: Date | undefined;
  readonly supersedesEventId?: string | undefined;
  readonly endpointId?: string | undefined;
};

/**
 * The consent and suppression ledger (SMS phase 2A).
 *
 * Writes facts (append-only; the database projects the all-purpose ones into
 * `sms_recipient_consents` and refuses every other way of writing it) and answers what they add up
 * to now. Per organization and recipient only: no provider, account or sender is part of the key,
 * so none of them can be changed to get around a revocation.
 *
 * Every write about a recipient takes that recipient's lock (the insert trigger takes it too);
 * a send takes it shared before reading, so a STOP and a send are ordered one way or the other,
 * never interleaved.
 */
@Injectable()
export class MessagingConsentService {
  constructor(private readonly database: Database) {}

  /** Hold the recipient's consent lock shared until the transaction ends: no consent write can interleave. */
  async lockRecipientSharedTx(tx: Transaction, orgId: string, recipient: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(messaging_consent_lock_key(${orgId}, ${recipient}))`);
  }

  async eventsTx(db: Reader, orgId: string, recipient: string): Promise<ConsentEvent[]> {
    const rows = await db.select().from(messagingConsentEvents)
      .where(and(eq(messagingConsentEvents.orgId, orgId), eq(messagingConsentEvents.recipient, recipient)));
    return rows.map(consentEventOf);
  }

  /** What the ledger adds up to at the database's own time (never a possibly skewed host clock). */
  async currentStateTx(db: Reader, orgId: string, recipient: string, purpose: MessagingPurpose): Promise<CurrentConsentState> {
    const now = await databaseAuthorityNow(db);
    return deriveConsentState(await this.eventsTx(db, orgId, recipient), { purpose, now });
  }

  async currentState(orgId: string, recipient: string, purpose: MessagingPurpose): Promise<CurrentConsentState> {
    return this.currentStateTx(this.database.db, orgId, recipient, purpose);
  }

  async history(orgId: string, recipient: string, query: { limit: number; after?: string | undefined }) {
    const filters = [eq(messagingConsentEvents.orgId, orgId), eq(messagingConsentEvents.recipient, recipient)];
    if (query.after) {
      const [cursor] = await this.database.db.select({ recordedAt: messagingConsentEvents.recordedAt }).from(messagingConsentEvents)
        .where(and(eq(messagingConsentEvents.orgId, orgId), eq(messagingConsentEvents.id, query.after))).limit(1);
      if (!cursor) throw new ApiError(400, "VALIDATION_ERROR", "Unknown cursor.", { after: "Unknown cursor." });
      filters.push(or(
        lt(messagingConsentEvents.recordedAt, cursor.recordedAt),
        and(eq(messagingConsentEvents.recordedAt, cursor.recordedAt), lt(messagingConsentEvents.id, query.after)),
      )!);
    }
    const rows = await this.database.db.select().from(messagingConsentEvents).where(and(...filters))
      .orderBy(desc(messagingConsentEvents.recordedAt), desc(messagingConsentEvents.id)).limit(query.limit + 1);
    const page = rows.slice(0, query.limit).map(consentEventOf);
    return { items: page.map(presentConsentEvent), nextCursor: rows.length > query.limit ? page.at(-1)!.id : null };
  }

  /**
   * Record what the platform observed: a recipient's STOP/START or plain-words revocation, or a
   * provider refusing a send as unsubscribed. Once per source message (a webhook replay, or a
   * refusal reported twice, records nothing new).
   */
  async recordObservedTx(tx: Transaction, fact: ObservedConsentFact): Promise<void> {
    const actorType: ConsentActorType = fact.source === "provider" ? "provider" : "recipient";
    await tx.insert(messagingConsentEvents).values({
      id: newId("messagingConsentEvent"),
      orgId: fact.orgId,
      recipient: fact.recipient,
      purpose: null,
      kind: fact.kind,
      source: fact.source,
      actorType,
      endpointId: fact.endpointId,
      sourceMessageId: fact.sourceMessageId,
      keyword: fact.keyword ?? null,
      dedupeKey: fact.dedupeKey ?? `${fact.source === "provider" ? "provider" : "inbound"}:${fact.sourceMessageId}`,
      metadata: fact.metadata ?? {},
    }).onConflictDoNothing();
  }

  /**
   * A fact the organization attests to, through the API or dashboard.
   *
   * What it may never do: claim to be the recipient or the platform (those sources are refused),
   * record a grant without naming its evidence, lift a revocation the recipient made themselves
   * (only the recipient can, by texting START), or supersede one of the recipient's own events.
   * Acalys records the claim as the organization's; it never asserts the consent is valid.
   */
  async recordFromOrganization(
    orgId: string,
    recipient: string,
    input: OrganizationConsentInput,
    context: { principal: Principal; requestId: string | null; idempotencyKey: string | null },
  ) {
    if (SYSTEM_OBSERVED_SOURCES.includes(input.source)) {
      throw new ApiError(422, "VALIDATION_ERROR", "Only Acalys records what the recipient or their carrier said.", { source: "Not a source an organization can record." });
    }
    const actorType: ConsentActorType = context.principal.authType === "apiKey" ? "organization_api_key" : "organization_user";
    const dedupeKey = context.idempotencyKey ? `api:${sha256Hex(`consent:${context.idempotencyKey}`)}` : null;
    const requestHash = sha256Hex(JSON.stringify([recipient, input.event, input.purpose, input.source, input.evidenceType ?? null,
      input.evidenceReference ?? null, input.disclosureVersion ?? null, input.occurredAt?.toISOString() ?? null,
      input.expiresAt?.toISOString() ?? null, input.supersedesEventId ?? null, input.endpointId ?? null]));

    return this.database.db.transaction(async (tx) => {
      // Before reading state: no other write about this recipient can land between the check and the insert.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(messaging_consent_lock_key(${orgId}, ${recipient}))`);
      if (dedupeKey) {
        const [existing] = await tx.select().from(messagingConsentEvents)
          .where(and(eq(messagingConsentEvents.orgId, orgId), eq(messagingConsentEvents.dedupeKey, dedupeKey))).limit(1);
        if (existing) {
          if (existing.metadata.requestHash !== requestHash) {
            throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different consent event.");
          }
          return presentConsentEvent(consentEventOf(existing));
        }
      }
      const now = await databaseAuthorityNow(tx);
      const events = await this.eventsTx(tx, orgId, recipient);

      if (input.occurredAt && input.occurredAt.getTime() > now.getTime() + 60_000) {
        throw new ApiError(422, "VALIDATION_ERROR", "occurredAt cannot be in the future.", { occurredAt: "Cannot be in the future." });
      }
      if (input.event === "granted" || input.event === "imported") {
        if (!input.evidenceType || !input.evidenceReference) {
          throw new ApiError(422, "SMS_CONSENT_EVIDENCE_REQUIRED", "A consent grant must name its evidence (evidenceType and evidenceReference).");
        }
        // A grant for every purpose lifts the all-purpose state; never over the recipient's own revocation.
        const global = deriveConsentState(events, { purpose: null, now });
        const decisive = global.lastEventId ? events.find((event) => event.id === global.lastEventId) : undefined;
        if (input.purpose === null && global.globallySuppressed && decisive && recipientOwned(decisive.actorType)) {
          throw new ApiError(409, "SMS_RECIPIENT_REVOCATION_RECIPIENT_OWNED",
            "This recipient opted out themselves; only they can opt back in, by texting START.");
        }
      } else if (input.expiresAt) {
        throw new ApiError(422, "VALIDATION_ERROR", "Only a grant can expire.", { expiresAt: "Only a grant can expire." });
      }
      if (input.event === "superseded") {
        const target = events.find((event) => event.id === input.supersedesEventId);
        if (!target || target.kind === "superseded") throw new ApiError(404, "SMS_CONSENT_EVENT_NOT_FOUND", "No such consent event for this recipient.");
        // Undoing a suppression is the organization's call only when it was the organization's.
        if (recipientOwned(target.actorType) || target.actorType === "system") {
          throw new ApiError(409, "SMS_CONSENT_EVENT_NOT_CORRECTABLE", "Only an event the organization recorded can be corrected.");
        }
      }

      const effective = input.occurredAt && input.event !== "superseded" ? input.occurredAt : null;
      let inserted: Row[];
      try {
        inserted = await tx.insert(messagingConsentEvents).values({
          id: newId("messagingConsentEvent"),
          orgId,
          recipient,
          purpose: input.event === "superseded" ? null : input.purpose,
          kind: input.event,
          source: input.source,
          actorType,
          actorId: context.principal.actorId,
          endpointId: input.endpointId ?? null,
          evidenceType: input.evidenceType ?? null,
          evidenceReference: input.evidenceReference ?? null,
          disclosureVersion: input.disclosureVersion ?? null,
          supersedesEventId: input.event === "superseded" ? input.supersedesEventId! : null,
          // The database clock decides "now"; a stated time is clamped to it, never ahead of it.
          ...(effective ? {
            occurredAt: sql`LEAST(${effective.toISOString()}::timestamptz, clock_timestamp())` as unknown as Date,
            effectiveAt: sql`LEAST(${effective.toISOString()}::timestamptz, clock_timestamp())` as unknown as Date,
          } : {}),
          expiresAt: input.expiresAt ?? null,
          dedupeKey,
          metadata: dedupeKey ? { requestHash } : {},
        }).returning();
      } catch (error) {
        if (isPostgresCode(error, "23514")) {
          throw new ApiError(422, "VALIDATION_ERROR", "This consent event is not consistent with the recipient's history.");
        }
        throw error;
      }
      const event = consentEventOf(inserted[0]!);
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: context.principal.authType === "session" ? "user" : "api_key",
        actorId: context.principal.actorId,
        action: `messaging_consent.${event.kind}`,
        resourceType: "messaging_consent_event",
        resourceId: event.id,
        requestId: context.requestId,
        // No number, no evidence reference: ids and closed codes only.
        metadata: { purpose: event.purpose, source: event.source, supersedesEventId: event.supersedesEventId },
      });
      return presentConsentEvent(event);
    });
  }
}
