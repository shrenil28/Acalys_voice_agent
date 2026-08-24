import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { auditEvents, organizations, outboxEvents, webhookDeliveries } from "../../common/db/schema.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { organizationSigningSecretAad } from "./webhook-signing.js";
import { webhookUrlDescriptor } from "./webhook-url.js";
import {
  InvalidSubscriptionError,
  availableEventTypes,
  normalizeSubscribedEventTypes,
  sanitizeStoredSubscriptions,
  subscriptionMode,
  type SubscriptionMode,
} from "./webhook-subscription-policy.js";

type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;

export type WebhookDeliveryListItem = {
  id: string;
  outboxEventId: string;
  eventType: string;
  url: string | null;
  attempt: number;
  outcome: WebhookDeliveryRow["outcome"];
  statusCode: number | null;
  retryable: boolean | null;
  /** Stable machine-readable outcome code; `reason` is the human-readable detail. */
  reasonCode: string | null;
  reason: string | null;
  createdAt: string;
  /** True when this attempt came from an operator-requested replay rather than the original delivery. */
  isReplay: boolean;
  /** The replay that produced this attempt, when it is a replay. */
  replayRequestId: string | null;
  /**
   * The event this attempt belongs to. For a replay attempt this is the ORIGINAL event, so
   * every attempt of one logical event groups together regardless of how it was executed.
   */
  eventId: string;
};

function serializeDelivery(
  row: WebhookDeliveryRow,
  replay: { replayOfEventId: string | null; replayRequestId: string | null } = { replayOfEventId: null, replayRequestId: null },
): WebhookDeliveryListItem {
  return {
    id: row.id, outboxEventId: row.outboxEventId, eventType: row.eventType, url: row.url,
    attempt: row.attempt, outcome: row.outcome, statusCode: row.statusCode, retryable: row.retryable,
    reasonCode: row.reasonCode, reason: row.reason, createdAt: row.createdAt.toISOString(),
    isReplay: replay.replayRequestId !== null,
    replayRequestId: replay.replayRequestId,
    eventId: replay.replayOfEventId ?? row.outboxEventId,
  };
}

export type WebhookSettingsView = {
  defaultServerUrl: string;
  hasSigningSecret: boolean;
  subscribedEventTypes: string[];
  /** "all" when the allowlist is empty. Explicit so clients never infer it. */
  subscriptionMode: SubscriptionMode;
  availableEventTypes: ReturnType<typeof availableEventTypes>;
};

type DeliveryCursor = { c: string; i: string };

function encodeCursor(row: WebhookDeliveryRow): string {
  return Buffer.from(JSON.stringify({ c: row.createdAt.toISOString(), i: row.id } satisfies DeliveryCursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): DeliveryCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
  }
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || typeof (parsed as any).c !== "string" || Number.isNaN(Date.parse((parsed as any).c))
    || typeof (parsed as any).i !== "string" || (parsed as any).i.length === 0
  ) {
    throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
  }
  return parsed as DeliveryCursor;
}

@Injectable()
export class WebhookSettingsService {
  constructor(private readonly database: Database, private readonly encryption: EncryptionService) {}

  async getSettings(orgId: string): Promise<WebhookSettingsView> {
    const [org] = await this.database.db.select({
      defaultServerUrl: organizations.defaultServerUrl,
      webhookSigningSecretCiphertext: organizations.webhookSigningSecretCiphertext,
      webhookSubscribedEventTypes: organizations.webhookSubscribedEventTypes,
    }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) throw Errors.notFound("organization");

    const subscribedEventTypes = sanitizeStoredSubscriptions(org.webhookSubscribedEventTypes);
    return {
      defaultServerUrl: org.defaultServerUrl,
      hasSigningSecret: org.webhookSigningSecretCiphertext !== null,
      subscribedEventTypes,
      // Stated explicitly so a client never has to infer that an empty list means "all".
      subscriptionMode: subscriptionMode(subscribedEventTypes),
      // Served from the catalog so the dashboard never hardcodes event types, and so
      // internal events can never appear in the subscription UI.
      availableEventTypes: availableEventTypes(),
    };
  }

  /**
   * Update the destination, the event subscription, or both.
   *
   * Both fields are optional and independently updatable, so an absent field is left
   * untouched rather than reset. The whole change is one transaction with its audit row.
   */
  async updateSettings(
    orgId: string,
    userId: string | undefined,
    input: { defaultServerUrl?: string; subscribedEventTypes?: string[] },
    requestId?: string,
  ): Promise<WebhookSettingsView> {
    // Validate before opening the transaction so a rejected request never takes a row lock.
    let normalizedSubscriptions: string[] | undefined;
    if (input.subscribedEventTypes !== undefined) {
      try {
        normalizedSubscriptions = normalizeSubscribedEventTypes(input.subscribedEventTypes);
      } catch (error) {
        if (error instanceof InvalidSubscriptionError) {
          throw Errors.validation({ subscribedEventTypes: error.message, invalidEventTypes: error.invalidEventTypes });
        }
        throw error;
      }
    }

    await this.database.db.transaction(async (tx) => {
      // Lock and read the prior state so the audit record can show the actual transition
      // rather than only the requested value.
      const [current] = await tx.select({
        defaultServerUrl: organizations.defaultServerUrl,
        webhookSubscribedEventTypes: organizations.webhookSubscribedEventTypes,
      }).from(organizations).where(eq(organizations.id, orgId)).limit(1).for("update");
      if (!current) throw Errors.notFound("organization");

      const [updated] = await tx.update(organizations).set({
        ...(input.defaultServerUrl !== undefined ? { defaultServerUrl: input.defaultServerUrl } : {}),
        ...(normalizedSubscriptions !== undefined ? { webhookSubscribedEventTypes: normalizedSubscriptions } : {}),
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(organizations.id, orgId)).returning({ id: organizations.id });
      if (!updated) throw Errors.notFound("organization");

      const previousSubscriptions = sanitizeStoredSubscriptions(current.webhookSubscribedEventTypes);
      // Changing where events go, or which events go there, is an integration-security
      // change. Record who did it and the exact transition -- never the raw URL, only a
      // non-secret descriptor, matching how this action already audited the destination.
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId ?? null,
        action: "organization.webhook_settings.updated", resourceType: "organization", resourceId: orgId, requestId,
        metadata: {
          ...(input.defaultServerUrl !== undefined
            ? {
                endpoint: input.defaultServerUrl ? webhookUrlDescriptor(input.defaultServerUrl) : null,
                configured: input.defaultServerUrl.length > 0,
                previousEndpoint: current.defaultServerUrl ? webhookUrlDescriptor(current.defaultServerUrl) : null,
              }
            : {}),
          ...(normalizedSubscriptions !== undefined
            ? {
                previousSubscriptionMode: subscriptionMode(previousSubscriptions),
                subscriptionMode: subscriptionMode(normalizedSubscriptions),
                previousSubscribedEventTypes: previousSubscriptions,
                subscribedEventTypes: normalizedSubscriptions,
              }
            : {}),
        },
      });
    });

    return this.getSettings(orgId);
  }

  async rotateSigningSecret(orgId: string, userId: string | undefined, requestId?: string): Promise<{ signingSecret: string }> {
    const plaintext = randomBytes(32).toString("base64url");
    const encrypted = this.encryption.encrypt(plaintext, organizationSigningSecretAad(orgId));
    await this.database.db.transaction(async (tx) => {
      const [updated] = await tx.update(organizations).set({
        webhookSigningSecretCiphertext: encrypted.ciphertext,
        webhookSigningSecretIv: encrypted.iv,
        webhookSigningSecretTag: encrypted.tag,
        webhookSigningSecretKeyVersion: encrypted.keyVersion,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(organizations.id, orgId)).returning({ id: organizations.id });
      if (!updated) throw Errors.notFound("organization");
      // Deliberately no plaintext in this metadata -- rotation is auditable, the secret never is.
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId ?? null,
        action: "organization.webhook_settings.secret_rotated", resourceType: "organization", resourceId: orgId, requestId, metadata: {},
      });
    });
    // One-time disclosure: the receiver needs the material to verify signatures. It is never
    // persisted outside the encrypted organization columns and never returned by GET settings.
    return { signingSecret: plaintext };
  }

  async listDeliveries(orgId: string, query: { cursor?: string; limit: number }): Promise<{ items: WebhookDeliveryListItem[]; nextCursor?: string; totalCount: number }> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    const cursorCondition = cursor
      ? or(
          lt(webhookDeliveries.createdAt, new Date(cursor.c)),
          and(eq(webhookDeliveries.createdAt, new Date(cursor.c)), lt(webhookDeliveries.id, cursor.i)),
        )
      : undefined;

    // One join rather than a per-row lookup: replay provenance lives on the execution row,
    // so an attempt can report the ORIGINAL event it belongs to without denormalizing (and
    // risking drift) into the append-only delivery history.
    const rows = await this.database.db
      .select({ delivery: webhookDeliveries, replayOfEventId: outboxEvents.replayOfEventId, replayRequestId: outboxEvents.replayRequestId })
      .from(webhookDeliveries)
      .innerJoin(outboxEvents, eq(outboxEvents.id, webhookDeliveries.outboxEventId))
      .where(cursorCondition ? and(eq(webhookDeliveries.orgId, orgId), cursorCondition) : eq(webhookDeliveries.orgId, orgId))
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const countRows = await this.database.db.select({ count: sql<number>`count(*)::int` })
      .from(webhookDeliveries).where(eq(webhookDeliveries.orgId, orgId));
    const totalCount = countRows[0]?.count ?? 0;

    return {
      items: page.map((row) => serializeDelivery(row.delivery, row)),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]!.delivery) : undefined,
      totalCount,
    };
  }
}
