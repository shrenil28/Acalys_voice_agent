import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { EMAIL_TRANSPORT, type EmailTransport } from "./email-transport.js";

export type EmailPublisherConfig = {
  pollIntervalMs: number;
  batchSize: number;
  leaseMs: number;
  sendTimeoutMs: number;
  maxAttempts: number;
};

export function defaultEmailPublisherConfig(): EmailPublisherConfig {
  return { pollIntervalMs: 2_000, batchSize: 10, leaseMs: 60_000, sendTimeoutMs: 15_000, maxAttempts: 8 };
}

const WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const REASON_LIMIT = 300;

/** Exponential backoff with jitter, so a mail server coming back does not meet every queued message at once. */
export function emailBackoffMs(attempt: number): number {
  const baseMs = 5_000;
  const maxMs = 30 * 60_000;
  const bounded = Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(20, attempt - 1)));
  const jitter = bounded * 0.2 * ((Math.random() * 2) - 1);
  return Math.min(maxMs, Math.max(0, Math.round(bounded + jitter)));
}

type ClaimedRow = {
  id: string;
  kind: string;
  recipient_email: string;
  subject: string;
  body_text: string | null;
  body_html: string | null;
  attempts: number;
  claim_generation: number;
};

export type EmailPublisherRun = { sent: number; retried: number; deadLettered: number };

/**
 * Production readiness R3, slice 1: delivery.
 *
 * One row is claimed at a time, under a lease, and sent immediately. Claiming a batch up front and sending
 * sequentially would let later leases expire before their send even began, which is how the same message gets
 * delivered twice. Every outcome is written back fenced on `claim_generation`, so a publisher whose lease
 * expired mid-send cannot overwrite the decision of the one that took over.
 *
 * On success the body is cleared: a verification or reset link is a live credential, and the row only needs to
 * keep who it went to, when, and what happened.
 */
@Injectable()
export class EmailOutboxPublisherService implements OnModuleDestroy {
  private readonly logger = new Logger(EmailOutboxPublisherService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly database: Database,
    @Inject(EMAIL_TRANSPORT) private readonly transport: EmailTransport,
    private readonly config: EmailPublisherConfig = defaultEmailPublisherConfig(),
  ) {
    if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 50 || config.pollIntervalMs > 10 * 60_000) throw new Error("email publisher pollIntervalMs must be 50ms-10m");
    if (!Number.isInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 1000) throw new Error("email publisher batchSize must be 1-1000");
    if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) throw new Error("email publisher maxAttempts must be 1-100");
    if (!Number.isFinite(config.leaseMs) || config.leaseMs < 1_000 || config.leaseMs > 10 * 60_000) throw new Error("email publisher leaseMs must be 1s-10m");
    if (!Number.isFinite(config.sendTimeoutMs) || config.sendTimeoutMs < 1_000 || config.sendTimeoutMs > 120_000) throw new Error("email publisher sendTimeoutMs must be 1s-2m");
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

  private validateWorkerId(workerId: string): string {
    if (!WORKER_ID_PATTERN.test(workerId)) throw new Error("email publisher workerId must be 1-128 safe characters");
    return workerId;
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .catch((error) => this.logger.error({
          event: "email_outbox_tick_failed",
          component: "email_outbox_publisher",
          errorName: error instanceof Error ? error.name : typeof error,
        }))
        .finally(() => this.scheduleNext(workerId, this.config.pollIntervalMs));
    }, delayMs);
  }

  async runOnce(workerIdRaw: string): Promise<EmailPublisherRun> {
    const workerId = this.validateWorkerId(workerIdRaw);
    await this.recoverExpiredLeases();

    const run: EmailPublisherRun = { sent: 0, retried: 0, deadLettered: 0 };
    for (let index = 0; index < this.config.batchSize; index += 1) {
      const row = await this.claimOne(workerId);
      if (!row) break;

      const result = await this.transport.send({
        to: row.recipient_email,
        subject: row.subject,
        text: row.body_text ?? "",
        html: row.body_html ?? undefined,
        outboxId: row.id,
      }, this.config.sendTimeoutMs).catch((error: unknown) => ({
        outcome: "failed" as const,
        retryable: true,
        reason: sanitizeDiagnosticMessage(error, { fallback: "email transport threw", limit: REASON_LIMIT }),
      }));

      if (result.outcome === "sent") {
        await this.markSent(row);
        run.sent += 1;
        continue;
      }

      const exhausted = row.attempts >= this.config.maxAttempts;
      if (!result.retryable || exhausted) {
        await this.deadLetter(row, result.reason, exhausted && result.retryable);
        run.deadLettered += 1;
        continue;
      }
      await this.scheduleRetry(row, result.reason);
      run.retried += 1;
    }
    return run;
  }

  /** A publisher that died mid-send leaves a lease behind. Its message is owed a retry, not a dead letter. */
  private async recoverExpiredLeases(): Promise<void> {
    await this.database.db.execute(sql`
      UPDATE transactional_emails
      SET state = 'pending', leased_by = NULL, lease_expires_at = NULL, available_at = now(), updated_at = now()
      WHERE state = 'sending' AND lease_expires_at IS NOT NULL AND lease_expires_at < now()
    `);
  }

  private async claimOne(workerId: string): Promise<ClaimedRow | null> {
    const claimed = await this.database.db.execute(sql`
      UPDATE transactional_emails AS t
      SET state = 'sending',
          attempts = t.attempts + 1,
          claim_generation = t.attempts + 1,
          leased_by = ${workerId},
          lease_expires_at = now() + make_interval(secs => ${this.config.leaseMs / 1000}),
          updated_at = now()
      FROM (
        SELECT id FROM transactional_emails
        WHERE state = 'pending' AND available_at <= now()
        ORDER BY available_at, created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      ) AS next
      WHERE t.id = next.id
      RETURNING t.id, t.kind, t.recipient_email, t.subject, t.body_text, t.body_html, t.attempts, t.claim_generation
    `);
    const rows = claimed as unknown as ClaimedRow[];
    return rows.length > 0 ? rows[0]! : null;
  }

  private async markSent(row: ClaimedRow): Promise<void> {
    // The body is dropped here, not later: it holds the live link this message was created to deliver.
    await this.database.db.execute(sql`
      UPDATE transactional_emails
      SET state = 'sent', sent_at = now(), body_text = NULL, body_html = NULL,
          leased_by = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = now()
      WHERE id = ${row.id} AND state = 'sending' AND claim_generation = ${row.claim_generation}
    `);
    this.logger.log({
      event: "transactional_email_sent",
      component: "email_outbox_publisher",
      outboxId: row.id,
      kind: row.kind,
      attempts: row.attempts,
    });
  }

  private async scheduleRetry(row: ClaimedRow, reason: string): Promise<void> {
    const delayMs = emailBackoffMs(row.attempts);
    await this.database.db.execute(sql`
      UPDATE transactional_emails
      SET state = 'pending', leased_by = NULL, lease_expires_at = NULL,
          available_at = now() + make_interval(secs => ${delayMs / 1000}),
          last_error = ${reason}, updated_at = now()
      WHERE id = ${row.id} AND state = 'sending' AND claim_generation = ${row.claim_generation}
    `);
  }

  private async deadLetter(row: ClaimedRow, reason: string, budgetExhausted: boolean): Promise<void> {
    // The message will never be sent, so its body is cleared for the same reason a delivered one is.
    await this.database.db.execute(sql`
      UPDATE transactional_emails
      SET state = 'failed', leased_by = NULL, lease_expires_at = NULL,
          body_text = NULL, body_html = NULL, last_error = ${reason}, updated_at = now()
      WHERE id = ${row.id} AND state = 'sending' AND claim_generation = ${row.claim_generation}
    `);
    this.logger.warn({
      event: "transactional_email_dead_lettered",
      component: "email_outbox_publisher",
      outboxId: row.id,
      kind: row.kind,
      attempts: row.attempts,
      budgetExhausted,
    });
  }
}
