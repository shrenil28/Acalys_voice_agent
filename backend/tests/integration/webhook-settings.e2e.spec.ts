import { createHmac } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { outboxEvents } from "../../src/common/db/schema.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { OutboxPublisherService } from "../../src/modules/webhooks/outbox-publisher.service.js";
import type { WebhookSender } from "../../src/modules/webhooks/webhook-sender.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup", payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

// No member-invite HTTP flow exists yet in this phase (see docs/PROJECT_PROGRESS.md); seed a
// second user's membership directly and re-login, matching how other test harnesses in this
// codebase seed fixtures outside not-yet-built product surfaces.
async function signupWithRole(app: NestFastifyApplication, db: Database, orgId: string, email: string, organizationName: string, role: string): Promise<string> {
  await signup(app, email, organizationName);
  // The signup session references the auto-created org's membership row; drop it before
  // repointing that membership at the target org, or the auth_sessions FK rejects the update.
  await db.client`DELETE FROM auth_sessions WHERE user_id = (SELECT id FROM users WHERE email_normalized = ${email.toLowerCase()})`;
  await db.client`
    UPDATE organization_memberships
    SET org_id = ${orgId}, role = ${role}
    WHERE user_id = (SELECT id FROM users WHERE email_normalized = ${email.toLowerCase()})
  `;
  const relogin = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/login", payload: { email, password: "correct-horse-battery-staple" },
  });
  expect(relogin.statusCode).toBe(200);
  return sessionCookie(relogin.headers["set-cookie"]);
}

class CapturingSender implements WebhookSender {
  readonly calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  async send(input: { url: string; body: string; headers: Record<string, string>; timeoutMs: number }) {
    this.calls.push({ url: input.url, body: input.body, headers: input.headers });
    return { outcome: "delivered" as const, statusCode: 200 };
  }
}


async function api_patchDestination(app: NestFastifyApplication, cookie: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: "/dashboard/v1/organization/webhook-settings",
    headers: { cookie }, payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
  });
  expect(response.statusCode).toBe(200);
}

describe.sequential("Phase 2 organization webhook settings", () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("defaults to an empty server URL and no signing secret", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-defaults@example.com", "Webhook Defaults");
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(response.statusCode).toBe(200);
    // A brand-new organization subscribes to everything customer-visible, stated explicitly
    // rather than implied by the empty allowlist.
    expect(json(response)).toMatchObject({
      defaultServerUrl: "",
      hasSigningSecret: false,
      subscribedEventTypes: [],
      subscriptionMode: "all",
    });
    // The catalog is served so the dashboard never hardcodes event types, and it must never
    // expose internal ones.
    const available = json<any>(response).availableEventTypes as Array<{ type: string }>;
    expect(available.length).toBeGreaterThan(0);
    expect(available.some((event) => event.type.startsWith("call.dispatch."))).toBe(false);
    expect(available.some((event) => event.type.includes(".draft."))).toBe(false);
  });

  it("rejects a non-https and an SSRF-unsafe URL, accepts a valid one, round-trips it, and clears it", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-roundtrip@example.com", "Webhook Roundtrip");

    const insecure = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "http://insecure.example.com/hook" },
    });
    expect(insecure.statusCode).toBe(422);

    const ssrf = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "https://127.0.0.1/hook" },
    });
    expect(ssrf.statusCode).toBe(422);

    const valid = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });
    expect(valid.statusCode).toBe(200);
    expect(json(valid)).toMatchObject({ defaultServerUrl: "https://hooks.example.com/acalys" });

    const read = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(json(read)).toMatchObject({ defaultServerUrl: "https://hooks.example.com/acalys" });

    const cleared = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(json(cleared)).toMatchObject({ defaultServerUrl: "" });
  });

  it("enforces RBAC exactly on the pre-existing org:read/org:write grants: viewer gets 403 on everything, billing can read only, admin can read and write", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const db = app.get(Database);
    const owner = await signup(app, "webhook-rbac-owner@example.com", "Webhook RBAC");
    const orgId = owner.body.organization.id as string;
    const viewerCookie = await signupWithRole(app, db, orgId, "webhook-rbac-viewer@example.com", "Webhook RBAC Viewer Org", "viewer");
    const billingCookie = await signupWithRole(app, db, orgId, "webhook-rbac-billing@example.com", "Webhook RBAC Billing Org", "billing");
    const adminCookie = await signupWithRole(app, db, orgId, "webhook-rbac-admin@example.com", "Webhook RBAC Admin Org", "admin");

    // viewer holds neither org:read nor org:write today -- confirm both boundaries, not just write.
    const readAsViewer = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: viewerCookie },
    });
    expect(readAsViewer.statusCode).toBe(403);

    const writeAsViewer = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: viewerCookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });
    expect(writeAsViewer.statusCode).toBe(403);

    const rotateAsViewer = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: viewerCookie },
    });
    expect(rotateAsViewer.statusCode).toBe(403);

    // billing holds org:read but not org:write.
    const readAsBilling = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: billingCookie },
    });
    expect(readAsBilling.statusCode).toBe(200);

    const writeAsBilling = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: billingCookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });
    expect(writeAsBilling.statusCode).toBe(403);
    const rotateAsBilling = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: billingCookie },
    });
    expect(rotateAsBilling.statusCode).toBe(403);

    // admin holds both.
    const readAsAdmin = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: adminCookie },
    });
    expect(readAsAdmin.statusCode).toBe(200);

    const writeAsAdmin = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: adminCookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });
    expect(writeAsAdmin.statusCode).toBe(200);
    const rotateAsAdmin = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: adminCookie },
    });
    expect(rotateAsAdmin.statusCode).toBe(200);
    expect(rotateAsAdmin.headers["cache-control"]).toContain("no-store");
    expect(json<any>(rotateAsAdmin).signingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("rotates the signing secret so subsequent deliveries sign with a different secret", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-rotate@example.com", "Webhook Rotate");
    await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });

    const db = app.get(Database);
    const orgId = owner.body.organization.id as string;
    const sender = new CapturingSender();
    const publisher = new OutboxPublisherService(db, app.get(EncryptionService), sender);

    await db.db.insert(outboxEvents).values({ id: "evt-rotate-1", orgId, eventType: "assistant.created", aggregateType: "test", aggregateId: "a", payload: {} });
    await publisher.runOnce("worker-rotate-1");
    const firstSignature = sender.calls[0]!.headers["x-acalys-signature"];

    const rotate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: owner.cookie },
    });
    expect(rotate.statusCode).toBe(200);
    expect(rotate.headers["cache-control"]).toContain("no-store");
    const rotated = json<{ signingSecret: string }>(rotate);
    expect(rotated.signingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await db.db.insert(outboxEvents).values({ id: "evt-rotate-2", orgId, eventType: "assistant.created", aggregateType: "test", aggregateId: "b", payload: {} });
    await publisher.runOnce("worker-rotate-1");
    const secondCall = sender.calls[1]!;
    const secondSignature = secondCall.headers["x-acalys-signature"];

    expect(firstSignature).not.toBe(secondSignature);
    const [, timestamp, signature] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(secondSignature!) ?? [];
    expect(timestamp).toBeTruthy();
    expect(signature).toBe(createHmac("sha256", rotated.signingSecret).update(`${timestamp}.${secondCall.body}`).digest("hex"));

    const read = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(json<any>(read).signingSecret).toBeUndefined();
  });

  it("lists deliveries newest-first, paginates by cursor, and rejects a tampered cursor", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-deliveries@example.com", "Webhook Deliveries");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    const sender = new CapturingSender();
    const publisher = new OutboxPublisherService(db, app.get(EncryptionService), sender);

    for (let i = 0; i < 3; i += 1) {
      await db.db.insert(outboxEvents).values({ id: `evt-list-${i}`, orgId, eventType: "assistant.updated", aggregateType: "test", aggregateId: String(i), payload: {} });
    }
    await publisher.runOnce("worker-list-1");

    const firstPage = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries?limit=2", headers: { cookie: owner.cookie },
    });
    expect(firstPage.statusCode).toBe(200);
    const firstItems = json<any[]>(firstPage);
    expect(firstItems).toHaveLength(2);
    expect(firstPage.headers["x-has-more"]).toBe("true");
    expect(firstPage.headers["x-total-count"]).toBe("3");
    const nextCursor = firstPage.headers["x-next-cursor"] as string;
    expect(nextCursor).toBeTruthy();

    const secondPage = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/organization/webhook-deliveries?limit=2&cursor=${encodeURIComponent(nextCursor)}`, headers: { cookie: owner.cookie },
    });
    expect(secondPage.statusCode).toBe(200);
    expect(json<any[]>(secondPage)).toHaveLength(1);
    expect(secondPage.headers["x-has-more"]).toBe("false");

    const allIds = new Set([...firstItems, ...json<any[]>(secondPage)].map((item) => item.id));
    expect(allIds.size).toBe(3);

    const tampered = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries?cursor=not-valid-base64json", headers: { cookie: owner.cookie },
    });
    expect(tampered.statusCode).toBe(400);
    expect(json<any>(tampered).error.code).toBe("INVALID_CURSOR");
  });

  it("scopes delivery listings strictly to the caller's organization", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const orgA = await signup(app, "webhook-tenant-a@example.com", "Webhook Tenant A");
    const orgB = await signup(app, "webhook-tenant-b@example.com", "Webhook Tenant B");
    const db = app.get(Database);
    await db.db.insert(outboxEvents).values({ id: "evt-tenant-a", orgId: orgA.body.organization.id, eventType: "assistant.created", aggregateType: "test", aggregateId: "a", payload: {} });
    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-tenant-1");

    const listAsB = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries", headers: { cookie: orgB.cookie },
    });
    expect(json<any[]>(listAsB)).toHaveLength(0);
  });

  it("records a skipped delivery (no url) as null-url with a reason, distinct from a delivered one", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-skip-log@example.com", "Webhook Skip Log");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await db.db.insert(outboxEvents).values({ id: "evt-skip-1", orgId, eventType: "assistant.created", aggregateType: "test", aggregateId: "a", payload: {} });
    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-skip-1");

    const list = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-deliveries", headers: { cookie: owner.cookie },
    });
    const items = json<any[]>(list);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ outcome: "skipped", url: null });
    expect(items[0].reason).toContain("no default_server_url");
  });

  it("rejects direct-SQL mutation or deletion of a delivery-history row", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-append-only@example.com", "Webhook Append Only");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await db.db.insert(outboxEvents).values({ id: "evt-append-1", orgId, eventType: "assistant.created", aggregateType: "test", aggregateId: "a", payload: {} });
    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-append-1");

    const [row] = await db.client<{ id: string }[]>`SELECT id FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(row?.id).toBeTruthy();
    await expect(db.client`UPDATE webhook_deliveries SET reason = 'forged' WHERE id = ${row!.id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db.client`DELETE FROM webhook_deliveries WHERE id = ${row!.id}`).rejects.toMatchObject({ code: "23514" });
  });

  it("exposes only customer-visible event types and rejects internal or unknown ones", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-catalog@example.com", "Webhook Sub Catalog");
    const api = app.getHttpAdapter().getInstance();

    const settings = await api.inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    const available = json<any>(settings).availableEventTypes as Array<{ type: string; domain: string }>;
    // Registration never implies customer visibility: dispatcher internals and private
    // drafts are registered but must never be selectable.
    expect(available.some((event) => event.type.startsWith("call.dispatch."))).toBe(false);
    expect(available.some((event) => event.type.includes(".draft."))).toBe(false);
    expect(available.map((event) => event.type)).toContain("call.status.updated");

    for (const rejected of ["call.dispatch.completed", "assistant.draft.created", "totally.made.up"]) {
      const response = await api.inject({
        method: "PATCH", url: "/dashboard/v1/organization/webhook-settings",
        headers: { cookie: owner.cookie }, payload: { subscribedEventTypes: [rejected] },
      });
      expect(response.statusCode, `${rejected} must be rejected`).toBe(422);
      expect(json<any>(response).error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("normalizes a subscription and reports allowlist mode, then restores all-events mode", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-normalize@example.com", "Webhook Sub Normalize");
    const api = app.getHttpAdapter().getInstance();

    const saved = await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      // Duplicates and non-canonical order must collapse to one stable representation.
      payload: { subscribedEventTypes: ["call.queued", "assistant.created", "call.queued"] },
    });
    expect(saved.statusCode).toBe(200);
    expect(json<any>(saved)).toMatchObject({
      subscribedEventTypes: ["assistant.created", "call.queued"],
      subscriptionMode: "allowlist",
    });

    const reread = await api.inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(json<any>(reread).subscribedEventTypes).toEqual(["assistant.created", "call.queued"]);

    // Clearing the allowlist restores "all", never "none".
    const cleared = await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings",
      headers: { cookie: owner.cookie }, payload: { subscribedEventTypes: [] },
    });
    expect(json<any>(cleared)).toMatchObject({ subscribedEventTypes: [], subscriptionMode: "all" });
  });

  it("updates destination and subscription independently without resetting the other", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-partial@example.com", "Webhook Sub Partial");
    const api = app.getHttpAdapter().getInstance();

    await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys" },
    });
    const afterSubscription = await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { subscribedEventTypes: ["call.queued"] },
    });
    // An omitted field must be left alone rather than reset to its default.
    expect(json<any>(afterSubscription)).toMatchObject({
      defaultServerUrl: "https://hooks.example.com/acalys",
      subscribedEventTypes: ["call.queued"],
    });

    const empty = await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie }, payload: {},
    });
    expect(empty.statusCode).toBe(422);
  });

  it("delivers only subscribed events and records unsubscribed ones as skipped, not failed", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-filter@example.com", "Webhook Sub Filter");
    const orgId = owner.body.organization.id as string;
    const api = app.getHttpAdapter().getInstance();
    const db = app.get(Database);

    await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "https://hooks.example.com/acalys", subscribedEventTypes: ["call.queued"] },
    });

    await db.db.insert(outboxEvents).values([
      { id: "evt-sub-yes", orgId, eventType: "call.queued", aggregateType: "call", aggregateId: "c1", payload: {} },
      { id: "evt-sub-no", orgId, eventType: "assistant.created", aggregateType: "assistant", aggregateId: "a1", payload: {} },
    ]);

    const sender = new CapturingSender();
    const result = await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-sub-1");
    expect(result).toMatchObject({ delivered: 1, skipped: 1 });
    // Only the subscribed event may reach the network at all.
    expect(sender.calls).toHaveLength(1);
    expect(JSON.parse(sender.calls[0]!.body).type).toBe("call.queued");

    // Both events keep a durable outbox row -- filtering is delivery-time, never creation-time.
    const rows = await db.client`SELECT id, state FROM outbox_events WHERE org_id = ${orgId} ORDER BY id`;
    expect(rows.map((row: any) => row.state)).toEqual(["evt-sub-no", "evt-sub-yes"].map(() => "published"));

    const deliveries = await db.client`
      SELECT event_type, outcome, reason_code, url FROM webhook_deliveries WHERE org_id = ${orgId} ORDER BY event_type
    `;
    // The unsubscribed event is a non-attempt: skipped with a machine-readable code and no
    // URL, never a failed HTTP request.
    expect(deliveries).toMatchObject([
      { event_type: "assistant.created", outcome: "skipped", reason_code: "event_not_subscribed", url: null },
      { event_type: "call.queued", outcome: "delivered" },
    ]);
  });

  it("never delivers an internal event even when an allowlist somehow names it", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-internal@example.com", "Webhook Sub Internal");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);

    await api_patchDestination(app, owner.cookie);
    // Bypass the API to simulate a row written before an event was reclassified.
    await db.client`
      UPDATE organizations SET webhook_subscribed_event_types = ${JSON.stringify(["call.dispatch.completed"])}::jsonb
      WHERE id = ${orgId}
    `;
    await db.db.insert(outboxEvents).values({
      id: "evt-internal-1", orgId, eventType: "call.dispatch.completed", aggregateType: "call", aggregateId: "c1", payload: {},
    });

    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-internal-1");
    expect(sender.calls).toHaveLength(0);

    const [delivery] = await db.client`SELECT outcome, reason_code FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(delivery).toMatchObject({ outcome: "skipped", reason_code: "event_not_deliverable" });
  });

  it("defers an unregistered event type instead of discarding it", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-unknown@example.com", "Webhook Sub Unknown");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);

    await api_patchDestination(app, owner.cookie);
    // A newer node mid-rolling-deploy can emit a type this build has not learned. It must
    // stay retryable rather than being terminalized, or the event is lost permanently.
    await db.client`
      INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload)
      VALUES ('evt-unknown-1', ${orgId}, 'assistant.some_future_event', 'assistant', 'a1', '{}'::jsonb)
    `;

    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-unknown-1");
    expect(sender.calls).toHaveLength(0);

    const [row] = await db.client`SELECT state FROM outbox_events WHERE id = 'evt-unknown-1'`;
    expect(row!.state, "an unknown event type must remain retryable").toBe("pending");
    const [delivery] = await db.client`SELECT outcome, reason_code FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(delivery).toMatchObject({ outcome: "skipped", reason_code: "event_not_registered" });
  });

  it("enforces RBAC and tenant isolation on subscription changes", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-rbac@example.com", "Webhook Sub RBAC");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    const api = app.getHttpAdapter().getInstance();

    const viewer = await signupWithRole(app, db, orgId, "webhook-sub-viewer@example.com", "Sub Viewer Org", "viewer");
    const billing = await signupWithRole(app, db, orgId, "webhook-sub-billing@example.com", "Sub Billing Org", "billing");

    const payload = { subscribedEventTypes: ["call.queued"] };
    for (const [cookie, label] of [[viewer, "viewer"], [billing, "billing"]] as const) {
      const write = await api.inject({
        method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie }, payload,
      });
      expect(write.statusCode, `${label} must not write webhook settings`).toBe(403);
    }
    // Billing may read; viewer may not.
    expect((await api.inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: billing },
    })).statusCode).toBe(200);
    expect((await api.inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: viewer },
    })).statusCode).toBe(403);

    // A second tenant's change must not affect this organization.
    const other = await signup(app, "webhook-sub-other@example.com", "Webhook Sub Other");
    await api.inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: other.cookie }, payload,
    });
    const mine = await api.inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(json<any>(mine).subscribedEventTypes).toEqual([]);
  });

  it("audits a subscription change with the actor and the exact transition", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "webhook-sub-audit@example.com", "Webhook Sub Audit");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);

    await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { subscribedEventTypes: ["call.queued"] },
    });

    const [audit] = await db.client`
      SELECT actor_type, actor_id, metadata FROM audit_events
      WHERE org_id = ${orgId} AND action = 'organization.webhook_settings.updated'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(audit!.actor_type).toBe("user");
    expect(audit!.actor_id).toBeTruthy();
    expect(audit!.metadata).toMatchObject({
      previousSubscriptionMode: "all",
      subscriptionMode: "allowlist",
      previousSubscribedEventTypes: [],
      subscribedEventTypes: ["call.queued"],
    });
  });
});
