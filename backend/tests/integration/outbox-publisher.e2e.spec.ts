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
    id, orgId, eventType: "test.event", aggregateType: "test", aggregateId: "agg-1", payload: { hello: "world" },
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

  it("reclaims a crashed worker's leased-but-undelivered event on the next sweep", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "crash-recovery", "https://example.com/hooks");
    await insertEvent(harness, orgId, "evt-5");
    await harness.sql`
      UPDATE outbox_events
      SET state = 'processing', worker_id = 'dead-worker', lease_expires_at = now() - interval '1 second'
      WHERE id = ${"evt-5"}
    `;
    const sender = new FakeWebhookSender();
    const publisher = new OutboxPublisherService(harness.database, harness.encryption, sender);

    const result = await publisher.runOnce("worker-2");
    expect(result).toEqual({ delivered: 1, retried: 0, deadLettered: 0, skipped: 0 });
    expect(sender.calls).toHaveLength(1);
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

  it("rejects a partially-set organization webhook signing secret", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "secret-invariants");
    await expect(harness.sql`
      UPDATE organizations SET webhook_signing_secret_ciphertext = 'x' WHERE id = ${orgId}
    `).rejects.toMatchObject({ code: "23514" });
  });
});
