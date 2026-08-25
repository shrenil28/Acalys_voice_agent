import { createHmac, randomBytes } from "node:crypto";
import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { assistants, organizations, outboxEvents, webhookDeliveries, webhookReplayRequests } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { WEBHOOK_SENDER, type WebhookDeliveryResult, type WebhookSender } from "./webhook-sender.js";
import { organizationSigningSecretAad } from "./webhook-signing.js";
import { webhookUrlDescriptor } from "./webhook-url.js";
import { resolveDestinationForEvent } from "./webhook-destination-resolver.js";
import {
  WEBHOOK_SKIP_REASONS,
  decideWebhookDelivery,
  sanitizeStoredSubscriptions,
  webhookSkipDetail,
  type WebhookSkipReason,
} from "./webhook-subscription-policy.js";

const WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const STALE_SAFETY_MS = 5_000;
const FAILURE_REASON_LIMIT = 1000;

function computeBackoffMs(attempt: number): number {
  const baseMs = 2_000;
  const maxMs = 15 * 60_000;
  const bounded = Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(30, attempt - 1)));
  const jitter = bounded * 0.2 * ((Math.random() * 2) - 1);
  return Math.min(maxMs, Math.max(0, Math.round(bounded + jitter)));
}

function sanitizeFailureReason(value: unknown, fallback = "webhook delivery failed"): string {
  return sanitizeDiagnosticMessage(value, { fallback, limit: FAILURE_REASON_LIMIT });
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

/** Which configuration layer supplied a delivery's destination, recorded for operators. */
type DestinationProvenance = { source: "assistant" | "organization"; resourceId: string };

function destinationColumns(provenance?: DestinationProvenance) {
  // Records the layer and its resource id only. The URL itself is never stored a second
  // time -- the delivery row already keeps a sanitized origin+path descriptor.
  return provenance
    ? { destinationSource: provenance.source, destinationResourceId: provenance.resourceId }
    : {};
}
type DeliveryOutcome = "delivered" | "retried" | "dead_lettered" | "skipped" | "stale";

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
  ) {
    if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 50 || config.pollIntervalMs > 10 * 60_000) throw new Error("publisher pollIntervalMs must be 50ms-10m");
    if (!Number.isInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 1000) throw new Error("publisher batchSize must be 1-1000");
    if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) throw new Error("publisher maxAttempts must be 1-100");
    if (!Number.isFinite(config.leaseMs) || config.leaseMs < 1_000 || config.leaseMs > 10 * 60_000) throw new Error("publisher leaseMs must be 1s-10m");
    if (!Number.isFinite(config.deliveryTimeoutMs) || config.deliveryTimeoutMs < 1 || config.deliveryTimeoutMs > 5 * 60_000) throw new Error("publisher deliveryTimeoutMs must be 1ms-5m");
  }

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    this.validateWorkerId(workerId);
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
        .catch((error) => this.logger.error({
          event: "outbox_publisher_tick_failed",
          component: "outbox_publisher",
          errorName: error instanceof Error ? error.name : typeof error,
        }))
        .finally(() => this.scheduleNext(workerId, this.config.pollIntervalMs));
    }, delayMs);
  }

  async runOnce(workerIdRaw: string): Promise<{ delivered: number; retried: number; deadLettered: number; skipped: number }> {
    const workerId = this.validateWorkerId(workerIdRaw);
    await this.recoverExpiredLeases();

    let delivered = 0;
    let retried = 0;
    const exhausted = await this.finalizeExhaustedPending();
    let deadLettered = exhausted.deadLettered;
    let skipped = exhausted.skipped;

    // Claim one row immediately before processing it. Claiming a whole batch up front while
    // sending sequentially lets later leases expire before their network call even begins.
    for (let index = 0; index < this.config.batchSize; index += 1) {
      const row = await this.claimOne(workerId);
      if (!row) break;
      const outcome = await this.deliverOne(row).catch(async (error): Promise<DeliveryOutcome> => {
        const reason = `internal webhook delivery failure (${error instanceof Error ? error.name : typeof error})`;
        const [org] = await this.database.db.select({
          webhookSubscribedEventTypes: organizations.webhookSubscribedEventTypes,
        }).from(organizations).where(eq(organizations.id, row.orgId)).limit(1);
        if (!org) return "stale";
        // Re-decide through the same resolver and evaluator rather than looking at the
        // organization destination alone. Recording an undeliverable event as a failed
        // request would both misreport an HTTP attempt that never happened and schedule
        // retries for something that must never ship.
        const destination = await resolveDestinationForEvent(this.database.db, {
          orgId: row.orgId,
          eventType: row.eventType,
          routingAssistantId: row.routingAssistantId,
        });
        const decision = decideWebhookDelivery({
          eventType: row.eventType,
          destinationUrl: destination.kind === "resolved" ? destination.url : null,
          subscribedEventTypes: sanitizeStoredSubscriptions(org.webhookSubscribedEventTypes),
        });
        if (decision.action === "defer") return this.finalizeFailure(row, undefined, true, decision.detail, decision.reason);
        if (decision.action === "skip") return this.finalizeSkipped(row, decision.reason, decision.detail);
        if (destination.kind !== "resolved") {
          return this.finalizeSkipped(row, WEBHOOK_SKIP_REASONS.noDestination, webhookSkipDetail(WEBHOOK_SKIP_REASONS.noDestination));
        }
        return this.finalizeFailure(row, destination.url, true, reason, undefined, {
          source: destination.source, resourceId: destination.sourceResourceId,
        });
      });
      if (outcome === "delivered") delivered += 1;
      else if (outcome === "retried") retried += 1;
      else if (outcome === "dead_lettered") deadLettered += 1;
      else if (outcome === "skipped") skipped += 1;
      // A stale completion is intentionally not counted as the successor owns final state.
    }

    return { delivered, retried, deadLettered, skipped };
  }

  private async finalizeExhaustedPending(): Promise<{ deadLettered: number; skipped: number }> {
    const reason = "webhook delivery attempt budget exhausted before claim";
    return this.database.db.transaction(async (tx) => {
      const candidates = await tx.execute(sql`
        SELECT o.id, o.org_id, o.event_type, o.attempts, o.claim_generation,
               COALESCE(NULLIF(a.platform_webhook_url, ''), org.default_server_url) AS default_server_url
        FROM outbox_events o
        LEFT JOIN organizations org ON org.id = o.org_id
        LEFT JOIN assistants a
          ON a.id = o.routing_assistant_id AND a.deleted_at IS NULL
        WHERE o.state = 'pending' AND o.attempts >= ${this.config.maxAttempts}
        ORDER BY o.available_at ASC, o.id ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE OF o SKIP LOCKED
      `);

      let deadLettered = 0;
      let skipped = 0;
      for (const raw of candidates as unknown as Array<Record<string, unknown>>) {
        const id = String(raw.id);
        const orgId = String(raw.org_id);
        const eventType = String(raw.event_type);
        const attempt = Number(raw.attempts);
        const generation = Number(raw.claim_generation);
        if (!Number.isSafeInteger(attempt) || attempt < 1 || generation !== attempt) {
          throw new Error("Exhausted outbox event has an invalid ownership generation.");
        }

        const configuredUrl = typeof raw.default_server_url === "string" && raw.default_server_url.length > 0
          ? raw.default_server_url
          : undefined;
        const [recorded] = await tx.select().from(webhookDeliveries).where(and(
          eq(webhookDeliveries.outboxEventId, id),
          eq(webhookDeliveries.attempt, attempt),
        )).orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)).limit(1);

        // A legacy partial commit may already prove a definitive outcome for this attempt.
        // Preserve that evidence rather than fabricating a second row.
        if (recorded?.outcome === "delivered" || recorded?.outcome === "skipped") {
          const [updated] = await tx.update(outboxEvents).set({
            state: "published",
            publishedAt: recorded.createdAt,
            lastError: null,
            workerId: null,
            leaseExpiresAt: null,
          }).where(and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.state, "pending"),
            eq(outboxEvents.claimGeneration, generation),
          )).returning({ id: outboxEvents.id });
          if (updated) skipped += 1;
          continue;
        }

        const terminalReason = recorded
          ? sanitizeFailureReason(recorded.reason, reason)
          : reason;
        if (!recorded) {
          await tx.insert(webhookDeliveries).values({
            id: newId("webhookDelivery"),
            orgId,
            outboxEventId: id,
            eventType,
            url: configuredUrl ? webhookUrlDescriptor(configuredUrl) : null,
            attempt,
            outcome: configuredUrl ? "failed" : "skipped",
            retryable: configuredUrl ? false : null,
            // A skipped row must always carry a machine-readable code. Reaching here with no
            // destination means the event was never attempted for that reason.
            reasonCode: configuredUrl ? null : WEBHOOK_SKIP_REASONS.noDestination,
            reason: terminalReason,
          });
          if (!configuredUrl) {
            const [updated] = await tx.update(outboxEvents).set({
              state: "published",
              publishedAt: sql`clock_timestamp()`,
              lastError: null,
              workerId: null,
              leaseExpiresAt: null,
            }).where(and(
              eq(outboxEvents.id, id),
              eq(outboxEvents.state, "pending"),
              eq(outboxEvents.claimGeneration, generation),
            )).returning({ id: outboxEvents.id });
            if (updated) skipped += 1;
            continue;
          }
        }

        const [updated] = await tx.update(outboxEvents).set({
          state: "failed",
          lastError: terminalReason,
          workerId: null,
          leaseExpiresAt: null,
        }).where(and(
          eq(outboxEvents.id, id),
          eq(outboxEvents.state, "pending"),
          eq(outboxEvents.claimGeneration, generation),
        )).returning({ id: outboxEvents.id });
        if (updated) deadLettered += 1;
      }
      return { deadLettered, skipped };
    });
  }

  private async recoverExpiredLeases(): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const candidates = await tx.execute(sql`
        SELECT o.id, o.org_id, o.event_type, o.attempts, o.claim_generation,
               COALESCE(NULLIF(a.platform_webhook_url, ''), org.default_server_url) AS default_server_url
        FROM outbox_events o
        LEFT JOIN organizations org ON org.id = o.org_id
        LEFT JOIN assistants a
          ON a.id = o.routing_assistant_id AND a.deleted_at IS NULL
        WHERE o.state = 'processing' AND o.lease_expires_at <= clock_timestamp()
        ORDER BY o.lease_expires_at ASC, o.id ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE OF o SKIP LOCKED
      `);
      if (candidates.length === 0) return;
      const authorityNow = await databaseAuthorityNow(tx);

      for (const raw of candidates as unknown as Array<Record<string, unknown>>) {
        const id = String(raw.id);
        const orgId = String(raw.org_id);
        const eventType = String(raw.event_type);
        const attempt = Number(raw.attempts);
        const generation = Number(raw.claim_generation);
        const configuredUrl = typeof raw.default_server_url === "string" && raw.default_server_url.length > 0
          ? raw.default_server_url
          : undefined;

        // Upgrade repair: the pre-fencing publisher wrote failed delivery history before it
        // updated outbox state. A crash between those statements leaves a processing row whose
        // definitive attempt is already recorded. Reuse that evidence instead of fabricating a
        // second history row for the same attempt. Fresh fenced publishers cannot create this
        // shape because state + history commit atomically.
        const [recorded] = await tx.select().from(webhookDeliveries).where(and(
          eq(webhookDeliveries.outboxEventId, id),
          eq(webhookDeliveries.attempt, attempt),
        )).orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)).limit(1);
        if (recorded) {
          if (recorded.outcome === "delivered" || recorded.outcome === "skipped") {
            await tx.update(outboxEvents).set({
              state: "published",
              publishedAt: recorded.createdAt,
              lastError: null,
              workerId: null,
              leaseExpiresAt: null,
            }).where(and(
              eq(outboxEvents.id, id),
              eq(outboxEvents.state, "processing"),
              eq(outboxEvents.claimGeneration, generation),
            ));
            continue;
          }

          const recordedReason = sanitizeFailureReason(recorded.reason, "recorded webhook delivery failed");
          const deadLetter = recorded.retryable === false || attempt >= this.config.maxAttempts;
          await tx.update(outboxEvents).set(deadLetter ? {
            state: "failed" as const,
            lastError: recordedReason,
            workerId: null,
            leaseExpiresAt: null,
          } : {
            state: "pending" as const,
            lastError: recordedReason,
            availableAt: new Date(authorityNow.getTime() + computeBackoffMs(attempt)),
            workerId: null,
            leaseExpiresAt: null,
          }).where(and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.state, "processing"),
            eq(outboxEvents.claimGeneration, generation),
          ));
          continue;
        }

        const reason = "worker lease expired before delivery completion; external outcome is unknown";
        await tx.insert(webhookDeliveries).values({
          id: newId("webhookDelivery"),
          orgId,
          outboxEventId: id,
          eventType,
          url: configuredUrl ? webhookUrlDescriptor(configuredUrl) : null,
          attempt,
          outcome: configuredUrl ? "failed" : "skipped",
          retryable: configuredUrl ? true : null,
          reasonCode: configuredUrl ? null : WEBHOOK_SKIP_REASONS.noDestination,
          reason: configuredUrl ? reason : "worker lease expired before no-destination processing completed",
        });

        if (!configuredUrl) {
          await tx.update(outboxEvents).set({
            state: "published",
            publishedAt: authorityNow,
            lastError: null,
            workerId: null,
            leaseExpiresAt: null,
          }).where(and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.state, "processing"),
            eq(outboxEvents.claimGeneration, generation),
          ));
          continue;
        }

        if (attempt >= this.config.maxAttempts) {
          await tx.update(outboxEvents).set({
            state: "failed",
            lastError: reason,
            workerId: null,
            leaseExpiresAt: null,
          }).where(and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.state, "processing"),
            eq(outboxEvents.claimGeneration, generation),
          ));
        } else {
          await tx.update(outboxEvents).set({
            state: "pending",
            lastError: reason,
            availableAt: new Date(authorityNow.getTime() + computeBackoffMs(attempt)),
            workerId: null,
            leaseExpiresAt: null,
          }).where(and(
            eq(outboxEvents.id, id),
            eq(outboxEvents.state, "processing"),
            eq(outboxEvents.claimGeneration, generation),
          ));
        }
      }
    });
  }

  private async claimOne(workerId: string): Promise<OutboxRow | null> {
    const leaseSeconds = this.config.leaseMs / 1000;
    const rows = await this.database.client`
      WITH claimed AS (
        SELECT id
        FROM outbox_events
        WHERE state = 'pending' AND available_at <= clock_timestamp() AND attempts < ${this.config.maxAttempts}
        ORDER BY available_at ASC, id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox_events o
      SET state = 'processing',
          worker_id = ${workerId},
          lease_expires_at = clock_timestamp() + make_interval(secs => ${leaseSeconds})
      FROM claimed
      WHERE o.id = claimed.id
      RETURNING o.*
    ` as unknown as Array<Record<string, unknown>>;
    const row = rows[0];
    return row ? this.deserializeOutboxRow(row) : null;
  }

  private deserializeOutboxRow(row: Record<string, unknown>): OutboxRow {
    return {
      id: row.id as string,
      orgId: row.org_id as string,
      eventType: row.event_type as string,
      aggregateType: row.aggregate_type as string,
      aggregateId: row.aggregate_id as string,
      payload: row.payload as Record<string, unknown>,
      state: row.state as OutboxRow["state"],
      attempts: Number(row.attempts),
      claimGeneration: Number(row.claim_generation),
      availableAt: new Date(row.available_at as string),
      publishedAt: row.published_at ? new Date(row.published_at as string) : null,
      lastError: row.last_error as string | null,
      workerId: row.worker_id as string | null,
      leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at as string) : null,
      createdAt: new Date(row.created_at as string),
      routingAssistantId: (row.routing_assistant_id as string | null) ?? null,
      replayOfEventId: (row.replay_of_event_id as string | null) ?? null,
      replayRequestId: (row.replay_request_id as string | null) ?? null,
    };
  }

  private async renewForDelivery(row: OutboxRow): Promise<Date | null> {
    return this.database.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(outboxEvents).where(and(
        eq(outboxEvents.id, row.id),
        eq(outboxEvents.state, "processing"),
        eq(outboxEvents.workerId, row.workerId!),
        eq(outboxEvents.claimGeneration, row.claimGeneration),
      )).limit(1).for("update");
      if (!locked?.leaseExpiresAt) return null;
      const authorityNow = await databaseAuthorityNow(tx);
      if (locked.leaseExpiresAt <= authorityNow) return null;

      const minimumCoverageMs = Math.max(this.config.leaseMs, this.config.deliveryTimeoutMs + STALE_SAFETY_MS);
      const desired = new Date(authorityNow.getTime() + minimumCoverageMs);
      if (desired > locked.leaseExpiresAt) {
        await tx.update(outboxEvents).set({ leaseExpiresAt: desired }).where(and(
          eq(outboxEvents.id, row.id),
          eq(outboxEvents.state, "processing"),
          eq(outboxEvents.workerId, row.workerId!),
          eq(outboxEvents.claimGeneration, row.claimGeneration),
        ));
      }
      return authorityNow;
    });
  }

  private async deliverOne(row: OutboxRow): Promise<DeliveryOutcome> {
    const [org] = await this.database.db.select().from(organizations).where(eq(organizations.id, row.orgId)).limit(1);
    if (!org) return "stale";

    // Destination and subscription are both resolved from CURRENT configuration at the point
    // this attempt is prepared, before any network call and without holding a transaction
    // across it. A concurrent Assistant/organization change therefore applies from the next
    // attempt onward rather than mid-flight.
    const destination = await resolveDestinationForEvent(this.database.db, {
      orgId: row.orgId,
      eventType: row.eventType,
      routingAssistantId: row.routingAssistantId,
    });
    const destinationUrl = destination.kind === "resolved" ? destination.url : null;

    // The destination layer never bypasses visibility or subscription filtering: an
    // Assistant override changes WHERE a deliverable event goes, never WHETHER it goes.
    const decision = decideWebhookDelivery({
      eventType: row.eventType,
      destinationUrl,
      subscribedEventTypes: sanitizeStoredSubscriptions(org.webhookSubscribedEventTypes),
    });
    if (decision.action === "defer") {
      // Retryable and never terminal: a newer worker may recognize this type. The existing
      // attempt budget still dead-letters a genuinely corrupt row, which is visible, rather
      // than silently marking it handled.
      return this.finalizeFailure(row, undefined, true, decision.detail, decision.reason);
    }
    if (decision.action === "skip") {
      return this.finalizeSkipped(row, decision.reason, decision.detail);
    }
    if (destination.kind !== "resolved") return this.finalizeSkipped(row, WEBHOOK_SKIP_REASONS.noDestination, webhookSkipDetail(WEBHOOK_SKIP_REASONS.noDestination));

    const secret = await this.getOrCreateSigningSecret(org.id);
    const authorityNow = await this.renewForDelivery(row);
    if (!authorityNow) return "stale";

    // A replay re-sends the SAME logical event, so the envelope reports the ORIGINAL event
    // id and occurrence time, not the execution row's. Receivers that deduplicate on event
    // id therefore treat it as the same event -- which it is -- while the replay headers
    // below still let a receiver recognize a deliberate re-delivery.
    const logicalEventId = row.replayOfEventId ?? row.id;
    const body = JSON.stringify({
      id: logicalEventId,
      type: row.eventType,
      aggregateType: row.aggregateType,
      aggregateId: row.aggregateId,
      payload: row.payload,
      createdAt: row.createdAt.toISOString(),
    });
    const timestamp = Math.floor(authorityNow.getTime() / 1000).toString();
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

    let result: WebhookDeliveryResult;
    try {
      result = await this.sender.send({
        url: destination.url,
        body,
        headers: {
          "content-type": "application/json",
          "x-acalys-event-id": logicalEventId,
          "x-acalys-timestamp": timestamp,
          "x-acalys-signature": `t=${timestamp},v1=${signature}`,
          // Present only on a replay, so a receiver can distinguish a deliberate
          // re-delivery from the original without changing the event's identity.
          ...(row.replayRequestId ? { "x-acalys-replay-id": row.replayRequestId } : {}),
        },
        timeoutMs: this.config.deliveryTimeoutMs,
      });
    } catch (error) {
      // A thrown transport exception may occur after the peer received bytes. Treat it as
      // retryable/ambiguous without persisting the raw exception text.
      return this.finalizeFailure(
        row,
        destination.url,
        true,
        `webhook transport returned no definitive result (${error instanceof Error ? error.name : typeof error})`,
        undefined,
        { source: destination.source, resourceId: destination.sourceResourceId },
      );
    }

    const provenance = { source: destination.source, resourceId: destination.sourceResourceId };
    if (result.outcome === "delivered") {
      return this.finalizeDelivered(row, destination.url, result.statusCode, provenance);
    }
    return this.finalizeFailure(row, destination.url, result.retryable, result.reason, undefined, provenance);
  }

  /**
   * Terminalize an event that will never be attempted over the network.
   *
   * The reason is a machine-readable code so delivery replay can apply a precise policy
   * later instead of reverse-engineering prose. It is recorded as a `skipped` outcome --
   * never as a failed request -- because no HTTP attempt occurred.
   */

  /**
   * Advance the linked replay request in the SAME transaction that terminalizes its
   * execution row, so the operator-facing record can never drift from what actually
   * happened. A no-op for ordinary (non-replay) events.
   *
   * Guarded by the current state so a stale writer cannot reopen a terminal request; the
   * database lifecycle trigger is the second line of defence.
   */
  private async settleReplayRequestTx(
    tx: any,
    row: OutboxRow,
    state: "succeeded" | "failed" | "skipped",
    resultCode: string | null,
    resultDetail: string | null,
    authorityNow: Date,
  ): Promise<void> {
    if (!row.replayRequestId) return;
    await tx.update(webhookReplayRequests).set({
      state,
      resultCode,
      resultDetail,
      startedAt: sql`COALESCE(${webhookReplayRequests.startedAt}, clock_timestamp())`,
      completedAt: authorityNow,
    }).where(and(
      eq(webhookReplayRequests.id, row.replayRequestId),
      inArray(webhookReplayRequests.state, ["pending", "processing"]),
    ));
  }


  /** Record that a replay has begun executing, without settling it. */
  private async markReplayProcessingTx(tx: any, row: OutboxRow, authorityNow: Date): Promise<void> {
    if (!row.replayRequestId) return;
    await tx.update(webhookReplayRequests).set({
      state: "processing",
      startedAt: sql`COALESCE(${webhookReplayRequests.startedAt}, clock_timestamp())`,
    }).where(and(
      eq(webhookReplayRequests.id, row.replayRequestId),
      eq(webhookReplayRequests.state, "pending"),
    ));
  }

  private async finalizeSkipped(
    row: OutboxRow,
    reason: WebhookSkipReason = WEBHOOK_SKIP_REASONS.noDestination,
    detail: string = webhookSkipDetail(WEBHOOK_SKIP_REASONS.noDestination),
  ): Promise<DeliveryOutcome> {
    return this.database.db.transaction(async (tx) => {
      const authorityNow = await databaseAuthorityNow(tx);
      const [updated] = await tx.update(outboxEvents).set({
        state: "published",
        publishedAt: authorityNow,
        lastError: null,
        workerId: null,
        leaseExpiresAt: null,
      }).where(this.ownershipWhere(row)).returning({ id: outboxEvents.id });
      if (!updated) return "stale";

      await tx.insert(webhookDeliveries).values({
        id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
        attempt: row.attempts, outcome: "skipped", reasonCode: reason, reason: detail,
      });
      await this.settleReplayRequestTx(tx, row, "skipped", reason, detail, authorityNow);
      return "skipped";
    });
  }

  private async finalizeDelivered(
    row: OutboxRow,
    url: string,
    statusCode: number,
    provenance?: DestinationProvenance,
  ): Promise<DeliveryOutcome> {
    return this.database.db.transaction(async (tx) => {
      const authorityNow = await databaseAuthorityNow(tx);
      const [updated] = await tx.update(outboxEvents).set({
        state: "published",
        publishedAt: authorityNow,
        lastError: null,
        workerId: null,
        leaseExpiresAt: null,
      }).where(this.ownershipWhere(row)).returning({ id: outboxEvents.id });

      if (!updated) return "stale";
      await tx.insert(webhookDeliveries).values({
        id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
        url: webhookUrlDescriptor(url), attempt: row.attempts, outcome: "delivered", statusCode,
        ...destinationColumns(provenance),
      });
      await this.settleReplayRequestTx(tx, row, "succeeded", "delivered", `endpoint responded ${statusCode}`, authorityNow);
      return "delivered";
    });
  }

  /**
   * Record a non-terminal (or budget-exhausted) outcome for the current attempt.
   *
   * With no `url` no HTTP request was made, so history records `skipped` and must carry a
   * machine-readable code. The outbox state -- pending vs failed -- is what distinguishes
   * "will be retried" from "terminal", not the history outcome.
   */
  private async finalizeFailure(
    row: OutboxRow,
    url: string | undefined,
    retryable: boolean,
    rawReason: unknown,
    nonAttemptReasonCode: WebhookSkipReason = WEBHOOK_SKIP_REASONS.noDestination,
    provenance?: DestinationProvenance,
  ): Promise<DeliveryOutcome> {
    const reason = sanitizeFailureReason(rawReason);
    return this.database.db.transaction(async (tx) => {
      const authorityNow = await databaseAuthorityNow(tx);
      const deadLetter = !retryable || row.attempts >= this.config.maxAttempts;
      const [updated] = await tx.update(outboxEvents).set(deadLetter ? {
        state: "failed" as const,
        lastError: reason,
        workerId: null,
        leaseExpiresAt: null,
      } : {
        state: "pending" as const,
        lastError: reason,
        availableAt: new Date(authorityNow.getTime() + computeBackoffMs(row.attempts)),
        workerId: null,
        leaseExpiresAt: null,
      }).where(this.ownershipWhere(row)).returning({ id: outboxEvents.id });
      if (!updated) return "stale";

      await tx.insert(webhookDeliveries).values({
        id: newId("webhookDelivery"), orgId: row.orgId, outboxEventId: row.id, eventType: row.eventType,
        url: url ? webhookUrlDescriptor(url) : null,
        attempt: row.attempts,
        outcome: url ? "failed" : "skipped",
        retryable: url ? retryable : null,
        reasonCode: url ? null : nonAttemptReasonCode,
        reason,
        ...destinationColumns(provenance),
      });
      // Only a terminal outcome settles the replay: a retryable attempt leaves the request
      // in flight so the operator sees it is still being worked, not that it failed.
      if (deadLetter) {
        await this.settleReplayRequestTx(tx, row, url ? "failed" : "skipped", url ? "delivery_failed" : nonAttemptReasonCode, reason, authorityNow);
      } else {
        await this.markReplayProcessingTx(tx, row, authorityNow);
      }
      return deadLetter ? "dead_lettered" : "retried";
    });
  }

  private ownershipWhere(row: OutboxRow) {
    return and(
      eq(outboxEvents.id, row.id),
      eq(outboxEvents.state, "processing"),
      eq(outboxEvents.workerId, row.workerId!),
      eq(outboxEvents.claimGeneration, row.claimGeneration),
      sql`${outboxEvents.leaseExpiresAt} > clock_timestamp()`,
    );
  }

  private async getOrCreateSigningSecret(orgId: string): Promise<string> {
    return this.database.db.transaction(async (tx) => {
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).limit(1).for("update");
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
      await tx.update(organizations).set({
        webhookSigningSecretCiphertext: encrypted.ciphertext,
        webhookSigningSecretIv: encrypted.iv,
        webhookSigningSecretTag: encrypted.tag,
        webhookSigningSecretKeyVersion: encrypted.keyVersion,
      }).where(and(eq(organizations.id, orgId), isNull(organizations.webhookSigningSecretCiphertext)));
      return plaintext;
    });
  }

  private validateWorkerId(value: string): string {
    const workerId = typeof value === "string" ? value.trim() : "";
    if (!WORKER_ID_PATTERN.test(workerId)) throw new Error("outbox workerId is invalid");
    return workerId;
  }
}
