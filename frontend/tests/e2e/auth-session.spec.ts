import { expect, request as playwrightRequest, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? "https://localhost:3443";
const BACKEND_URL = process.env.ACALYS_E2E_BACKEND_URL ?? "http://127.0.0.1:4100";
const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PID_FILE = process.env.ACALYS_E2E_BACKEND_PID_FILE ?? "/tmp/acalys-e2e-backend.pid";
const BACKEND_LOG = process.env.ACALYS_E2E_BACKEND_LOG ?? "/tmp/acalys-e2e-backend.log";
const BACKEND_DIR = process.env.ACALYS_E2E_BACKEND_DIR ?? path.resolve(process.cwd(), "../backend");
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
  return { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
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
  const account = identity(prefix);
  await page.goto("/signup");
  await page.getByLabel("First name").fill("Phase");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  return account;
}

async function login(page: Page, email: string, next?: string) {
  await page.goto(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function sessionInfo(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/acalys/auth/session", { credentials: "include", cache: "no-store" });
    return { status: response.status, body: await response.json().catch(() => null) };
  });
}

async function apiPost(page: Page, route: string, body?: unknown) {
  return page.evaluate(async ({ route, body }) => {
    const response = await fetch(`/api/acalys${route}`, {
      method: "POST",
      credentials: "include",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { route, body });
}

async function createOrganizationUi(page: Page, currentName: string, newName: string) {
  await page.getByRole("button", { name: currentName }).first().click();
  await page.getByRole("button", { name: "Switch organization" }).click();
  await page.getByRole("button", { name: "Create Organization" }).click();
  await page.getByLabel("Organization Name").fill(newName);
  await page.getByRole("button", { name: "Create & Switch" }).click();
  await expect(page.getByRole("button", { name: newName }).first()).toBeVisible();
}

async function switchOrganizationUi(page: Page, currentName: string, targetName: string) {
  await page.getByRole("button", { name: currentName }).first().click();
  await page.getByRole("button", { name: "Switch organization" }).click();

  const switchResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST" && url.pathname === "/api/acalys/auth/switch-organization";
  });
  await page.getByRole("button", { name: new RegExp(targetName) }).click();
  const switchResponse = await switchResponsePromise;
  expect(switchResponse.status()).toBe(200);

  await expect
    .poll(async () => {
      const current = await sessionInfo(page);
      return current.status === 200 ? current.body.organization.name : null;
    })
    .toBe(targetName);
  await expect(page.locator(".sidebar-org-name").filter({ hasText: targetName })).toBeVisible();
}

async function sessionCookie(context: BrowserContext) {
  const cookies = await context.cookies(BASE_URL);
  const cookie = cookies.find((item) => item.name.includes("acalys_session"));
  expect(cookie, "dashboard session cookie").toBeDefined();
  return cookie!;
}

function sql(statement: string) {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for auth E2E database assertions");
  execFileSync("psql", [DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: "pipe" });
}

const PG_INTERVAL = /^[0-9]+ (minutes?|hours?)$/;

/**
 * Construct a session fixture that already looks old, without rewriting a live
 * session's history. `auth_sessions` is PostgreSQL-lifecycle-enforced: identity
 * and absolute lifetime (created_at/expires_at) are immutable and last_seen_at
 * can only move forward, so an UPDATE that backdates them is correctly rejected
 * ("auth session identity and absolute lifetime are immutable"). This instead
 * atomically replaces the row -- same id/token_hash so the browser's existing
 * cookie stays valid -- with one whose timestamps were already old when it was
 * created, which the lifecycle trigger only constrains going forward from.
 */
function ageSession(id: string, options: { createdAgo: string; lastSeenAgo: string; expiresAgo?: string; expiresIn?: string }) {
  const { createdAgo, lastSeenAgo, expiresAgo, expiresIn } = options;
  for (const value of [createdAgo, lastSeenAgo, expiresAgo, expiresIn]) {
    if (value !== undefined && !PG_INTERVAL.test(value)) throw new Error(`Invalid interval literal: ${value}`);
  }
  if ((expiresAgo === undefined) === (expiresIn === undefined)) {
    throw new Error("ageSession requires exactly one of expiresAgo/expiresIn");
  }
  const expiresAt = expiresAgo !== undefined ? `now() - interval '${expiresAgo}'` : `now() + interval '${expiresIn}'`;
  sql(`
    WITH old AS (
      DELETE FROM auth_sessions WHERE id = '${id}' RETURNING *
    )
    INSERT INTO auth_sessions (id, token_hash, user_id, org_id, state, ip_hash, user_agent, expires_at, last_seen_at, revoked_at, created_at, updated_at)
    SELECT id, token_hash, user_id, org_id, state, ip_hash, user_agent,
           ${expiresAt},
           now() - interval '${lastSeenAgo}',
           revoked_at,
           now() - interval '${createdAgo}',
           now()
    FROM old
  `);
}

function safeSessionId(value: unknown): string {
  if (typeof value !== "string" || !/^sess_[0-9a-hjkmnp-tv-z]{26}$/.test(value)) throw new Error("Invalid session id returned by server");
  return value;
}

async function expectStableLogin(page: Page) {
  await page.waitForURL((url) => url.pathname === "/login");
  await expect(page.getByRole("heading", { name: "Sign into your account" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(new URL(page.url()).pathname).toBe("/login");
}

async function secondSession(browser: Browser, email: string) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await login(page, email);
  await page.waitForURL((url) => url.pathname !== "/login");
  return { context, page };
}

async function waitForBackend(up: boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BACKEND_URL}/livez`);
      if (up && response.ok) return;
    } catch {
      if (!up) return;
    }
    if (!up) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend did not become ${up ? "ready" : "unavailable"} within ${timeoutMs}ms`);
}

async function stopBackend() {
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error("Invalid backend PID file");
  process.kill(pid, "SIGTERM");
  await waitForBackend(false);
}

async function restartBackend() {
  appendFileSync(BACKEND_LOG, "\n--- Playwright controlled backend restart ---\n");
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: BACKEND_DIR,
    env: { ...process.env, NODE_ENV: "production" },
    detached: true,
    stdio: "ignore",
  });
  if (!child.pid) throw new Error("Failed to restart backend");
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));
  await waitForBackend(true);
}

test.describe.serial("production auth/session stack", () => {
  test("signup authenticates the real dashboard and stores only an HttpOnly browser cookie", async ({ page, context }) => {
    const account = await signup(page, "signup");
    const current = await sessionInfo(page);
    expect(current.status).toBe(200);
    expect(current.body.organization.name).toBe(account.organization);

    const cookie = await sessionCookie(context);
    expect(cookie.httpOnly).toBe(true);
    expect(await page.evaluate(() => document.cookie)).not.toContain(cookie.name);
    expect(readFileSync(BACKEND_LOG, "utf8").includes(cookie.value)).toBe(false);
  });

  test("logout returns to login and the same account can authenticate again", async ({ page }) => {
    const account = await signup(page, "logout-login");
    await page.getByRole("button", { name: account.organization }).first().click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expectStableLogin(page);
    await login(page, account.email);
    await page.waitForURL((url) => url.pathname !== "/login");
    await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  });

  test("login next restores the exact safe deep-link destination", async ({ page }) => {
    const account = await signup(page, "next-login");
    await apiPost(page, "/auth/logout");
    // A backed screen with a query string: Metrics, the previous target, is hidden until its API exists (R5).
    await login(page, account.email, "/logs?tab=Calls");
    await page.waitForURL((url) => url.pathname === "/logs" && url.searchParams.get("tab") === "Calls");
  });

  test("invalid credentials remain unauthenticated with the existing visible error", async ({ page }) => {
    const account = identity("invalid-login");
    await page.goto("/login");
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password").fill("definitely-wrong");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const authAlert = page.getByRole("alert").filter({ hasText: "Email or password is incorrect." });
    await expect(authAlert).toContainText("Email or password is incorrect.");
    expect(new URL(page.url()).pathname).toBe("/login");
  });

  test("revoking the current exposed session returns the browser to login without a redirect loop", async ({ page }) => {
    await signup(page, "revoke-current");
    const current = await sessionInfo(page);
    const id = safeSessionId(current.body.session.id);
    const revoke = await page.evaluate(async (sessionId) => {
      const response = await fetch(`/api/acalys/auth/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", credentials: "include" });
      return response.status;
    }, id);
    expect(revoke).toBe(200);
    await page.reload();
    await expectStableLogin(page);
  });

  test("absolute-expired session returns to login without a redirect loop", async ({ page }) => {
    await signup(page, "absolute-expiry");
    const current = await sessionInfo(page);
    const id = safeSessionId(current.body.session.id);
    ageSession(id, { createdAgo: "2 hours", lastSeenAgo: "90 minutes", expiresAgo: "60 minutes" });
    await page.reload();
    await expectStableLogin(page);
  });

  test("idle-expired session returns to login without a redirect loop", async ({ page }) => {
    await signup(page, "idle-expiry");
    const current = await sessionInfo(page);
    const id = safeSessionId(current.body.session.id);
    ageSession(id, { createdAgo: "2 hours", lastSeenAgo: "20 minutes", expiresIn: "1 hour" });
    await page.reload();
    await expectStableLogin(page);
  });

  test("organization switch updates the visible organization and makes the old cookie unusable", async ({ page, context }) => {
    const account = await signup(page, "org-switch");
    const secondName = `Second ${Date.now()}`;
    await createOrganizationUi(page, account.organization, secondName);
    const beforeSwitch = await sessionCookie(context);
    await switchOrganizationUi(page, secondName, account.organization);
    const afterSwitch = await sessionCookie(context);
    expect(afterSwitch.value).not.toBe(beforeSwitch.value);

    const oldClient = await playwrightRequest.newContext({
      baseURL: BASE_URL,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: { cookie: `${beforeSwitch.name}=${beforeSwitch.value}` },
    });
    try {
      const response = await oldClient.get("/api/acalys/auth/session");
      expect(response.status()).toBe(401);
    } finally {
      await oldClient.dispose();
    }
  });

  test("organization creation creates and atomically switches into the new visible organization", async ({ page }) => {
    const account = await signup(page, "org-create");
    const newName = `Created ${Date.now()}`;
    const before = await sessionInfo(page);
    await createOrganizationUi(page, account.organization, newName);
    const after = await sessionInfo(page);
    expect(after.status).toBe(200);
    expect(after.body.organization.name).toBe(newName);
    expect(after.body.session.id).not.toBe(before.body.session.id);
    expect(after.body.organizations.map((org: { name: string }) => org.name)).toContain(newName);
  });

  test("logout-all invalidates another live browser context for the same account", async ({ page, browser }) => {
    const account = await signup(page, "logout-all");
    const other = await secondSession(browser, account.email);
    try {
      expect((await sessionInfo(other.page)).status).toBe(200);
      const result = await apiPost(page, "/auth/logout-all");
      expect(result.status).toBe(200);
      expect(result.body.revokedCount).toBeGreaterThanOrEqual(2);
      await other.page.reload();
      await expectStableLogin(other.page);
    } finally {
      await other.context.close();
    }
  });

  test("session management API can revoke another browser session without exposing its raw token", async ({ page, browser }) => {
    const account = await signup(page, "session-management");
    const other = await secondSession(browser, account.email);
    try {
      const otherInfo = await sessionInfo(other.page);
      const otherSessionId = safeSessionId(otherInfo.body.session.id);
      const result = await page.evaluate(async (sessionId) => {
        const list = await fetch("/api/acalys/auth/sessions", { credentials: "include" });
        const body = await list.json();
        const revoke = await fetch(`/api/acalys/auth/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", credentials: "include" });
        return { listStatus: list.status, sessions: body, revokeStatus: revoke.status, revokeBody: await revoke.json() };
      }, otherSessionId);
      expect(result.listStatus).toBe(200);
      expect(result.sessions.some((item: { id: string }) => item.id === otherSessionId)).toBe(true);
      expect(JSON.stringify(result.sessions)).not.toContain("token");
      expect(result.revokeStatus).toBe(200);
      expect(result.revokeBody.current).toBe(false);
      await other.page.reload();
      await expectStableLogin(other.page);
    } finally {
      await other.context.close();
    }
  });

  test("real frontend gateway accepts a same-origin authenticated mutation and rejects forged cross-origin unsafe requests", async ({ page, context }) => {
    await signup(page, "gateway-origin");
    const sameOriginName = `Gateway ${Date.now()}`;
    const accepted = await apiPost(page, "/auth/create-organization", { name: sameOriginName });
    expect(accepted.status).toBe(200);
    expect(accepted.body.organization.name).toBe(sameOriginName);
    await page.reload();
    await expect(page.getByRole("button", { name: sameOriginName }).first()).toBeVisible();

    const cookie = await sessionCookie(context);
    const forged = await playwrightRequest.newContext({
      baseURL: BASE_URL,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: {
        origin: "https://evil.example",
        cookie: `${cookie.name}=${cookie.value}`,
        "content-type": "application/json",
      },
    });
    try {
      const response = await forged.post("/api/acalys/auth/create-organization", { data: { name: "Forged Origin Workspace" } });
      expect(response.status()).toBe(403);
    } finally {
      await forged.dispose();
    }
    const stillCurrent = await sessionInfo(page);
    expect(stillCurrent.status).toBe(200);
    expect(stillCurrent.body.organization.name).toBe(sameOriginName);
    expect(stillCurrent.body.organizations.map((org: { name: string }) => org.name)).not.toContain("Forged Origin Workspace");
  });

  test("control-plane outage renders unavailable state and Retry recovers after the built backend restarts", async ({ page }) => {
    const account = await signup(page, "backend-recovery");
    await stopBackend();
    try {
      await page.reload();
      await expect(page.getByRole("heading", { name: "Acalys control plane is unavailable" })).toBeVisible({ timeout: 20_000 });
      await restartBackend();
      await page.getByRole("button", { name: /Retry connection/i }).click();
      await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible({ timeout: 20_000 });
      expect((await sessionInfo(page)).status).toBe(200);
    } catch (error) {
      try { await restartBackend(); } catch { /* CI cleanup reports the primary failure. */ }
      throw error;
    }
  });
});