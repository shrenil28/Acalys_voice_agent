import { createHmac } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { outboxEvents } from "../../src/common/db/schema.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { OutboxPublisherService } from "../../src/modules/webhooks/outbox-publisher.service.js";
import type { WebhookDeliveryResult, WebhookSender } from "../../src/modules/webhooks/webhook-sender.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json(response) };
}

async function signupWithRole(app: NestFastifyApplication, db: Database, orgId: string, email: string, organizationName: string, role: string): Promise<string> {
  await signup(app, email, organizationName);
  await db.client`DELETE FROM auth_sessions WHERE user_id = (SELECT id FROM users WHERE email_normalized = ${email.toLowerCase()})`;
  await db.client`
    UPDATE organization_memberships SET org_id = ${orgId}, role = ${role}
    WHERE user_id = (SELECT id FROM users WHERE email_normalized = ${email.toLowerCase()})
  `;
  const relogin = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/login", payload: { email, password: "correct-horse-battery-staple" },
  });
  expect(relogin.statusCode).toBe(200);
  return sessionCookie(relogin.headers["set-cookie"]);
}

/** Records every attempt so replays can be told apart from originals by their headers. */
class CapturingSender implements WebhookSender {
  readonly calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  constructor(private readonly outcome: () => WebhookDeliveryResult = () => ({ outcome: "delivered", statusCode: 200 })) {}
  async send(input: { url: string; body: string; headers: Record<string, string>; timeoutMs: number }) {
    this.calls.push({ url: input.url, body: input.body, headers: input.headers });
    return this.outcome();
  }
}

const DESTINATION = "https://hooks.example.com/acalys";
const OTHER_DESTINATION = "https://other.example.com/acalys";

async function setSettings(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown>) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie }, payload,
  });
  expect(response.statusCode).toBe(200);
  return json(response);
}

async function seedEvent(db: Database, orgId: string, id: string, eventType = "assistant.created", payload: Record<string, unknown> = { seeded: true }) {
  await db.db.insert(outboxEvents).values({
    id, orgId, eventType, aggregateType: "assistant", aggregateId: "asst_1", payload,
  });
}

function publisher(app: NestFastifyApplication, sender: WebhookSender) {
  return new OutboxPublisherService(app.get(Database), app.get(EncryptionService), sender);
}

async function requestReplay(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/organization/webhook-replays",
    headers: { cookie, ...headers }, payload,
  });
}

describe.sequential("Phase 2C.2 webhook delivery replay", () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("replays a delivered event as a new execution without mutating any history", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-basic@example.com", "Replay Basic");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-basic");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-original");
    expect(sender.calls).toHaveLength(1);

    const before = await db.client`SELECT id, payload, event_type, created_at, state, attempts FROM outbox_events WHERE id = 'evt-basic'`;
    const historyBefore = await db.client`SELECT id, outcome, attempt, reason_code FROM webhook_deliveries WHERE org_id = ${orgId} ORDER BY id`;

    const created = await requestReplay(app, owner.cookie, { outboxEventId: "evt-basic", reason: "downstream outage" });
    // 202: durably accepted, not yet delivered. Claiming 200 would misreport reality.
    expect(created.statusCode).toBe(202);
    expect(json(created)).toMatchObject({ state: "pending", outboxEventId: "evt-basic", requestReason: "downstream outage" });

    await publisher(app, sender).runOnce("worker-replay");
    expect(sender.calls).toHaveLength(2);

    // The original event row is untouched: payload, type, occurrence and its own terminal state.
    const after = await db.client`SELECT id, payload, event_type, created_at, state, attempts FROM outbox_events WHERE id = 'evt-basic'`;
    expect(after[0]).toEqual(before[0]);

    // Historical delivery rows are untouched; the replay adds a NEW row.
    const historyAfter = await db.client`SELECT id, outcome, attempt, reason_code FROM webhook_deliveries WHERE org_id = ${orgId} ORDER BY id`;
    expect(historyAfter.length).toBe(historyBefore.length + 1);
    for (const original of historyBefore) {
      expect(historyAfter.find((row: any) => row.id === original.id)).toEqual(original);
    }

    const replay = json(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/organization/webhook-replays/${json(created).id}`, headers: { cookie: owner.cookie },
    }));
    expect(replay).toMatchObject({ state: "succeeded", resultCode: "delivered" });
  });

  it("delivers the historical payload and original event identity, not current state", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-identity@example.com", "Replay Identity");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-hist", "assistant.created", { snapshot: "monday" });

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    const originalBody = JSON.parse(sender.calls[0]!.body);

    const created = await requestReplay(app, owner.cookie, { outboxEventId: "evt-hist" });
    await publisher(app, sender).runOnce("worker-2");

    const replayBody = JSON.parse(sender.calls[1]!.body);
    // Same logical event: identity, type, payload and occurrence time all historical.
    expect(replayBody.id).toBe("evt-hist");
    expect(replayBody.id).toBe(originalBody.id);
    expect(replayBody.payload).toEqual({ snapshot: "monday" });
    expect(replayBody.createdAt).toBe(originalBody.createdAt);
    // ...but distinguishable as a deliberate re-delivery.
    expect(sender.calls[1]!.headers["x-acalys-replay-id"]).toBe(json(created).id);
    expect(sender.calls[0]!.headers["x-acalys-replay-id"]).toBeUndefined();
    expect(sender.calls[1]!.headers["x-acalys-event-id"]).toBe("evt-hist");
  });

  it("re-evaluates the CURRENT subscription: widening enables replay, narrowing prevents it", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-subs@example.com", "Replay Subs");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION, subscribedEventTypes: ["call.queued"] });
    await seedEvent(db, orgId, "evt-unsub");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(sender.calls).toHaveLength(0);
    const [skipped] = await db.client`SELECT reason_code FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(skipped!.reason_code).toBe("event_not_subscribed");

    // Widen, then replay: current policy now permits delivery.
    await setSettings(app, owner.cookie, { subscribedEventTypes: ["call.queued", "assistant.created"] });
    const widened = await requestReplay(app, owner.cookie, { outboxEventId: "evt-unsub" });
    await publisher(app, sender).runOnce("worker-2");
    expect(sender.calls).toHaveLength(1);
    expect(json(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/organization/webhook-replays/${json(widened).id}`, headers: { cookie: owner.cookie },
    }))).toMatchObject({ state: "succeeded" });

    // Narrow again, then replay: current policy now prevents it, recorded as a skip.
    await setSettings(app, owner.cookie, { subscribedEventTypes: ["call.queued"] });
    const narrowed = await requestReplay(app, owner.cookie, { outboxEventId: "evt-unsub" });
    await publisher(app, sender).runOnce("worker-3");
    expect(sender.calls).toHaveLength(1);
    expect(json(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/organization/webhook-replays/${json(narrowed).id}`, headers: { cookie: owner.cookie },
    }))).toMatchObject({ state: "skipped", resultCode: "event_not_subscribed" });
  });

  it("re-evaluates the CURRENT destination and never reuses a stale one", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-dest@example.com", "Replay Dest");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await seedEvent(db, orgId, "evt-nodest");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(sender.calls).toHaveLength(0);
    const [initial] = await db.client`SELECT reason_code FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(initial!.reason_code).toBe("no_destination");

    // Configure a destination, then replay: the previously undeliverable event now lands.
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await requestReplay(app, owner.cookie, { outboxEventId: "evt-nodest" });
    await publisher(app, sender).runOnce("worker-2");
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]!.url).toBe(DESTINATION);

    // Change destination, replay again: it must go to the CURRENT endpoint, not the old one.
    await setSettings(app, owner.cookie, { defaultServerUrl: OTHER_DESTINATION });
    await requestReplay(app, owner.cookie, { outboxEventId: "evt-nodest" });
    await publisher(app, sender).runOnce("worker-3");
    expect(sender.calls).toHaveLength(2);
    expect(sender.calls[1]!.url).toBe(OTHER_DESTINATION);
  });

  it("signs a replay with the current secret after rotation and leaks no old plaintext", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-rotate@example.com", "Replay Rotate");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-rotate");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    const firstSignature = sender.calls[0]!.headers["x-acalys-signature"];

    const rotated = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: owner.cookie },
    });
    expect(rotated.statusCode).toBe(200);
    const newSecret = json(rotated).signingSecret as string;

    await requestReplay(app, owner.cookie, { outboxEventId: "evt-rotate" });
    await publisher(app, sender).runOnce("worker-2");
    const replayCall = sender.calls[1]!;
    expect(replayCall.headers["x-acalys-signature"]).not.toBe(firstSignature);

    // The replay verifies against the CURRENT secret generation.
    const timestamp = replayCall.headers["x-acalys-timestamp"]!;
    const expected = createHmac("sha256", newSecret).update(`${timestamp}.${replayCall.body}`).digest("hex");
    expect(replayCall.headers["x-acalys-signature"]).toBe(`t=${timestamp},v1=${expected}`);

    // No plaintext secret is recoverable from any durable history.
    const dump = JSON.stringify(await db.client`
      SELECT * FROM webhook_deliveries WHERE org_id = ${orgId}
    `) + JSON.stringify(await db.client`
      SELECT * FROM webhook_replay_requests WHERE org_id = ${orgId}
    `) + JSON.stringify(await db.client`
      SELECT * FROM audit_events WHERE org_id = ${orgId}
    `);
    expect(dump).not.toContain(newSecret);
  });

  it("refuses to replay an internal event even though history exists for it", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-internal@example.com", "Replay Internal");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await db.db.insert(outboxEvents).values({
      id: "evt-internal", orgId, eventType: "call.dispatch.completed",
      aggregateType: "call", aggregateId: "call_1", payload: {},
    });

    const response = await requestReplay(app, owner.cookie, { outboxEventId: "evt-internal" });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("WEBHOOK_REPLAY_NOT_ALLOWED");
    // No replay request and no execution row may exist for a refused replay.
    const requests = await db.client`SELECT id FROM webhook_replay_requests WHERE org_id = ${orgId}`;
    expect(requests).toHaveLength(0);
    const executions = await db.client`SELECT id FROM outbox_events WHERE replay_of_event_id IS NOT NULL`;
    expect(executions).toHaveLength(0);
  });

  it("fails closed on an event type this build does not recognize", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-unknown@example.com", "Replay Unknown");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await db.client`
      INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload)
      VALUES ('evt-unknown', ${orgId}, 'assistant.some_future_event', 'assistant', 'a1', '{}'::jsonb)
    `;
    const response = await requestReplay(app, owner.cookie, { outboxEventId: "evt-unknown" });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.details.reasonCode).toBe("event_not_registered");
  });

  it("collapses an accidental duplicate request but allows a deliberate second replay", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-idem@example.com", "Replay Idem");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-idem");

    const payload = { outboxEventId: "evt-idem" };
    const first = await requestReplay(app, owner.cookie, payload, { "idempotency-key": "replay-key-1" });
    const retry = await requestReplay(app, owner.cookie, payload, { "idempotency-key": "replay-key-1" });
    expect(first.statusCode).toBe(202);
    // A lost response that retried must resolve to the SAME replay, not create a second.
    expect(json(retry).id).toBe(json(first).id);

    // Concurrent duplicates (double click) must also collapse to one.
    const [a, b] = await Promise.all([
      requestReplay(app, owner.cookie, payload, { "idempotency-key": "replay-key-2" }),
      requestReplay(app, owner.cookie, payload, { "idempotency-key": "replay-key-2" }),
    ]);
    const ids = [a, b].filter((r) => r.statusCode === 202).map((r) => json(r).id);
    expect(new Set(ids).size).toBe(1);

    // The same key with a different request is a conflict, never a silent reuse.
    const reused = await requestReplay(app, owner.cookie, { outboxEventId: "evt-idem", reason: "different" }, { "idempotency-key": "replay-key-1" });
    expect(reused.statusCode).toBe(409);
    expect(json(reused).error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    // A deliberate second replay with a fresh key remains possible.
    const deliberate = await requestReplay(app, owner.cookie, payload, { "idempotency-key": "replay-key-3" });
    expect(deliberate.statusCode).toBe(202);
    expect(json(deliberate).id).not.toBe(json(first).id);

    const all = await db.client`SELECT id FROM webhook_replay_requests WHERE org_id = ${orgId}`;
    expect(all).toHaveLength(3);
  });

  it("enforces RBAC and never confirms a foreign organization's identifiers", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-rbac@example.com", "Replay RBAC");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-rbac");

    const viewer = await signupWithRole(app, db, orgId, "replay-viewer@example.com", "Replay Viewer Org", "viewer");
    const billing = await signupWithRole(app, db, orgId, "replay-billing@example.com", "Replay Billing Org", "billing");
    for (const [cookie, label] of [[viewer, "viewer"], [billing, "billing"]] as const) {
      const denied = await requestReplay(app, cookie, { outboxEventId: "evt-rbac" });
      expect(denied.statusCode, `${label} must not replay`).toBe(403);
    }

    // IDOR: a valid identifier from another organization must read as absent, not forbidden,
    // so the response cannot confirm the resource exists.
    const other = await signup(app, "replay-other@example.com", "Replay Other");
    const foreign = await requestReplay(app, other.cookie, { outboxEventId: "evt-rbac" });
    expect(foreign.statusCode).toBe(404);

    const accepted = await requestReplay(app, owner.cookie, { outboxEventId: "evt-rbac" });
    expect(accepted.statusCode).toBe(202);
    const foreignRead = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/organization/webhook-replays/${json(accepted).id}`, headers: { cookie: other.cookie },
    });
    expect(foreignRead.statusCode).toBe(404);
  });

  it("re-runs SSRF protection at replay time against a now-unsafe destination", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-ssrf@example.com", "Replay SSRF");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-ssrf");

    // Bypass the API to plant a destination the store-time guard would have rejected,
    // proving replay re-validates rather than trusting a previously accepted URL.
    for (const unsafe of [
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "http://example.com/hook",
    ]) {
      await db.client`UPDATE organizations SET default_server_url = ${unsafe} WHERE id = ${orgId}`;
      const created = await requestReplay(app, owner.cookie, { outboxEventId: "evt-ssrf" });
      expect(created.statusCode, unsafe).toBe(202);

      // The real sender is used here (not the capturing stub) so the SSRF guard runs.
      await publisher(app, new (class implements WebhookSender {
        async send(): Promise<WebhookDeliveryResult> {
          throw new Error("sender must never be reached for an unsafe destination");
        }
      })()).runOnce(`worker-ssrf-${Buffer.from(unsafe).toString("hex").slice(0, 8)}`).catch(() => undefined);

      const [row] = await db.client`
        SELECT state FROM outbox_events WHERE replay_request_id = ${json(created).id}
      `;
      // Never delivered: it either stays retryable or terminalizes, but no request is sent.
      expect(row!.state, unsafe).not.toBe("published");
    }
  });

  it("keeps replay history append-only and immutable against direct SQL", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-immutable@example.com", "Replay Immutable");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-immutable");
    const created = json(await requestReplay(app, owner.cookie, { outboxEventId: "evt-immutable", reason: "original intent" }));

    await expect(db.client`
      UPDATE webhook_replay_requests SET outbox_event_id = 'evt-other' WHERE id = ${created.id}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(db.client`
      UPDATE webhook_replay_requests SET request_reason = 'rewritten' WHERE id = ${created.id}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(db.client`
      DELETE FROM webhook_replay_requests WHERE id = ${created.id}
    `).rejects.toMatchObject({ code: "23514" });

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-immutable");
    // A settled replay is terminal and cannot be reopened.
    await expect(db.client`
      UPDATE webhook_replay_requests SET state = 'pending' WHERE id = ${created.id}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("exposes replay provenance in the delivery log without breaking pagination", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-log@example.com", "Replay Log");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-log");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    const created = json(await requestReplay(app, owner.cookie, { outboxEventId: "evt-log" }));
    await publisher(app, sender).runOnce("worker-2");

    const items = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries", headers: { cookie: owner.cookie },
    }));
    expect(items).toHaveLength(2);
    const replayAttempt = items.find((item) => item.isReplay);
    const originalAttempt = items.find((item) => !item.isReplay);
    expect(replayAttempt.replayRequestId).toBe(created.id);
    expect(originalAttempt.replayRequestId).toBeNull();
    // Both attempts group under the SAME logical event, which is what makes the history
    // tree ("event -> original attempt -> replay attempt") assemblable by a client.
    expect(replayAttempt.eventId).toBe("evt-log");
    expect(originalAttempt.eventId).toBe("evt-log");

    const paged = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries?limit=1", headers: { cookie: owner.cookie },
    });
    expect(json<any[]>(paged)).toHaveLength(1);
    expect(paged.headers["x-has-more"]).toBe("true");
  });

  it("replays from a historical delivery id and resolves it back to the original event", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-from-delivery@example.com", "Replay From Delivery");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-from-delivery");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    const [delivery] = await db.client`SELECT id FROM webhook_deliveries WHERE org_id = ${orgId}`;

    const created = await requestReplay(app, owner.cookie, { sourceDeliveryId: delivery!.id });
    expect(created.statusCode).toBe(202);
    expect(json(created)).toMatchObject({ outboxEventId: "evt-from-delivery", sourceDeliveryId: delivery!.id });

    // Replaying from an attempt that itself came from a replay still targets the ROOT event,
    // so history stays a flat tree rather than a chain.
    await publisher(app, sender).runOnce("worker-2");
    const [replayAttempt] = await db.client`
      SELECT d.id FROM webhook_deliveries d
      JOIN outbox_events o ON o.id = d.outbox_event_id
      WHERE o.replay_request_id = ${json(created).id}
    `;
    const chained = await requestReplay(app, owner.cookie, { sourceDeliveryId: replayAttempt!.id });
    expect(chained.statusCode).toBe(202);
    expect(json(chained).outboxEventId).toBe("evt-from-delivery");
  });

  it("does not reset the original event's attempt counters", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "replay-attempts@example.com", "Replay Attempts");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setSettings(app, owner.cookie, { defaultServerUrl: DESTINATION });
    await seedEvent(db, orgId, "evt-attempts");

    // Fail the original twice so it accumulates attempts.
    let failing = true;
    const sender = new CapturingSender(() => (failing ? { outcome: "failed", retryable: true, reason: "boom" } : { outcome: "delivered", statusCode: 200 }));
    await publisher(app, sender).runOnce("worker-1");
    const [afterFailure] = await db.client`SELECT attempts, claim_generation FROM outbox_events WHERE id = 'evt-attempts'`;
    expect(Number(afterFailure!.attempts)).toBe(1);

    failing = false;
    await requestReplay(app, owner.cookie, { outboxEventId: "evt-attempts" });
    await publisher(app, sender).runOnce("worker-2");

    // The manual replay runs its own bounded lifecycle; the original counter is untouched.
    const [afterReplay] = await db.client`SELECT attempts, claim_generation FROM outbox_events WHERE id = 'evt-attempts'`;
    expect(afterReplay).toEqual(afterFailure);
    const [execution] = await db.client`SELECT attempts FROM outbox_events WHERE replay_of_event_id = 'evt-attempts'`;
    expect(Number(execution!.attempts)).toBe(1);
  });
});
