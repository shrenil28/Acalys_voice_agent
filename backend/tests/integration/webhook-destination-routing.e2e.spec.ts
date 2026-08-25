import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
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
  return sessionCookie(relogin.headers["set-cookie"]);
}

class CapturingSender implements WebhookSender {
  readonly calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  async send(input: { url: string; body: string; headers: Record<string, string>; timeoutMs: number }): Promise<WebhookDeliveryResult> {
    this.calls.push({ url: input.url, body: input.body, headers: input.headers });
    return { outcome: "delivered", statusCode: 200 };
  }
}

const ORG_URL = "https://org.example.com/hook";
const ASSISTANT_URL = "https://assistant.example.com/hook";

function api(app: NestFastifyApplication) {
  return app.getHttpAdapter().getInstance();
}

async function setOrgDestination(app: NestFastifyApplication, cookie: string, url: string) {
  const response = await api(app).inject({
    method: "PATCH", url: "/dashboard/v1/organization/webhook-settings",
    headers: { cookie }, payload: { defaultServerUrl: url },
  });
  expect(response.statusCode).toBe(200);
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await api(app).inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return json(response);
}

async function setAssistantOverride(app: NestFastifyApplication, cookie: string, assistantId: string, url: string) {
  return api(app).inject({
    method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}`,
    headers: { cookie }, payload: { platformWebhookUrl: url },
  });
}

/**
 * Seed a pending Assistant-scoped event directly.
 *
 * Dashboard edits create per-user drafts (emitting internal draft events), so seeding is the
 * precise way to have a deliverable event waiting while configuration changes underneath it.
 */
async function seedAssistantEvent(db: Database, orgId: string, assistantId: string, id: string) {
  await db.client`
    INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload, routing_assistant_id)
    VALUES (${id}, ${orgId}, 'assistant.updated', 'assistant', ${assistantId}, '{}'::jsonb, ${assistantId})
  `;
}

function publisher(app: NestFastifyApplication, sender: WebhookSender) {
  return new OutboxPublisherService(app.get(Database), app.get(EncryptionService), sender);
}

/** Only the destinations actually used, so ordering noise does not make assertions brittle. */
function destinations(sender: CapturingSender): string[] {
  return [...new Set(sender.calls.map((call) => call.url))];
}

describe.sequential("Phase 2C.3A Assistant webhook destination routing", () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("routes an Assistant-scoped event to the Assistant override, and everything else to the organization", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-basic@example.com", "Routing Basic");
    const db = app.get(Database);
    await setOrgDestination(app, owner.cookie, ORG_URL);

    const assistant = await createAssistant(app, owner.cookie, "Routed");
    expect((await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL)).statusCode).toBe(200);

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");

    // assistant.created (emitted at creation) must reach the Assistant override.
    const assistantCalls = sender.calls.filter((call) => JSON.parse(call.body).type.startsWith("assistant."));
    expect(assistantCalls.length).toBeGreaterThan(0);
    for (const call of assistantCalls) expect(call.url).toBe(ASSISTANT_URL);

    // Provenance records which layer won.
    const rows = await db.client`
      SELECT event_type, destination_source, destination_resource_id
      FROM webhook_deliveries WHERE org_id = ${owner.body.organization.id} AND outcome = 'delivered'
    `;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.destination_source).toBe("assistant");
      expect(row.destination_resource_id).toBe(assistant.id);
    }
  });

  it("falls back to the organization when the Assistant has no override", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-fallback@example.com", "Routing Fallback");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    await setOrgDestination(app, owner.cookie, ORG_URL);
    await createAssistant(app, owner.cookie, "Unrouted");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");

    expect(destinations(sender)).toEqual([ORG_URL]);
    const [row] = await db.client`
      SELECT destination_source, destination_resource_id FROM webhook_deliveries
      WHERE org_id = ${orgId} AND outcome = 'delivered' LIMIT 1
    `;
    expect(row).toMatchObject({ destination_source: "organization", destination_resource_id: orgId });
  });

  it("uses the Assistant override even when the organization has no destination", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-only-assistant@example.com", "Routing Only Assistant");
    const assistant = await createAssistant(app, owner.cookie, "Solo");
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(destinations(sender)).toEqual([ASSISTANT_URL]);
  });

  it("reports no_destination when neither layer is configured", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-none@example.com", "Routing None");
    const db = app.get(Database);
    await createAssistant(app, owner.cookie, "Nowhere");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(sender.calls).toHaveLength(0);
    const [row] = await db.client`
      SELECT reason_code FROM webhook_deliveries WHERE org_id = ${owner.body.organization.id} LIMIT 1
    `;
    expect(row!.reason_code).toBe("no_destination");
  });

  it("never lets an unrelated Assistant's override capture an organization-scoped event", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-unrelated@example.com", "Routing Unrelated");
    await setOrgDestination(app, owner.cookie, ORG_URL);
    const assistant = await createAssistant(app, owner.cookie, "Has Override");
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);

    // A credential event is organization-scoped and must ignore the Assistant override,
    // even though an override exists elsewhere in the same organization.
    const created = await api(app).inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: owner.cookie },
      payload: { name: "Routing Cred", tokenUrl: "https://token.example.com/oauth", clientId: "cid", clientSecret: "secret", scope: "" },
    });
    expect(created.statusCode).toBe(201);

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");

    const credentialCall = sender.calls.find((call) => JSON.parse(call.body).type === "credential.created");
    expect(credentialCall, "credential.created must be delivered").toBeTruthy();
    expect(credentialCall!.url).toBe(ORG_URL);
  });

  it("falls back to the organization after the Assistant is deleted, keeping history valid", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-deleted@example.com", "Routing Deleted");
    const db = app.get(Database);
    await setOrgDestination(app, owner.cookie, ORG_URL);
    const assistant = await createAssistant(app, owner.cookie, "Doomed");
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);

    // Delete before the publisher ever runs, so the pending event outlives its Assistant.
    const deleted = await api(app).inject({
      method: "DELETE", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie: owner.cookie },
    });
    expect([200, 204]).toContain(deleted.statusCode);

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");

    // The events remain deliverable; only the destination layer changes.
    expect(sender.calls.length).toBeGreaterThan(0);
    expect(destinations(sender)).toEqual([ORG_URL]);
    // The routing identity itself is retained on the event -- deletion changes where an
    // event goes, never whether its history is valid.
    const [event] = await db.client`
      SELECT routing_assistant_id FROM outbox_events
      WHERE routing_assistant_id = ${assistant.id} LIMIT 1
    `;
    expect(event!.routing_assistant_id).toBe(assistant.id);
  });

  it("applies a destination change from the next attempt onward", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-change@example.com", "Routing Change");
    await setOrgDestination(app, owner.cookie, ORG_URL);
    const assistant = await createAssistant(app, owner.cookie, "Changing");

    const db = app.get(Database);
    const orgId = owner.body.organization.id as string;

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(destinations(sender)).toEqual([ORG_URL]);

    // An event is already waiting when the override is added: it must be resolved against
    // the configuration current at attempt-prep time, not whatever was set when it was made.
    await seedAssistantEvent(db, orgId, assistant.id, "evt-after-override");
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);
    await publisher(app, sender).runOnce("worker-2");
    expect(sender.calls.at(-1)!.url).toBe(ASSISTANT_URL);

    // Removing the override sends the next attempt back to the organization.
    await seedAssistantEvent(db, orgId, assistant.id, "evt-after-removal");
    await setAssistantOverride(app, owner.cookie, assistant.id, "");
    await publisher(app, sender).runOnce("worker-3");
    expect(sender.calls.at(-1)!.url).toBe(ORG_URL);
  });

  it("resolves replay against CURRENT routing, not the destination the original used", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-replay@example.com", "Routing Replay");
    const db = app.get(Database);
    await setOrgDestination(app, owner.cookie, ORG_URL);
    const assistant = await createAssistant(app, owner.cookie, "Replayed");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    expect(destinations(sender)).toEqual([ORG_URL]);

    const [event] = await db.client`
      SELECT id FROM outbox_events WHERE routing_assistant_id = ${assistant.id} ORDER BY created_at LIMIT 1
    `;

    // Configure an override AFTER the original delivery, then replay: the replay must use
    // the Assistant destination that is current now.
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);
    const replay = await api(app).inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-replays",
      headers: { cookie: owner.cookie }, payload: { outboxEventId: event!.id },
    });
    expect(replay.statusCode).toBe(202);
    await publisher(app, sender).runOnce("worker-2");
    expect(sender.calls.at(-1)!.url).toBe(ASSISTANT_URL);

    // Remove the override and replay again: it returns to the organization fallback.
    await setAssistantOverride(app, owner.cookie, assistant.id, "");
    const second = await api(app).inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-replays",
      headers: { cookie: owner.cookie }, payload: { outboxEventId: event!.id },
    });
    expect(second.statusCode).toBe(202);
    await publisher(app, sender).runOnce("worker-3");
    expect(sender.calls.at(-1)!.url).toBe(ORG_URL);
  });

  it("keeps subscription filtering authoritative regardless of the destination layer", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-subs@example.com", "Routing Subs");
    await api(app).inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: ORG_URL, subscribedEventTypes: ["call.queued"] },
    });
    const assistant = await createAssistant(app, owner.cookie, "Filtered");
    await setAssistantOverride(app, owner.cookie, assistant.id, ASSISTANT_URL);

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-1");
    // An Assistant override changes WHERE a deliverable event goes, never WHETHER it goes.
    expect(sender.calls).toHaveLength(0);
  });

  it("enforces Assistant-edit permission on the override, not the organization webhook permission", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-rbac@example.com", "Routing RBAC");
    const orgId = owner.body.organization.id as string;
    const db = app.get(Database);
    const assistant = await createAssistant(app, owner.cookie, "Guarded");

    const viewer = await signupWithRole(app, db, orgId, "routing-viewer@example.com", "Routing Viewer Org", "viewer");
    const billing = await signupWithRole(app, db, orgId, "routing-billing@example.com", "Routing Billing Org", "billing");
    const editor = await signupWithRole(app, db, orgId, "routing-editor@example.com", "Routing Editor Org", "editor");

    for (const [cookie, label] of [[viewer, "viewer"], [billing, "billing"]] as const) {
      const denied = await setAssistantOverride(app, cookie, assistant.id, ASSISTANT_URL);
      expect(denied.statusCode, `${label} must not set an Assistant override`).toBe(403);
    }
    // An editor may edit Assistants, so it may set the override -- the permission that
    // governs this is Assistant edit, not the organization webhook permission.
    expect((await setAssistantOverride(app, editor, assistant.id, ASSISTANT_URL)).statusCode).toBe(200);
  });

  it("rejects unsafe override URLs at configuration time", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "routing-ssrf@example.com", "Routing SSRF");
    const assistant = await createAssistant(app, owner.cookie, "Unsafe");

    for (const unsafe of [
      "http://example.com/hook",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://user:pass@example.com/hook",
      "https://example.com/hook#fragment",
      `https://example.com/${"x".repeat(4000)}`,
    ]) {
      const response = await setAssistantOverride(app, owner.cookie, assistant.id, unsafe);
      expect(response.statusCode, unsafe).toBe(422);
    }
    // An authenticated admin cannot store any of them, so delivery never has to trust one.
    const [row] = await app.get(Database).client`
      SELECT platform_webhook_url FROM assistants WHERE id = ${assistant.id}
    `;
    expect(row!.platform_webhook_url).toBe("");
  });

  it("cannot route one organization's event through another organization's Assistant", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const a = await signup(app, "routing-tenant-a@example.com", "Routing Tenant A");
    const b = await signup(app, "routing-tenant-b@example.com", "Routing Tenant B");
    const db = app.get(Database);
    const foreign = await createAssistant(app, b.cookie, "Foreign");

    // Org A cannot modify org B's Assistant, and the absence must read as not-found rather
    // than forbidden so it cannot confirm the resource exists.
    expect((await setAssistantOverride(app, a.cookie, foreign.id, ASSISTANT_URL)).statusCode).toBe(404);

    // Nor can a forged routing identity be persisted: the database rejects it outright.
    await expect(db.client`
      INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload, routing_assistant_id)
      VALUES ('evt-forged', ${a.body.organization.id}, 'assistant.updated', 'assistant', ${foreign.id}, '{}'::jsonb, ${foreign.id})
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps destinations separate across organizations under one publisher pass", async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const a = await signup(app, "routing-multi-a@example.com", "Routing Multi A");
    const b = await signup(app, "routing-multi-b@example.com", "Routing Multi B");
    await setOrgDestination(app, a.cookie, ORG_URL);
    await setOrgDestination(app, b.cookie, "https://org-b.example.com/hook");
    const assistantA = await createAssistant(app, a.cookie, "A");
    await setAssistantOverride(app, a.cookie, assistantA.id, ASSISTANT_URL);
    await createAssistant(app, b.cookie, "B");

    const sender = new CapturingSender();
    await publisher(app, sender).runOnce("worker-multi");

    // Every org-A event goes to A's Assistant override; every org-B event to B's org URL.
    for (const call of sender.calls) {
      const body = JSON.parse(call.body);
      if (body.payload?.id === assistantA.id || body.aggregateId === assistantA.id) {
        expect(call.url).toBe(ASSISTANT_URL);
      } else {
        expect([ORG_URL, "https://org-b.example.com/hook"]).toContain(call.url);
      }
    }
    expect(sender.calls.some((call) => call.url === "https://org-b.example.com/hook")).toBe(true);
    expect(sender.calls.some((call) => call.url === ASSISTANT_URL)).toBe(true);
  });
});
