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
    expect(json(response)).toEqual({ defaultServerUrl: "", hasSigningSecret: false });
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
    expect(json(valid)).toEqual({ defaultServerUrl: "https://hooks.example.com/acalys" });

    const read = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
    });
    expect(json(read)).toMatchObject({ defaultServerUrl: "https://hooks.example.com/acalys" });

    const cleared = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: "/dashboard/v1/organization/webhook-settings", headers: { cookie: owner.cookie },
      payload: { defaultServerUrl: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(json(cleared)).toEqual({ defaultServerUrl: "" });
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

    await db.db.insert(outboxEvents).values({ id: "evt-rotate-1", orgId, eventType: "test.rotate", aggregateType: "test", aggregateId: "a", payload: {} });
    await publisher.runOnce("worker-rotate-1");
    const firstSignature = sender.calls[0]!.headers["x-acalys-signature"];

    const rotate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/organization/webhook-settings/rotate-secret", headers: { cookie: owner.cookie },
    });
    expect(rotate.statusCode).toBe(200);
    expect(rotate.headers["cache-control"]).toContain("no-store");
    const rotated = json<{ signingSecret: string }>(rotate);
    expect(rotated.signingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await db.db.insert(outboxEvents).values({ id: "evt-rotate-2", orgId, eventType: "test.rotate", aggregateType: "test", aggregateId: "b", payload: {} });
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
      await db.db.insert(outboxEvents).values({ id: `evt-list-${i}`, orgId, eventType: "test.list", aggregateType: "test", aggregateId: String(i), payload: {} });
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
    await db.db.insert(outboxEvents).values({ id: "evt-tenant-a", orgId: orgA.body.organization.id, eventType: "test.tenant", aggregateType: "test", aggregateId: "a", payload: {} });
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
    await db.db.insert(outboxEvents).values({ id: "evt-skip-1", orgId, eventType: "test.skip", aggregateType: "test", aggregateId: "a", payload: {} });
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
    await db.db.insert(outboxEvents).values({ id: "evt-append-1", orgId, eventType: "test.append", aggregateType: "test", aggregateId: "a", payload: {} });
    const sender = new CapturingSender();
    await new OutboxPublisherService(db, app.get(EncryptionService), sender).runOnce("worker-append-1");

    const [row] = await db.client<{ id: string }[]>`SELECT id FROM webhook_deliveries WHERE org_id = ${orgId}`;
    expect(row?.id).toBeTruthy();
    await expect(db.client`UPDATE webhook_deliveries SET reason = 'forged' WHERE id = ${row!.id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db.client`DELETE FROM webhook_deliveries WHERE id = ${row!.id}`).rejects.toMatchObject({ code: "23514" });
  });
});
