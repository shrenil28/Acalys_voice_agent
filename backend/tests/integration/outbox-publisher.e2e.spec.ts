import { createHmac } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import { Database } from "../../src/common/db/database.js";
import { outboxEvents } from "../../src/common/db/schema.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { OutboxPublisherService } from "../../src/modules/webhooks/outbox-publisher.service.js";
import type { WebhookDeliveryResult, WebhookSender } from "../../src/modules/webhooks/webhook-sender.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

class FakeWebhookSender implements WebhookSender {
  readonly calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  private readonly scripts = new Map<string, WebhookDeliveryResult[]>();
  private readonly counts = new Map<string, number>();

  script(url: string, results: WebhookDeliveryResult[]): void {
    this.scripts.set(url, results);
    this.counts.set(url, 0);
  }

  async send(input: { url: string; body: string; headers: Record<string, string>; timeoutMs: number }): Promise<WebhookDeliveryResult> {
    this.calls.push({ url: input.url, body: input.body, headers: input.headers });
    const script = this.scripts.get(input.url);
    if (!script) return { outcome: "delivered", statusCode: 200 };
    const count = this.counts.get(input.url) ?? 0;
    this.counts.set(input.url, count + 1);
    return script[Math.min(count, script.length - 1)]!;
  }
}

type Harness = { app: NestFastifyApplication; database: Database; encryption: EncryptionService; sql: Sql };

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  return { app, database: app.get(Database), encryption: app.get(EncryptionService), sql: postgres(url, { max: 5, prepare: false }) };
}

async function closeHarness(harness: Harness | undefined): Promise<void> {
  if (!harness) return;
  await harness.sql.end({ timeout: 2 });
  await harness.app.close();
}

async function createOrg(harness: Harness, suffix: string, defaultServerUrl = ""): Promise<string> {
  const signup = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email: `outbox-${suffix}@example.com`, password: "correct-horse-battery-staple", organizationName: `Outbox ${suffix}` },
  });
  expect(signup.statusCode).toBe(201);
  const orgId = json<any>(signup).organization.id as string;
  if (defaultServerUrl) {
    await harness.sql`UPDATE organizations SET default_server_url = ${defaultServerUrl} WHERE id = ${orgId}`;
  }
  return orgId;
}

async function insertEvent(harness: Harness, orgId: string, id: string): Promise<void> {
  await harness.database.db.insert(outboxEvents).values({
    id, orgId, eventType: "assistant.created", aggregateType: "test", aggregateId: "agg-1", payload: { hello: "world" },
  });
}

describe.sequential("Phase 2 outbox publisher", () => {
  let harness: Harness | undefined;

  afterEach(async () => {
    await closeHarness(harness);
    harness = undefined;
  });

  it("marks an event published without contacting the sender when no server URL is configured", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "no-url");
    await insertEvent(harness, orgId, "evt-1");
    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const result = await publisher.runOnce("worker-1");
    expect(result).toEqual({ delivered: 0, retried: 0, deadLettered: 0, skipped: 1 });
    expect(sender.calls).toHaveLength(0);
    const [row] = await harness.sql<{ state: string }[]>`SELECT state FROM outbox_events WHERE id = ${"evt-1"}`;
    expect(row?.state).toBe("published");
  });

  it("recovers an expired no-destination claim as skipped/published rather than retrying it", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "no-url-expired");
    await insertEvent(harness, orgId, "evt-no-url-expired");
    await harness.sql`
      UPDATE outbox_events
      SET state = 'processing', worker_id = 'crashed-worker', lease_expires_at = clock_timestamp() + interval '50 milliseconds'
      WHERE id = ${"evt-no-url-expired"}
    `;
    await harness.sql`SELECT pg_sleep(0.08)`;

    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);
    const result = await publisher.runOnce("recovery-worker");

    expect(result).toEqual({ delivered: 0, retried: 0, deadLettered: 0, skipped: 0 });
    expect(sender.calls).toHaveLength(0);
    const [event] = await harness.sql<{ state: string; published_at: string | null }[]>`
      SELECT state, published_at FROM outbox_events WHERE id = ${"evt-no-url-expired"}
    `;
    expect(event?.state).toBe("published");
    expect(event?.published_at).not.toBeNull();
    const history = await harness.sql<{ outcome: string; attempt: number }[]>`
      SELECT outcome, attempt FROM webhook_deliveries WHERE outbox_event_id = ${"evt-no-url-expired"}
    `;
    expect(history).toEqual([{ outcome: "skipped", attempt: 1 }]);
  });

  it("delivers with a verifiable HMAC signature and marks the event published", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "happy", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-2");
    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const result = await publisher.runOnce("worker-1");
    expect(result).toEqual({ delivered: 1, retried: 0, deadLettered: 0, skipped: 0 });
    expect(sender.calls).toHaveLength(1);
    const call = sender.calls[0]!;
    expect(call.url).toBe("https://example.com/hooks");
    const [org] = await harness.sql<{ webhook_signing_secret_ciphertext: string; webhook_signing_secret_iv: string; webhook_signing_secret_tag: string; webhook_signing_secret_key_version: number }[]>`
      SELECT webhook_signing_secret_ciphertext, webhook_signing_secret_iv, webhook_signing_secret_tag, webhook_signing_secret_key_version
      FROM organizations WHERE id = ${orgId}
    `;
    expect(org).toBeTruthy();
    const secret = harness.encryption.decrypt({
      ciphertext: org!.webhook_signing_secret_ciphertext,
      iv: org!.webhook_signing_secret_iv,
      tag: org!.webhook_signing_secret_tag,
      keyVersion: org!.webhook_signing_secret_key_version,
    }, `organization_webhook_signing_secret:${orgId}`);
    const [, ts, sig] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(call.headers["x-acalys-signature"]!) ?? [];
    expect(ts).toBeTruthy();
    const expected = createHmac("sha256", secret).update(`${ts}.${call.body}`).digest("hex");
    expect(sig).toBe(expected);

    const [row] = await harness.sql<{ state: string; published_at: string | null }[]>`SELECT state, published_at FROM outbox_events WHERE id = ${"evt-2"}`;
    expect(row?.state).toBe("published");
    expect(row?.published_at).not.toBeNull();
  });

  it("retries a retryable failure with backoff and dead-letters after exhausting attempts", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "retry", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-3");
    const sender = new FakeWebhookSender();
    sender.script("https://example.com/hooks", [{ outcome: "failed", retryable: true, reason: "endpoint responded 503" }]);
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender, {
      pollIntervalMs: 1_000, batchSize: 20, leaseMs: 30_000, deliveryTimeoutMs: 5_000, maxAttempts: 2,
    });

    const first = await publisher.runOnce("worker-1");
    expect(first).toEqual({ delivered: 0, retried: 1, deadLettered: 0, skipped: 0 });
    const [afterFirst] = await harness.sql<{ state: string; attempts: number; available_at: string }[]>`SELECT state, attempts, available_at FROM outbox_events WHERE id = ${"evt-3"}`;
    expect(afterFirst?.state).toBe("pending");
    expect(afterFirst?.attempts).toBe(1);
    expect(new Date(afterFirst!.available_at).getTime()).toBeGreaterThan(Date.now());

    await harness.sql`UPDATE outbox_events SET available_at = now() WHERE id = ${"evt-3"}`;
    const second = await publisher.runOnce("worker-1");
    expect(second).toEqual({ delivered: 0, retried: 0, deadLettered: 1, skipped: 0 });
    const [afterSecond] = await harness.sql<{ state: string; attempts: number; last_error: string }[]>`SELECT state, attempts, last_error FROM outbox_events WHERE id = ${"evt-3"}`;
    expect(afterSecond?.state).toBe("failed");
    expect(afterSecond?.attempts).toBe(2);
    expect(afterSecond?.last_error).toContain("503");
  });

  it("never claims exhausted pending rows that remain beyond the terminalization batch", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "budget-backlog", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-budget-backlog-a");
    await insertEvent(harness, orgId, "evt-budget-backlog-b");
    const sender = new FakeWebhookSender();
    sender.script("https://example.com/hooks", [{ outcome: "failed", retryable: true, reason: "temporary" }]);
    const firstPublisher = new OutboxPublisherService(harness.database, harness.encryption, sender, {
      pollIntervalMs: 1_000, batchSize: 2, leaseMs: 30_000, deliveryTimeoutMs: 5_000, maxAttempts: 8,
    });
    expect(await firstPublisher.runOnce("worker-budget-seed")).toEqual({ delivered: 0, retried: 2, deadLettered: 0, skipped: 0 });
    await harness.sql`UPDATE outbox_events SET available_at = clock_timestamp() WHERE org_id = ${orgId}`;

    const strictPublisher = new OutboxPublisherService(harness.database, harness.encryption, sender, {
      pollIntervalMs: 1_000, batchSize: 1, leaseMs: 30_000, deliveryTimeoutMs: 5_000, maxAttempts: 1,
    });
    expect(await strictPublisher.runOnce("worker-budget-strict")).toEqual({ delivered: 0, retried: 0, deadLettered: 1, skipped: 0 });
    expect(sender.calls).toHaveLength(2);
    const states = await harness.sql<{ state: string; attempts: number }[]>`
      SELECT state, attempts FROM outbox_events WHERE org_id = ${orgId} ORDER BY id
    `;
    expect(states.filter((row) => row.state === "failed")).toHaveLength(1);
    expect(states.filter((row) => row.state === "pending")).toHaveLength(1);
    expect(states.every((row) => row.attempts === 1)).toBe(true);
  });

  it("terminalizes a pending event when a lowered attempt budget is already exhausted without violating history invariants", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "lowered-budget", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-lowered-budget");
    const sender = new FakeWebhookSender();
    sender.script("https://example.com/hooks", [{ outcome: "failed", retryable: true, reason: "endpoint responded 503" }]);

    const firstPublisher = new OutboxPublisherService(harness.database, harness.encryption, sender, {
      pollIntervalMs: 1_000, batchSize: 20, leaseMs: 30_000, deliveryTimeoutMs: 5_000, maxAttempts: 8,
    });
    expect(await firstPublisher.runOnce("worker-budget-a")).toEqual({ delivered: 0, retried: 1, deadLettered: 0, skipped: 0 });

    const strictPublisher = new OutboxPublisherService(harness.database, harness.encryption, sender, {
      pollIntervalMs: 1_000, batchSize: 20, leaseMs: 30_000, deliveryTimeoutMs: 5_000, maxAttempts: 1,
    });
    expect(await strictPublisher.runOnce("worker-budget-b")).toEqual({ delivered: 0, retried: 0, deadLettered: 1, skipped: 0 });

    const [event] = await harness.sql<{ state: string; attempts: number }[]>`
      SELECT state, attempts FROM outbox_events WHERE id = ${"evt-lowered-budget"}
    `;
    expect(event).toEqual({ state: "failed", attempts: 1 });
    const history = await harness.sql<{ attempt: number; outcome: string }[]>`
      SELECT attempt, outcome FROM webhook_deliveries WHERE outbox_event_id = ${"evt-lowered-budget"}
    `;
    expect(history).toEqual([{ attempt: 1, outcome: "failed" }]);
    expect(sender.calls).toHaveLength(1);
  });

  it("dead-letters immediately on a non-retryable failure", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "non-retryable", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-4");
    const sender = new FakeWebhookSender();
    sender.script("https://example.com/hooks", [{ outcome: "failed", retryable: false, reason: "endpoint responded 400" }]);
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const result = await publisher.runOnce("worker-1");
    expect(result).toEqual({ delivered: 0, retried: 0, deadLettered: 1, skipped: 0 });
    const [row] = await harness.sql<{ state: string }[]>`SELECT state FROM outbox_events WHERE id = ${"evt-4"}`;
    expect(row?.state).toBe("failed");
  });

  it("records crashed-worker ambiguity, backs off, then retries under a new ownership generation", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "crash-recovery", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-5");
    await harness.sql`
      UPDATE outbox_events
      SET state = 'processing', worker_id = 'dead-worker', lease_expires_at = clock_timestamp() + interval '50 milliseconds'
      WHERE id = ${"evt-5"}
    `;
    await harness.sql`SELECT pg_sleep(0.08)`;
    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const recovered = await publisher.runOnce("worker-2");
    expect(recovered).toEqual({ delivered: 0, retried: 0, deadLettered: 0, skipped: 0 });
    expect(sender.calls).toHaveLength(0);
    const [afterRecovery] = await harness.sql<{ state: string; attempts: number; claim_generation: number; available_at: string }[]>`
      SELECT state, attempts, claim_generation::int AS claim_generation, available_at::text FROM outbox_events WHERE id = ${"evt-5"}
    `;
    expect(afterRecovery).toMatchObject({ state: "pending", attempts: 1, claim_generation: 1 });
    expect(new Date(afterRecovery!.available_at).getTime()).toBeGreaterThan(Date.now());

    const firstHistory = await harness.sql<{ attempt: number; outcome: string; reason: string }[]>`
      SELECT attempt, outcome, reason FROM webhook_deliveries WHERE outbox_event_id = ${"evt-5"}
    `;
    expect(firstHistory).toHaveLength(1);
    expect(firstHistory[0]).toMatchObject({ attempt: 1, outcome: "failed" });
    expect(firstHistory[0]!.reason).toContain("external outcome is unknown");

    await harness.sql`UPDATE outbox_events SET available_at = clock_timestamp() WHERE id = ${"evt-5"}`;
    const retried = await publisher.runOnce("worker-2");
    expect(retried).toEqual({ delivered: 1, retried: 0, deadLettered: 0, skipped: 0 });
    expect(sender.calls).toHaveLength(1);
    const history = await harness.sql<{ attempt: number; outcome: string }[]>`
      SELECT attempt, outcome FROM webhook_deliveries WHERE outbox_event_id = ${"evt-5"} ORDER BY attempt
    `;
    expect(history).toEqual([{ attempt: 1, outcome: "failed" }, { attempt: 2, outcome: "delivered" }]);
  });

  it("lets two concurrent publisher instances race the same backlog without double-delivery", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "concurrency", "https://example.com/hooks");
    await Promise.all(Array.from({ length: 5 }, (_, index) => insertEvent(harness!, orgId, `evt-race-${index}`)));
    const sender = new FakeWebhookSender();
    const publisherA = new OutboxPublisherService(harness.database, harness.encryption, sender);
    const publisherB = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const [resultA, resultB] = await Promise.all([publisherA.runOnce("worker-a"), publisherB.runOnce("worker-b")]);
    expect(resultA.delivered + resultB.delivered).toBe(5);
    expect(sender.calls).toHaveLength(5);
    const rows = await harness.sql<{ state: string }[]>`SELECT state FROM outbox_events WHERE org_id = ${orgId}`;
    expect(rows.every((row) => row.state === "published")).toBe(true);
  });

  it("rejects a processing row without a lease, and a non-processing row that keeps one", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "invariants");
    await insertEvent(harness, orgId, "evt-inv-1");
    await expect(harness.sql`UPDATE outbox_events SET state = 'processing' WHERE id = ${"evt-inv-1"}`)
      .rejects.toMatchObject({ code: "23514" });
    await harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'w', lease_expires_at = now() + interval '1 minute'
      WHERE id = ${"evt-inv-1"}
    `;
    await expect(harness.sql`UPDATE outbox_events SET state = 'pending' WHERE id = ${"evt-inv-1"}`)
      .rejects.toMatchObject({ code: "23514" });
  });

  it("enforces outbox ownership generation, immutable intent, live claims, and terminality in PostgreSQL", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "core-invariants");
    await insertEvent(harness, orgId, "evt-core-1");

    await expect(harness.sql.begin(async (tx) => {
      await tx`UPDATE outbox_events SET state = 'failed' WHERE id = ${"evt-core-1"}`;
    })).rejects.toMatchObject({ code: "23514", constraint_name: "outbox_events_terminal_history_chk" });

    await expect(harness.sql`UPDATE outbox_events SET payload = '{"forged":true}'::jsonb WHERE id = ${"evt-core-1"}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE outbox_events SET attempts = 7, claim_generation = 7 WHERE id = ${"evt-core-1"}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'stale', lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE id = ${"evt-core-1"}
    `).rejects.toMatchObject({ code: "23514", constraint_name: "outbox_events_initial_lease_future_chk" });

    await harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'worker-a', lease_expires_at = clock_timestamp() + interval '1 minute'
      WHERE id = ${"evt-core-1"}
    `;
    const [claimed] = await harness.sql<{ attempts: number; claim_generation: number }[]>`SELECT attempts, claim_generation::int AS claim_generation FROM outbox_events WHERE id = ${"evt-core-1"}`;
    expect(claimed).toEqual({ attempts: 1, claim_generation: 1 });
    await expect(harness.sql`UPDATE outbox_events SET worker_id = 'worker-b' WHERE id = ${"evt-core-1"}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE outbox_events SET lease_expires_at = clock_timestamp() + interval '1 second' WHERE id = ${"evt-core-1"}`)
      .rejects.toMatchObject({ code: "23514" });

    await expect(harness.sql.begin(async (tx) => {
      await tx`
        UPDATE outbox_events
        SET state = 'pending', worker_id = NULL, lease_expires_at = NULL, available_at = clock_timestamp()
        WHERE id = ${"evt-core-1"}
      `;
    })).rejects.toMatchObject({ code: "23514", constraint_name: "outbox_events_attempt_history_chk" });

    await harness.sql.begin(async (tx) => {
      await tx`
        INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
        VALUES ('whd-core-retry', ${orgId}, ${"evt-core-1"}, 'assistant.created', 'https://example.com/hooks', 1, 'failed', true, 'fixture retry evidence')
      `;
      await tx`
        UPDATE outbox_events
        SET state = 'pending', worker_id = NULL, lease_expires_at = NULL, available_at = clock_timestamp()
        WHERE id = ${"evt-core-1"}
      `;
    });
    await harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'worker-b', lease_expires_at = clock_timestamp() + interval '1 minute'
      WHERE id = ${"evt-core-1"}
    `;
    const stale = await harness.sql<{ id: string }[]>`
      UPDATE outbox_events SET last_error = 'stale-owner-write'
      WHERE id = ${"evt-core-1"} AND state = 'processing' AND worker_id = 'worker-a' AND claim_generation = 1
      RETURNING id
    `;
    expect(stale).toHaveLength(0);
    const [reclaimed] = await harness.sql<{ attempts: number; claim_generation: number; worker_id: string }[]>`SELECT attempts, claim_generation::int AS claim_generation, worker_id FROM outbox_events WHERE id = ${"evt-core-1"}`;
    expect(reclaimed).toEqual({ attempts: 2, claim_generation: 2, worker_id: "worker-b" });

    await expect(harness.sql.begin(async (tx) => {
      await tx`
        UPDATE outbox_events
        SET state = 'published', published_at = clock_timestamp(), worker_id = NULL, lease_expires_at = NULL
        WHERE id = ${"evt-core-1"}
      `;
    })).rejects.toMatchObject({ code: "23514", constraint_name: "outbox_events_attempt_history_chk" });

    await harness.sql.begin(async (tx) => {
      await tx`
        INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, attempt, outcome, reason_code, reason)
        VALUES ('whd-core-terminal', ${orgId}, ${"evt-core-1"}, 'assistant.created', 2, 'skipped', 'no_destination', 'fixture terminal evidence')
      `;
      await tx`
        UPDATE outbox_events
        SET state = 'published', published_at = clock_timestamp(), worker_id = NULL, lease_expires_at = NULL
        WHERE id = ${"evt-core-1"}
      `;
    });
    await expect(harness.sql`UPDATE outbox_events SET last_error = 'rewrite-terminal' WHERE id = ${"evt-core-1"}`)
      .rejects.toMatchObject({ code: "23514" });
  });

  it("binds delivery history to the same tenant/event/generation and rejects duplicate attempt history", async () => {
    harness = await createHarness();
    const orgA = await createOrg(harness, "history-parent-a", "https://example.com/hooks");
    const orgB = await createOrg(harness, "history-parent-b", "https://example.net/hooks");
    await insertEvent(harness, orgA, "evt-history-parent");
    await harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'history-worker', lease_expires_at = clock_timestamp() + interval '1 minute'
      WHERE id = ${"evt-history-parent"}
    `;

    await expect(harness.sql`
      INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
      VALUES ('whd-cross-tenant', ${orgB}, ${"evt-history-parent"}, 'assistant.created', 'https://example.net/hooks', 1, 'failed', true, 'x')
    `).rejects.toMatchObject({ code: "23514", constraint_name: "webhook_deliveries_parent_identity_chk" });

    await harness.sql`
      INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
      VALUES ('whd-valid-once', ${orgA}, ${"evt-history-parent"}, 'assistant.created', 'https://example.com/hooks', 1, 'failed', true, 'legacy recorded failure')
    `;
    await expect(harness.sql`
      INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
      VALUES ('whd-duplicate', ${orgA}, ${"evt-history-parent"}, 'assistant.created', 'https://example.com/hooks', 1, 'failed', true, 'duplicate')
    `).rejects.toMatchObject({ code: "23514", constraint_name: "webhook_deliveries_attempt_unique_chk" });
    await expect(harness.sql`
      INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
      VALUES ('whd-future-attempt', ${orgA}, ${"evt-history-parent"}, 'assistant.created', 'https://example.com/hooks', 2, 'failed', true, 'future')
    `).rejects.toMatchObject({ code: "23514", constraint_name: "webhook_deliveries_attempt_generation_chk" });
  });

  it("repairs a legacy partial-commit failure without creating a second history row for the same attempt", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "legacy-partial", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-legacy-partial");
    await harness.sql`
      UPDATE outbox_events SET state = 'processing', worker_id = 'legacy-worker', lease_expires_at = clock_timestamp() + interval '50 milliseconds'
      WHERE id = ${"evt-legacy-partial"}
    `;
    await harness.sql`
      INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
      VALUES ('whd-legacy-partial', ${orgId}, ${"evt-legacy-partial"}, 'assistant.created', 'https://example.com/hooks', 1, 'failed', true, 'legacy failure')
    `;
    await harness.sql`SELECT pg_sleep(0.08)`;

    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);
    await publisher.runOnce("repair-worker");
    const rows = await harness.sql<{ attempt: number; reason: string }[]>`SELECT attempt, reason FROM webhook_deliveries WHERE outbox_event_id = ${"evt-legacy-partial"}`;
    expect(rows).toEqual([{ attempt: 1, reason: "legacy failure" }]);
    const [event] = await harness.sql<{ state: string; attempts: number }[]>`SELECT state, attempts FROM outbox_events WHERE id = ${"evt-legacy-partial"}`;
    expect(event).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("rejects a partially-set organization webhook signing secret", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "secret-invariants");
    await expect(harness.sql`
      UPDATE organizations SET webhook_signing_secret_ciphertext = 'x' WHERE id = ${orgId}
    `).rejects.toMatchObject({ code: "23514" });
  });
});
