import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

/**
 * The account security screens against the real server: confirming an address, recovering a password, and
 * a second factor from enrolment through to the next sign in.
 *
 * Every link used here is the one the server actually generated. The tokens are digests in their own
 * tables and cannot be read back, so they are taken from the queued message the same way a customer takes
 * them from their inbox -- which also proves the message was enqueued at all.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
const NEW_PASSWORD = "another-correct-horse-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
  return { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
}

/**
 * A value safe to place in the statement, checked rather than escaped.
 *
 * `psql -c` performs no `:'var'` interpolation, so the value has to be in the text. Everything this
 * suite looks up is a literal it generated itself -- a message kind or an address it invented -- so the
 * honest rule is that anything outside that alphabet is a bug in the test, not something to quote past.
 */
function literal(value: string): string {
  if (!/^[A-Za-z0-9._@+-]+$/.test(value)) throw new Error(`refusing to inline an unexpected value: ${value}`);
  return `'${value}'`;
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for account security E2E");
  return execFileSync("psql", [DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c", statement], { encoding: "utf8" }).trim();
}

/** The newest link of one kind sent to one address, read out of the outbox the server writes. */
function linkFromOutbox(kind: string, email: string): string {
  const body = query(
    `SELECT body_text FROM transactional_emails WHERE kind = ${literal(kind)}`
    + ` AND recipient_email = ${literal(email.toLowerCase())} ORDER BY created_at DESC LIMIT 1`,
  );
  expect(body, `no ${kind} message was queued for ${email}`).not.toBe("");
  const match = body.match(/https?:\/\/\S+\?token=[^\s"<]+/);
  expect(match, `no link in the ${kind} message for ${email}`).not.toBeNull();
  return match![0];
}

/** The same one-time code an authenticator app would show for this secret, right now. */
function totpCode(secret: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of secret.replace(/[\s=]/gu, "").toUpperCase()) {
    const index = alphabet.indexOf(char);
    expect(index, "setup key is not base32").toBeGreaterThan(-1);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff);
  return (binary % 1_000_000).toString().padStart(6, "0");
}

/**
 * Waits until the current 30-second step has passed.
 *
 * A code is bound to its step and a spent step is refused, so enrolling and then signing in within the
 * same half-minute would be replaying the same code -- which the server is right to refuse.
 */
async function waitForNextStep(): Promise<void> {
  const step = Math.floor(Date.now() / 1000 / 30);
  while (Math.floor(Date.now() / 1000 / 30) === step) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The path and query of a link, so the browser stays on the base URL this run is using. */
function relative(link: string): string {
  const url = new URL(link);
  return `${url.pathname}${url.search}`;
}

async function signupUnconfirmed(page: Page, prefix: string) {
  const account = identity(prefix);
  await page.goto("/signup");
  await page.getByLabel("First name").fill("Phase");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  return account;
}

async function login(page: Page, email: string, password = PASSWORD) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test.describe("account security", () => {
  test("an unconfirmed address is announced, and the emailed link confirms it", async ({ page }) => {
    const account = await signupUnconfirmed(page, "verify");

    const banner = page.getByText(/Confirm .*to start making changes/);
    await expect(banner).toBeVisible();
    await expect(page.getByText(account.email, { exact: false }).first()).toBeVisible();

    // The link from the message the signup transaction queued.
    await page.goto(relative(linkFromOutbox("email.verification", account.email)));
    await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();

    await page.getByRole("link", { name: "Go to the dashboard" }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await expect(page.getByText(/Confirm .*to start making changes/)).toHaveCount(0);
  });

  test("a resent link supersedes the first and still confirms the address", async ({ page }) => {
    const account = await signupUnconfirmed(page, "resend");
    const first = linkFromOutbox("email.verification", account.email);

    await page.getByRole("button", { name: "Resend link" }).click();
    await expect(page.getByText("New link sent — check your inbox.")).toBeVisible();

    const second = linkFromOutbox("email.verification", account.email);
    expect(second).not.toBe(first);

    // The superseded link is refused, and the current one works.
    await page.goto(relative(first));
    await expect(page.getByRole("heading", { name: "That link did not work" })).toBeVisible();
    await page.goto(relative(second));
    await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
  });

  test("a forgotten password is reset from the emailed link and signs every session out", async ({ page }) => {
    const account = await signupUnconfirmed(page, "reset");

    await page.goto("/forgot-password");
    await page.getByLabel("Email").fill(account.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByRole("heading", { name: "Check your inbox" })).toBeVisible();

    await page.goto(relative(linkFromOutbox("password.reset", account.email)));
    await page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel("Confirm new password").fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Set new password" }).click();
    await expect(page.getByRole("heading", { name: "Password changed" })).toBeVisible();

    // The session this browser held was revoked with the rest, so the dashboard sends us back to sign in.
    await page.goto("/");
    await page.waitForURL((url) => url.pathname === "/login");

    await login(page, account.email, NEW_PASSWORD);
    await page.waitForURL((url) => url.pathname !== "/login");
    // The reset proved the same mailbox control verification proves, so the address is confirmed too.
    await expect(page.getByText(/Confirm .*to start making changes/)).toHaveCount(0);
  });

  test("a second factor is enrolled once and then asked for at every sign in", async ({ page }) => {
    // Enrolment and the next sign in cannot share a time step, so this one waits out a step on purpose.
    test.setTimeout(120_000);
    const account = await signupUnconfirmed(page, "mfa");
    await page.goto(relative(linkFromOutbox("email.verification", account.email)));
    await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();

    await page.goto("/settings/security");
    await page.getByRole("button", { name: "Set up two-factor" }).click();

    const secret = (await page.getByText(/^[A-Z2-7]{32}$/).first().textContent())?.trim() ?? "";
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const enrolmentCode = totpCode(secret);
    await page.getByLabel("Code from your app").fill(enrolmentCode);
    await page.getByRole("button", { name: "Turn on" }).click();

    await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
    const codes = await page.locator("ul li").filter({ hasText: /^[A-Z2-7]{10}$/ }).allTextContents();
    expect(codes.length).toBe(10);
    // Shown, never stored: this origin's storage holds no copy of either the key or the codes.
    const persisted = await page.evaluate(() => JSON.stringify(window.localStorage));
    expect(persisted).not.toContain(secret);
    for (const code of codes) expect(persisted).not.toContain(code);

    await page.getByRole("button", { name: "I have saved them" }).click();
    await expect(page.getByText(/^On\. 10 recovery codes left\./)).toBeVisible();

    // Signing in again stops at the code, and the password alone installs no session. The cookie is
    // dropped rather than signed out through the menu: this test is about the next sign in, not about
    // which control ends a session.
    await page.context().clearCookies();
    await login(page, account.email);

    await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/login");

    // The code that completed enrolment is spent. Offering it again is refused, which is what stops a
    // code read over a shoulder from being worth anything seconds later.
    await page.getByLabel("Authentication code").fill(enrolmentCode);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/login");

    await waitForNextStep();
    await page.getByLabel("Authentication code").fill(totpCode(secret));
    await page.getByRole("button", { name: "Verify" }).click();
    await page.waitForURL((url) => url.pathname !== "/login");
    await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  });

  test("a recovery code signs in when the authenticator is gone, and is spent once", async ({ page }) => {
    const account = await signupUnconfirmed(page, "recovery");
    await page.goto(relative(linkFromOutbox("email.verification", account.email)));
    await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();

    await page.goto("/settings/security");
    await page.getByRole("button", { name: "Set up two-factor" }).click();
    const secret = (await page.getByText(/^[A-Z2-7]{32}$/).first().textContent())?.trim() ?? "";
    await page.getByLabel("Code from your app").fill(totpCode(secret));
    await page.getByRole("button", { name: "Turn on" }).click();
    await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
    const codes = await page.locator("ul li").filter({ hasText: /^[A-Z2-7]{10}$/ }).allTextContents();

    await page.context().clearCookies();
    await login(page, account.email);
    await page.getByLabel("Authentication code").fill(codes[0]!);
    await page.getByRole("button", { name: "Verify" }).click();
    await page.waitForURL((url) => url.pathname !== "/login");

    await page.goto("/settings/security");
    await expect(page.getByText(/^On\. 9 recovery codes left\./)).toBeVisible();

    // The same code a second time is refused: one use each, and no way back to the dashboard with it.
    await page.context().clearCookies();
    await login(page, account.email);
    await page.getByLabel("Authentication code").fill(codes[0]!);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/login");
  });
});
