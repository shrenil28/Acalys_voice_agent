import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

/**
 * Real browser + real gateway + real backend coverage for the Assistant webhook override.
 *
 * Phase 2C.2 shipped a broken API path that mocked component tests could not see, so every
 * server-connected surface now needs a path exercised against the actual stack.
 *
 * These drive the override through the SAME same-origin gateway the dashboard uses
 * (/api/acalys/...), from a real authenticated browser session, so a wrong client path,
 * broken gateway forwarding, cookie/origin failure or missing permission would all fail
 * here rather than reaching a user.
 *
 * One test drives the real Assistant editor end to end now that the Assistants dashboard
 * loads from the API; the others drive the gateway contract directly so a wrong client
 * path, broken forwarding or missing permission fails here rather than reaching a user.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sql(statement: string): void {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for Assistant webhook E2E fixtures");
  execFileSync("psql", [DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: "pipe" });
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for Assistant webhook E2E fixtures");
  return execFileSync("psql", [DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c", statement], { encoding: "utf8" }).trim();
}

/**
 * Signing up leaves an account whose address is not yet confirmed, and production readiness R3 slice 2
 * refuses every change from one. This suite is about the flow it names, so the address is confirmed here --
 * exactly as clicking the emailed link does -- while the gate stays on for the whole application.
 */
async function signup(page: Page, prefix: string)  {
  const created = await signupUnconfirmed(page, prefix);
  confirmSignupEmails();
  return created;
}

async function signupUnconfirmed(page: Page, prefix: string)  {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
  const account = { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
  await page.goto("/signup");
  await page.getByLabel("First name").fill("Routing");
  await page.getByLabel("Last name").fill("Operator");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  return account;
}

/** Create an Assistant through the real gateway, exactly as the dashboard would. */
async function createAssistant(page: Page, name: string): Promise<string> {
  const created = await page.evaluate(async (assistantName) => {
    const response = await fetch("/api/acalys/assistants", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: assistantName }),
    });
    return { status: response.status, body: await response.json() };
  }, name);
  expect(created.status).toBe(201);
  return created.body.id as string;
}

const OVERRIDE_URL = "https://assistant-hooks.example.com/events";
const ORG_URL = "https://org-hooks.example.com/events";


/** PATCH an Assistant through the same-origin gateway the dashboard uses. */
async function patchAssistant(page: Page, assistantId: string, payload: Record<string, unknown>) {
  return page.evaluate(async ({ id, body }) => {
    const response = await fetch(`/api/acalys/assistants/${id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }, { id: assistantId, body: payload });
}

async function getAssistant(page: Page, assistantId: string) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/acalys/assistants/${id}`, { credentials: "include", cache: "no-store" });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }, assistantId);
}

/** The destination the resolver would choose, expressed as the same Assistant-then-org rule. */
function resolvedDestination(orgId: string, assistantId: string): string {
  return query(`
    SELECT COALESCE(NULLIF(a.platform_webhook_url, ''), o.default_server_url)
    FROM organizations o
    LEFT JOIN assistants a ON a.id = ${sqlLiteral(assistantId)} AND a.deleted_at IS NULL
    WHERE o.id = ${sqlLiteral(orgId)}
  `);
}

test.describe.serial("production Assistant webhook destination override", () => {
  test("configures the override through the real Assistant editor", async ({ page }) => {
    const account = await signup(page, "assistant-override-ui");
    const orgId = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(account.organization)} LIMIT 1`);
    const assistantId = await createAssistant(page, "Editor Target");
    sql(`UPDATE organizations SET default_server_url = ${sqlLiteral(ORG_URL)} WHERE id = ${sqlLiteral(orgId)}`);

    // The Assistant created through the API must now appear in the dashboard list.
    await page.goto("/assistants");
    await expect(page.getByText("Editor Target").first()).toBeVisible({ timeout: 15_000 });
    await page.getByText("Editor Target").first().click();

    await page.getByRole("tab", { name: /advanced/i }).click();
    // Its own section, not nested inside the Vapi-shaped "Webhook Server" card.
    await page.getByRole("button", { name: /acalys platform events/i }).click();

    const inherit = page.getByLabel("Use organization default");
    await expect(inherit).toBeVisible({ timeout: 15_000 });
    await expect(inherit).toBeChecked();

    await page.getByLabel("Send this Assistant's events somewhere else").check();
    await page.getByLabel("Assistant platform webhook URL").fill(OVERRIDE_URL);
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Persisted through the real gateway, not held in component state.
    await expect
      .poll(() => query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(assistantId)}`), { timeout: 15_000 })
      .toBe(OVERRIDE_URL);
    expect(resolvedDestination(orgId, assistantId)).toBe(OVERRIDE_URL);
  });

  test("sets, persists and clears the override through the real gateway", async ({ page }) => {
    const account = await signup(page, "assistant-override");
    const orgId = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(account.organization)} LIMIT 1`);
    const assistantId = await createAssistant(page, "Override Target");
    sql(`UPDATE organizations SET default_server_url = ${sqlLiteral(ORG_URL)} WHERE id = ${sqlLiteral(orgId)}`);

    // A new Assistant inherits the organization destination.
    expect(query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(assistantId)}`)).toBe("");

    const applied = await patchAssistant(page, assistantId, { platformWebhookUrl: OVERRIDE_URL });
    expect(applied.status).toBe(200);
    // The API reports the new value, and it is genuinely persisted.
    expect(applied.body.platformWebhookUrl).toBe(OVERRIDE_URL);
    expect(query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(assistantId)}`)).toBe(OVERRIDE_URL);

    // Reading it back through the gateway in a fresh request proves it is stored server-side
    // rather than held in client state.
    const reread = await getAssistant(page, assistantId);
    expect(reread.status).toBe(200);
    expect(reread.body.platformWebhookUrl).toBe(OVERRIDE_URL);

    // Resolution now prefers the Assistant layer for this Assistant's events.
    expect(resolvedDestination(orgId, assistantId)).toBe(OVERRIDE_URL);

    // Clearing returns routing to the organization default.
    const cleared = await patchAssistant(page, assistantId, { platformWebhookUrl: "" });
    expect(cleared.status).toBe(200);
    expect(query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(assistantId)}`)).toBe("");
    expect(resolvedDestination(orgId, assistantId)).toBe(ORG_URL);

    // Both configuration changes are auditable.
    expect(Number(query(`
      SELECT count(*)::int FROM audit_events
      WHERE org_id = ${sqlLiteral(orgId)} AND action = 'assistant.platform_webhook.updated'
    `))).toBe(2);
  });

  test("rejects an unsafe override URL through the real API rather than storing it", async ({ page }) => {
    const account = await signup(page, "assistant-override-ssrf");
    const orgId = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(account.organization)} LIMIT 1`);
    const assistantId = await createAssistant(page, "Unsafe Target");

    for (const unsafe of [
      "https://127.0.0.1/hook",
      "http://example.com/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://user:pass@example.com/hook",
      "https://[::1]/hook",
    ]) {
      const response = await patchAssistant(page, assistantId, { platformWebhookUrl: unsafe });
      expect(response.status, unsafe).toBe(422);
    }

    // Nothing unsafe reached storage, so the delivery path never has to trust one.
    expect(query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(assistantId)}`)).toBe("");
    expect(Number(query(`
      SELECT count(*)::int FROM audit_events
      WHERE org_id = ${sqlLiteral(orgId)} AND action = 'assistant.platform_webhook.updated'
    `))).toBe(0);
  });

  test("does not let one organization set an override on another organization's Assistant", async ({ page, browser }) => {
    const victim = await signup(page, "assistant-override-victim");
    const victimAssistant = await createAssistant(page, "Victim Assistant");

    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const attackerPage = await context.newPage();
    await signup(attackerPage, "assistant-override-attacker");
    const attempt = await patchAssistant(attackerPage, victimAssistant, { platformWebhookUrl: OVERRIDE_URL });
    // Not-found rather than forbidden, so the response cannot confirm the Assistant exists.
    expect(attempt.status).toBe(404);
    await context.close();

    expect(query(`SELECT platform_webhook_url FROM assistants WHERE id = ${sqlLiteral(victimAssistant)}`)).toBe("");
    expect(victim.organization.length).toBeGreaterThan(0);
  });
});
