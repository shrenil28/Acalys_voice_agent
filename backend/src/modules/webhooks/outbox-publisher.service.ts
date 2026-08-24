import { createHmac, randomBytes } from "node:crypto";
import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { organizations, outboxEvents, webhookDeliveries } from "../../common/db/schema.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { newId } from "../../common/security/ids.js";
import { WEBHOOK_SENDER, type WebhookSender } from "./webhook-sender.js";
import { organizationSigningSecretAad } from "./webhook-signing.js";

function computeBackoffMs(attempt: number): number {
  const baseMs = 2_000;
  const maxMs = 15 * 60_000;
  const bounded = Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(30, attempt - 1)));
  const jitter = bounded * 0.2 * ((Math.random() * 2) - 1);
  return Math.min(maxMs, Math.max(0, Math.round(bounded + jitter)));
}

export type PublisherConfig = {
  pollIntervalMs: number;
  batchSize: number;
  leaseMs: number;
  deliveryTimeoutMs: number;
  maxAttempts: number;
};

export function defaultPublisherConfig(): PublisherConfig {
  return { pollIntervalMs: 2_000, batchSize: 20, leaseMs: 30_000, deliveryTimeoutMs: 10_000, maxAttempts: 8 };
}

type OutboxRow = typeof outboxEvents.$inferSelect;

@Injectable()
export class OutboxPublisherService implements OnModuleDestroy {
  private readonly logger = new Logger(OutboxPublisherService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(WEBHOOK_SENDER) private readonly sender: WebhookSender,
    private readonly config: PublisherConfig = defaultPublisherConfig(),
  ) {}

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    this.stopped = false;
    this.scheduleNext(workerId, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .catch((error) => this.logger.error({ event: "outbox_publisher_tick_failed", component: "outbox_publisher", message: String(error) }))
        .finally(() => this.scheduleNext(workerId, this.config.pollIntervalMs));
    }, delayMs);
  }

  async runOnce(workerId: string): Promise<{ delivered: number; retried: number; deadLettered: number; skipped: number }> {
    await this.recoverExpiredLeases();
    const claimed = await this.claimBatch(workerId);
    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;
    let skipped = 0;
    for (const row of claimed) {
      const outcome = await this.deliverOne(row);
      if (outcome === "delivered") delivered += 1;
      else if (outcome === "retried") retried += 1;
      else if (outcome === "dead_lettered") deadLettered += 1;
      else skipped += 1;
    }
    return { delivered, retried, deadLettered, skipped };
  }

  private async recoverExpiredLeases(): Promise<void> {
    await this.database.db.update(outboxEvents).set({
      state: "pending",
      workerId: null,
      leaseExpiresAt: null,
    }).where(and(eq(outboxEvents.state, "processing"), lte(outboxEvents.leaseExpiresAt, sql`now()`)));
  }

  private async claimBatch(workerId: string): Promise<OutboxRow[]> {
    const rows = await this.database.client`
      WITH claimed AS (
        SELECT id FROM outbox_events
        WHERE state = 'pending' AND available_at <= now()
        ORDER BY available_at ASC, id ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox_events
      SET state = 'processing', worker_id = ${workerId}, lease_expires_at = now() + make_interval(secs => ${this.config.leaseMs / 1000})
      WHERE id IN (SELECT id FROM claimed)
      RETURNING *
    ` as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as string,
      orgId: row.org_id as string,
      eventType: row.event_type as string,
      aggregateType: row.aggregate_type as string,
      aggregateId: row.aggregate_id as string,
      payload: row.payload as Record<string, unknown>,
      state: row.state as OutboxRow["state"],
      attempts: row.attempts as number,
      availableAt: new Date(row.available_at as string),
      publishedAt: row.published_at ? new Date(row.published_at as string) : null,
      lastError: row.last_error as string | null,
      workerId: row.worker_id as string | null,
      leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at as string) : null,
      createdAt: new Date(row.created_at as string),
    }));
  }

  private async deliverOne(row: OutboxRow): Promise<"delivered" | "retried" | "dead_lettered" | "skipped"> {
    const [org] = await this.database.db.select().from(organizations).where(eq(organizations.id, row.orgId)).limit(1);
    if (!org || !org.defaultServerUrl) {
      // Nothing configured to deliver to. Not a failure -- this event was validly processed.
      await this.database.db.update(outboxEvents).set({
        state: "published", publishedAt: new Date(), workerId: null, leaseExpiresAt: null,
      }).where(eq(outboxEvents.id, row.id));
      await this.database.db.insert(webhookDeliveries).values({
        id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
        attempt: row.attempts + 1, outcome: "skipped", reason: "no default_server_url configured for this organization",
      });
      return "skipped";
    }

    const secret = await this.getOrCreateSigningSecret(org.id);
    const body = JSON.stringify({ id: row.id, type: row.eventType, aggregateType: row.aggregateType, aggregateId: row.aggregateId, payload: row.payload, createdAt: row.createdAt.toISOString() });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

    const result = await this.sender.send({
      url: org.defaultServerUrl,
      body,
      headers: {
        "content-type": "application/json",
        "x-acalys-event-id": row.id,
        "x-acalys-timestamp": timestamp,
        "x-acalys-signature": `t=${timestamp},v1=${signature}`,
      },
      timeoutMs: this.config.deliveryTimeoutMs,
    });

    const attemptNumber = row.attempts + 1;

    if (result.outcome === "delivered") {
      await this.database.db.update(outboxEvents).set({
        state: "published", publishedAt: new Date(), lastError: null, workerId: null, leaseExpiresAt: null,
      }).where(eq(outboxEvents.id, row.id));
      await this.database.db.insert(webhookDeliveries).values({
        id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
        url: org.defaultServerUrl, attempt: attemptNumber, outcome: "delivered", statusCode: result.statusCode,
      });
      return "delivered";
    }

    const errorMessage = result.reason.slice(0, 1000);
    await this.database.db.insert(webhookDeliveries).values({
      id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
      url: org.defaultServerUrl, attempt: attemptNumber, outcome: "failed", retryable: result.retryable, reason: errorMessage,
    });

    if (!result.retryable || attemptNumber >= this.config.maxAttempts) {
      await this.database.db.update(outboxEvents).set({
        state: "failed", attempts: attemptNumber, lastError: errorMessage, workerId: null, leaseExpiresAt: null,
      }).where(eq(outboxEvents.id, row.id));
      return "dead_lettered";
    }

    const nextAvailableAt = new Date(Date.now() + computeBackoffMs(attemptNumber));
    await this.database.db.update(outboxEvents).set({
      state: "pending", attempts: attemptNumber, lastError: errorMessage, availableAt: nextAvailableAt, workerId: null, leaseExpiresAt: null,
    }).where(eq(outboxEvents.id, row.id));
    return "retried";
  }

  private async getOrCreateSigningSecret(orgId: string): Promise<string> {
    const [org] = await this.database.db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) throw new Error("organization not found");
    if (org.webhookSigningSecretCiphertext && org.webhookSigningSecretIv && org.webhookSigningSecretTag && org.webhookSigningSecretKeyVersion) {
      return this.encryption.decrypt({
        ciphertext: org.webhookSigningSecretCiphertext,
        iv: org.webhookSigningSecretIv,
        tag: org.webhookSigningSecretTag,
        keyVersion: org.webhookSigningSecretKeyVersion,
      }, organizationSigningSecretAad(orgId));
    }

    const plaintext = randomBytes(32).toString("base64url");
    const encrypted = this.encryption.encrypt(plaintext, organizationSigningSecretAad(orgId));
    await this.database.db.update(organizations).set({
      webhookSigningSecretCiphertext: encrypted.ciphertext,
      webhookSigningSecretIv: encrypted.iv,
      webhookSigningSecretTag: encrypted.tag,
      webhookSigningSecretKeyVersion: encrypted.keyVersion,
    }).where(and(eq(organizations.id, orgId), isNull(organizations.webhookSigningSecretCiphertext)));

    // Re-read rather than trust the locally generated plaintext: a concurrent caller's guarded
    // UPDATE may have won the race and persisted a different secret. Only the persisted value is
    // ever correct to sign with -- returning an unpersisted one would sign with a secret a
    // receiver can never verify against.
    const [refreshed] = await this.database.db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!refreshed?.webhookSigningSecretCiphertext || !refreshed.webhookSigningSecretIv || !refreshed.webhookSigningSecretTag || !refreshed.webhookSigningSecretKeyVersion) {
      throw new Error("organization webhook signing secret was not persisted");
    }
    return this.encryption.decrypt({
      ciphertext: refreshed.webhookSigningSecretCiphertext,
      iv: refreshed.webhookSigningSecretIv,
      tag: refreshed.webhookSigningSecretTag,
      keyVersion: refreshed.webhookSigningSecretKeyVersion,
    }, organizationSigningSecretAad(orgId));
  }
}
