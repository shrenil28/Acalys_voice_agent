import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";

/**
 * The invariant, proved in a real browser:
 *
 *   A Squad the user builds is organization state on the server, not browser state.
 *
 * Squads used to live in `localStorage`, so a Squad built on one machine did not exist on any
 * other and vanished when site data was cleared. Unit tests cover the request mapping; what
 * they cannot show is that the editor actually calls the API and that a reload -- in a browser
 * with NO stored state at all -- shows the same graph back.
 */

const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now().toString(36)}-${serial}`;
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
  await page.getByLabel("First name").fill("Squad");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible({
    timeout: 20_000,
  });
  return account;
}

/** Creates an Assistant through the API, which is fixture setup rather than what is under test. */
async function createAssistant(page: Page, name: string): Promise<string> {
  const created = await page.evaluate(async (assistantName) => {
    const response = await fetch("/api/acalys/assistants", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: assistantName }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, name);
  expect(created.status).toBe(201);
  return created.body.id as string;
}

/** What the server actually holds, read back independently of anything the editor is showing. */
/**
 * The Squads the SERVER holds, as the browser can see them.
 *
 * Returns `[]` rather than whatever a non-OK response carried. Callers poll this waiting for a
 * Squad to appear, and a body that is not a list -- an error object while the session is still
 * settling, say -- would otherwise throw INSIDE `expect.poll`, which aborts the poll instead of
 * retrying it. Failing that way reports a TypeError about `.map` rather than the thing the test
 * was actually waiting for. An endpoint that never recovers still fails, on the poll's timeout,
 * saying which Squad it never saw.
 */
async function storedSquads(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/acalys/squads?limit=100", {
      credentials: "include",
      cache: "no-store",
    });
    const body: unknown = await response.json().catch(() => null);
    return (Array.isArray(body) ? body : []) as {
      id: string;
      name: string;
      entryMemberName: string;
      members: { memberName: string; canvasX: number; canvasY: number }[];
    }[];
  });
}

/** Drives the real Build-your-Squad dialog and lands on the new Squad's canvas. */
async function buildSquad(page: Page, squadName: string, assistantName: string) {
  await page.goto("/squads");
  await page.getByRole("button", { name: "New Squad" }).click();

  const dialog = page.getByLabel("Build your Squad");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator("#squad-name").fill(squadName);

  // The member picker is a custom dropdown, not a native select, so it has to be opened
  // before its options exist in the DOM.
  await dialog.getByRole("button", { name: "Add your first member" }).click();
  await dialog.getByRole("button", { name: assistantName, exact: true }).click();

  await dialog.getByRole("button", { name: "Create Squad" }).click();
  // Creating a Squad lands on its canvas, on a server-owned id.
  await page.waitForURL(/\/squads\/[^/]+$/, { timeout: 20_000 });
}

test.describe.serial("squads are server state, not browser state", () => {
  test("a Squad built in the editor is persisted to the organization", async ({ page }) => {
    await signup(page, "squad-editor");
    await createAssistant(page, "Front Desk Greeter");
    await buildSquad(page, "Persisted Squad", "Front Desk Greeter");

    // The assertion that matters: the server has it, not just the tab that made it.
    await expect
      .poll(async () => (await storedSquads(page)).map((squad) => squad.name), { timeout: 20_000 })
      .toContain("Persisted Squad");

    const [squad] = await storedSquads(page);
    expect(squad.members).toHaveLength(1);
    expect(squad.entryMemberName).toBe(squad.members[0].memberName);
  });

  test("survives a reload in a browser with no stored state", async ({ browser }) => {
    // A fresh context: no localStorage, no sessionStorage, nothing carried over. If the editor
    // were still browser-backed, this is where the Squad would disappear.
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signup(page, "squad-reload");
      await createAssistant(page, "Reload Greeter");
      await buildSquad(page, "Reload Squad", "Reload Greeter");

      const url = page.url();
      await page.evaluate(() => {
        window.localStorage.clear();
        window.sessionStorage.clear();
      });
      await page.goto(url);

      // The canvas renders the member from the server, not from anything the browser kept.
      await expect(page.getByText("Reload Greeter").first()).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await storedSquads(page)).map((s) => s.name), { timeout: 20_000 })
        .toContain("Reload Squad");
    } finally {
      await context.close();
    }
  });

  test("a canvas save writes the edited name to the server", async ({ page }) => {
    await signup(page, "squad-save");
    await createAssistant(page, "Layout Greeter");
    await buildSquad(page, "Layout Squad", "Layout Greeter");

    // Rename through the editor, save, and confirm the SERVER changed -- not just the header.
    const renamed = "Layout Squad Renamed";
    await page.getByRole("button", { name: "Layout Squad" }).first().click();
    const heading = page.getByRole("textbox").first();
    await heading.fill(renamed);
    await heading.press("Enter");

    // `.first()` because the split button's chevron is also named "Save options".
    await page.getByRole("button", { name: /^Save/ }).first().click();

    await expect
      .poll(async () => (await storedSquads(page)).map((s) => s.name), { timeout: 20_000 })
      .toContain(renamed);
  });
});
