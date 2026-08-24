import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { auditEvents, organizations, webhookDeliveries } from "../../common/db/schema.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { organizationSigningSecretAad } from "./webhook-signing.js";
import { webhookUrlDescriptor } from "./webhook-url.js";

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
  reason: string | null;
  createdAt: string;
};

function serializeDelivery(row: WebhookDeliveryRow): WebhookDeliveryListItem {
  return {
    id: row.id, outboxEventId: row.outboxEventId, eventType: row.eventType, url: row.url,
    attempt: row.attempt, outcome: row.outcome, statusCode: row.statusCode, retryable: row.retryable,
    reason: row.reason, createdAt: row.createdAt.toISOString(),
  };
}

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

  async getSettings(orgId: string): Promise<{ defaultServerUrl: string; hasSigningSecret: boolean }> {
    const [org] = await this.database.db.select({
      defaultServerUrl: organizations.defaultServerUrl,
      webhookSigningSecretCiphertext: organizations.webhookSigningSecretCiphertext,
    }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) throw Errors.notFound("organization");
    return { defaultServerUrl: org.defaultServerUrl, hasSigningSecret: org.webhookSigningSecretCiphertext !== null };
  }

  async updateDefaultServerUrl(orgId: string, userId: string | undefined, defaultServerUrl: string, requestId?: string): Promise<{ defaultServerUrl: string }> {
    await this.database.db.transaction(async (tx) => {
      const [updated] = await tx.update(organizations).set({ defaultServerUrl, updatedAt: sql`clock_timestamp()` })
        .where(eq(organizations.id, orgId)).returning({ id: organizations.id });
      if (!updated) throw Errors.notFound("organization");
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId ?? null,
        action: "organization.webhook_settings.updated", resourceType: "organization", resourceId: orgId, requestId,
        metadata: { endpoint: defaultServerUrl ? webhookUrlDescriptor(defaultServerUrl) : null, configured: defaultServerUrl.length > 0 },
      });
    });
    return { defaultServerUrl };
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

    const rows = await this.database.db.select().from(webhookDeliveries)
      .where(cursorCondition ? and(eq(webhookDeliveries.orgId, orgId), cursorCondition) : eq(webhookDeliveries.orgId, orgId))
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const countRows = await this.database.db.select({ count: sql<number>`count(*)::int` })
      .from(webhookDeliveries).where(eq(webhookDeliveries.orgId, orgId));
    const totalCount = countRows[0]?.count ?? 0;

    return {
      items: page.map(serializeDelivery),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]!) : undefined,
      totalCount,
    };
  }
}
