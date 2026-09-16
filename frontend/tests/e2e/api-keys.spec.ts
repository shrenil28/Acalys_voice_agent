import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

/**
 * Real browser + real gateway + real backend coverage for the API Keys page.
 *
 * This page previously minted keys with `crypto.randomUUID()` into localStorage, so a user
 * could copy a credential-shaped string that authenticated nothing. Component tests with a
 * mocked API cannot tell a real key from an invented one, so the assertions here read
 * PostgreSQL and then actually authenticate with the issued key.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
/**
 * The public Bearer API is NOT behind the dashboard gateway: the gateway forwards
 * `/dashboard/v1/*` for cookie-authenticated dashboard traffic, while API keys authenticate
 * against the backend's public routes. Calling it from Node rather than from the page also
 * avoids a cross-origin request the browser would refuse.
 */
const BACKEND_URL = process.env.ACALYS_E2E_BACKEND_URL ?? "http://127.0.0.1:4100";

async function callPublicApi(token: string): Promise<number> {
  const context = await playwrightRequest.newContext({ baseURL: BACKEND_URL });
  try {
    const response = await context.get("/assistant", { headers: { authorization: `Bearer ${token}` } });
    return response.status();
  } finally {
    await context.dispose();
  }
}
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for API key E2E");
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
  await page.getByLabel("First name").fill("Key");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  return account;
}

async function createKeyThroughUi(page: Page, name: string) {
  await page.goto("/org/api-keys");
  await page.getByRole("button", { name: "Add Key" }).first().click({ timeout: 15_000 });
  await page.getByLabel(/name/i).fill(name);
  await page.getByRole("button", { name: /Create .* Token/ }).click();
}

test.describe.serial("organization API keys", () => {
  test("issues a key that actually authenticates against the API", async ({ page }) => {
    const account = await signup(page, "api-keys-real");
    const orgId = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(account.organization)} LIMIT 1`);

    await createKeyThroughUi(page, "Production");

    // The key exists server-side, not just in the page.
    await expect
      .poll(() => query(`SELECT count(*)::int FROM api_keys WHERE org_id = ${sqlLiteral(orgId)} AND name = 'Production'`), { timeout: 15_000 })
      .toBe("1");

    // The disclosed secret must work as a bearer token. This is the assertion the old
    // localStorage implementation could never have passed.
    await expect(page.getByLabel("Reveal key")).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Reveal key").click();
    const secret = (await page.locator("span.font-mono").first().innerText()).trim();
    expect(secret).toMatch(/^ak_live_/);

    expect(await callPublicApi(secret)).toBe(200);
    // A tampered secret must not authenticate, or the check above proves nothing.
    expect(await callPublicApi(`${secret}tampered`)).toBe(401);
  });

  test("never persists a key to browser storage and cannot re-reveal it after reload", async ({ page }) => {
    await signup(page, "api-keys-storage");
    await createKeyThroughUi(page, "Ephemeral");
    await expect(page.getByLabel("Reveal key")).toBeVisible({ timeout: 15_000 });

    const stored = await page.evaluate(() => {
      const found: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const name = window.localStorage.key(i);
        if (name) found.push(`${name}=${window.localStorage.getItem(name) ?? ""}`);
      }
      return found.join("\n");
    });
    expect(stored).not.toContain("ak_live_");

    // The server stores only the prefix, so a reload must leave nothing to reveal.
    await page.reload();
    await expect(page.getByText("Ephemeral")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel("Reveal key")).toHaveCount(0);
  });

  test("revokes a key so it stops authenticating but stays visible", async ({ page }) => {
    const account = await signup(page, "api-keys-revoke");
    const orgId = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(account.organization)} LIMIT 1`);
    await createKeyThroughUi(page, "Doomed");
    await expect(page.getByLabel("Reveal key")).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Reveal key").click();
    const secret = (await page.locator("span.font-mono").first().innerText()).trim();

    await page.getByLabel("Revoke Doomed").click();
    await expect
      .poll(() => query(`SELECT (revoked_at IS NOT NULL)::text FROM api_keys WHERE org_id = ${sqlLiteral(orgId)} AND name = 'Doomed'`), { timeout: 15_000 })
      .toBe("true");

    // Revoked, not deleted: the audit history stays explicable.
    expect(query(`SELECT count(*)::int FROM api_keys WHERE org_id = ${sqlLiteral(orgId)} AND name = 'Doomed'`)).toBe("1");
    await expect(page.getByText("Revoked")).toBeVisible({ timeout: 15_000 });

    expect(await callPublicApi(secret)).toBe(401);
  });

  test("does not expose another organization's keys", async ({ page, browser }) => {
    const victim = await signup(page, "api-keys-victim");
    const victimOrg = query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(victim.organization)} LIMIT 1`);
    await createKeyThroughUi(page, "Victim Key");
    await expect
      .poll(() => query(`SELECT count(*)::int FROM api_keys WHERE org_id = ${sqlLiteral(victimOrg)}`), { timeout: 15_000 })
      .toBe("1");

    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const attacker = await context.newPage();
    await signup(attacker, "api-keys-attacker");
    await attacker.goto("/org/api-keys");
    await expect(attacker.getByText("Victim Key")).toHaveCount(0);

    const listed = await attacker.evaluate(async () => {
      const response = await fetch("/api/acalys/api-keys", { credentials: "include" });
      return (await response.json()) as unknown[];
    });
    expect(listed).toEqual([]);
    await context.close();
  });
});
