import { expect, test, type Browser, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { confirmSignupEmails } from "./confirm-email";

/**
 * Membership across two real accounts: an invitation that is sent, opened from its own link, accepted,
 * and then governed — role changed, member removed, sessions ended.
 *
 * Both sides are real browser sessions against the real server. The invitation token is a digest in its
 * own table and cannot be read back, so the link is taken from the queued message, which also proves one
 * was enqueued at all.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
  return { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
}

/** Values this suite generates itself; anything else is a bug in the test, not something to quote past. */
function literal(value: string): string {
  if (!/^[A-Za-z0-9._@+-]+$/.test(value)) throw new Error(`refusing to inline an unexpected value: ${value}`);
  return `'${value}'`;
}

function invitationLink(email: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for membership E2E");
  const body = execFileSync(
    "psql",
    [
      DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c",
      "SELECT body_text FROM transactional_emails WHERE kind = 'organization.invitation'"
      + ` AND recipient_email = ${literal(email.toLowerCase())} ORDER BY created_at DESC LIMIT 1`,
    ],
    { encoding: "utf8" },
  ).trim();
  expect(body, `no invitation was queued for ${email}`).not.toBe("");
  const match = body.match(/https?:\/\/\S+\?token=[^\s"<]+/);
  expect(match, `no link in the invitation for ${email}`).not.toBeNull();
  const url = new URL(match![0]);
  return `${url.pathname}${url.search}`;
}

async function signup(page: Page, prefix: string) {
  const account = identity(prefix);
  await page.goto("/signup");
  await page.getByLabel("First name").fill("Phase");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  // The verification gate has its own suite; this one is about membership, so the address is confirmed
  // here exactly as clicking the emailed link confirms it, with the gate still on for the application.
  confirmSignupEmails();
  await page.reload();
  return account;
}

async function secondAccount(browser: Browser, prefix: string) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const account = await signup(page, prefix);
  return { context, page, account };
}

async function invite(page: Page, email: string, role: string) {
  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Add Member" }).click();
  await page.getByLabel("Invite Users").fill(email);
  // Exact: the organization switcher's name starts with the same letter run, and a loose match takes it.
  await page.getByRole("button", { name: "Role", exact: true }).click();
  await page.getByRole("option", { name: role }).click();
  await page.getByRole("button", { name: "Add invitation" }).click();
  await expect(page.getByText(`Invitation sent to ${email}.`)).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
}

test.describe("organization membership", () => {
  test("an invitation is sent, accepted from its own link, and the member appears in the roster", async ({ page, browser }) => {
    const owner = await signup(page, "orgowner");
    const invitee = await secondAccount(browser, "invitee");

    try {
      await invite(page, invitee.account.email, "Editor");
      await expect(page.getByText(invitee.account.email)).toBeVisible();

      await invitee.page.goto(invitationLink(invitee.account.email));
      await expect(invitee.page.getByRole("heading", { name: "You have been invited" })).toBeVisible();
      await invitee.page.getByRole("button", { name: "Accept invitation" }).click();
      await expect(invitee.page.getByRole("heading", { name: `You have joined ${owner.organization}` })).toBeVisible();

      // Joining does not move anyone: the invitee is still working in their own organization.
      await expect(invitee.page.getByText(new RegExp(`still working in ${invitee.account.organization}`))).toBeVisible();

      await page.reload();
      const row = page.locator("div").filter({ hasText: invitee.account.email }).last();
      await expect(row).toContainText("editor");
      // The invitation is answered, so it is no longer outstanding.
      await expect(page.getByRole("button", { name: "Resend" })).toHaveCount(0);
    } finally {
      await invitee.context.close();
    }
  });

  test("an invitation opened by the wrong account is refused", async ({ page, browser }) => {
    await signup(page, "wrongowner");
    const invited = identity("nobody");
    const stranger = await secondAccount(browser, "stranger");

    try {
      await invite(page, invited.email, "Viewer");

      await stranger.page.goto(invitationLink(invited.email));
      await stranger.page.getByRole("button", { name: "Accept invitation" }).click();

      await expect(stranger.page.getByRole("heading", { name: "That invitation cannot be used" })).toBeVisible();
      // The refusal says nothing about whether the invitation exists, and names the account in hand.
      await expect(stranger.page.getByText(stranger.account.email)).toBeVisible();
    } finally {
      await stranger.context.close();
    }
  });

  test("a role change and a removal reach the member's own session", async ({ page, browser }) => {
    const owner = await signup(page, "roleowner");
    const member = await secondAccount(browser, "member");

    try {
      await invite(page, member.account.email, "Admin");
      await member.page.goto(invitationLink(member.account.email));
      await member.page.getByRole("button", { name: "Accept invitation" }).click();
      await member.page.getByRole("button", { name: `Switch to ${owner.organization}` }).click();
      await member.page.waitForURL((url) => url.pathname === "/");

      // As an admin they manage members; the screen is theirs.
      await member.page.goto("/settings/members");
      await expect(member.page.getByRole("button", { name: "Add Member" })).toBeVisible();

      await page.reload();
      await page.getByRole("button", { name: `Role for ${member.account.email}` }).click();
      await page.getByRole("option", { name: "Viewer" }).click();

      // The rule is the server's, so it reaches a session that was already open.
      await member.page.reload();
      await expect(member.page.getByText(/limited to owners and admins/)).toBeVisible();

      await page.getByRole("button", { name: `Remove ${member.account.email}` }).click();
      await page.getByRole("dialog", { name: "Remove member" }).getByRole("button", { name: "Remove member" }).click();
      // Off the roster -- the row and everything that acts on it are gone.
      await expect(page.getByRole("button", { name: `Remove ${member.account.email}` })).toHaveCount(0);
      await expect(page.getByRole("button", { name: `Role for ${member.account.email}` })).toHaveCount(0);
      // Still in the invitation history, on purpose: an administrator can see what became of an address
      // they invited instead of watching the record disappear.
      await expect(page.getByText("Earlier invitations")).toBeVisible();

      // Their session in this organization ended with the membership, so the dashboard sends them to
      // sign in rather than showing an organization they no longer belong to.
      await member.page.goto("/settings/members");
      await member.page.waitForURL((url) => url.pathname === "/login");
    } finally {
      await member.context.close();
    }
  });

  test("requiring a second factor tells every member who lacks one", async ({ page, browser }) => {
    const owner = await signup(page, "mfaowner");
    const member = await secondAccount(browser, "mfamember");

    try {
      await invite(page, member.account.email, "Editor");
      await member.page.goto(invitationLink(member.account.email));
      await member.page.getByRole("button", { name: "Accept invitation" }).click();
      await member.page.getByRole("button", { name: `Switch to ${owner.organization}` }).click();
      await member.page.waitForURL((url) => url.pathname === "/");

      await page.goto("/settings/members");
      await page.getByRole("switch", { name: "Require two-factor authentication" }).click();
      await expect(page.getByText("Required for every member.")).toBeVisible();

      await member.page.reload();
      await expect(member.page.getByText(/requires two-factor authentication/)).toBeVisible();
      await expect(member.page.getByRole("link", { name: "Set up now" })).toBeVisible();
    } finally {
      await member.context.close();
    }
  });
});
