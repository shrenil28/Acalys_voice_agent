import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";

/**
 * The invariant, proved in a real browser:
 *
 *   The Assistant you are looking at is the one the URL names.
 *
 * Selection used to live only in component state, so every Assistant shared the one
 * `/assistants` address: a reload came back on whichever Assistant sorted first, the editor
 * could not be linked to, and the Squad canvas's "Edit Assistant" pointed at `/assistants/<id>`
 * -- a route that did not exist, so it opened a page with no Assistant on it.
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
  await page.getByLabel("First name").fill("Assistant");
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

/** Fixture setup through the API: which Assistants exist is not what is under test here. */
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

test.describe.serial("an Assistant is addressed by id", () => {
  test("opening the list settles on a URL naming the selected Assistant", async ({ page }) => {
    await signup(page, "asst-url");
    const first = await createAssistant(page, "Alpha Assistant");

    await page.goto("/assistants");

    // The bare route is an entry point, not a resting place: it resolves to whichever
    // Assistant is open so the address always says which one that is.
    await page.waitForURL(/\/assistants\/[^/?]+/, { timeout: 20_000 });
    expect(page.url()).toContain(`/assistants/${first}`);
  });

  test("selecting another Assistant changes the id in the URL", async ({ page }) => {
    await signup(page, "asst-url");
    await createAssistant(page, "Alpha Assistant");
    const second = await createAssistant(page, "Beta Assistant");

    await page.goto("/assistants");
    await page.waitForURL(/\/assistants\/[^/?]+/, { timeout: 20_000 });

    await page.getByText("Beta Assistant", { exact: true }).first().click();

    await page.waitForURL(new RegExp(`/assistants/${second}`), { timeout: 20_000 });
    expect(page.url()).toContain(`/assistants/${second}`);
  });

  test("a reload returns to the Assistant the URL names", async ({ page }) => {
    await signup(page, "asst-url");
    await createAssistant(page, "Alpha Assistant");
    const second = await createAssistant(page, "Beta Assistant");

    // Asserted on the id rather than the name: the header's copy control names the Assistant
    // actually loaded, so a test cannot pass on a page that merely says the right word.
    await page.goto(`/assistants/${second}`);
    await expect(page.getByLabel(`Copy ${second}`).first()).toBeVisible({ timeout: 20_000 });

    await page.reload();

    // The whole point of putting it on the URL: the editor comes back where it was rather
    // than on whichever Assistant happens to sort first.
    await expect(page.getByLabel(`Copy ${second}`).first()).toBeVisible({ timeout: 20_000 });
    expect(page.url()).toContain(`/assistants/${second}`);
  });

  test("the older ?assistant= deep link is upgraded to the path form", async ({ page }) => {
    await signup(page, "asst-url");
    await createAssistant(page, "Alpha Assistant");
    const second = await createAssistant(page, "Beta Assistant");

    // The Logs table linked this way before the route existed; those links must keep working.
    await page.goto(`/assistants?assistant=${second}`);

    await page.waitForURL(new RegExp(`/assistants/${second}`), { timeout: 20_000 });
    expect(page.url()).not.toContain("assistant=");
  });
  test("the Squad canvas opens the member's Assistant by id", async ({ page }) => {
    await signup(page, "asst-url");
    const assistantId = await createAssistant(page, "Alpha Assistant");

    await page.goto("/squads");
    await page.getByRole("button", { name: "New Squad" }).click();
    const dialog = page.getByLabel("Build your Squad");
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await dialog.locator("#squad-name").fill("Link Squad");
    await dialog.getByRole("button", { name: "Add your first member" }).click();
    await dialog.getByRole("button", { name: "Alpha Assistant", exact: true }).click();
    await dialog.getByRole("button", { name: "Create Squad" }).click();
    await page.waitForURL(/\/squads\/[^/]+$/, { timeout: 20_000 });

    // Open the member on the canvas, then follow the link the inspector offers.
    await page.getByText("Alpha Assistant", { exact: true }).first().click();
    await page.getByRole("button", { name: "Edit Assistant" }).first().click();

    // This is the bug: the link pointed at a route that did not exist, so it landed on a
    // page with no Assistant on it instead of the member's own.
    await page.waitForURL(new RegExp(`/assistants/${assistantId}`), { timeout: 20_000 });
    await expect(page.getByLabel(`Copy ${assistantId}`).first()).toBeVisible({ timeout: 20_000 });
  });
});
