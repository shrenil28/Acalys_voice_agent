import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

/**
 * Real browser + real gateway + real backend coverage for the Assistant Runtime Server card.
 *
 * This surface is exactly the failure mode this project has already shipped twice: controls
 * that render, accept input, and discard it, with mocked component tests passing throughout.
 * Every assertion below reads PERSISTED state out of PostgreSQL rather than trusting what
 * the page shows or what the API echoed back.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
const RUNTIME_URL = "https://runtime.example.com/hooks";
let serial = 0;

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for Runtime Server E2E");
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
  await page.getByLabel("First name").fill("Runtime");
  await page.getByLabel("Last name").fill("Operator");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  return account;
}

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

async function openRuntimeServerCard(page: Page, assistantName: string) {
  await page.goto("/assistants");
  await expect(page.getByText(assistantName).first()).toBeVisible({ timeout: 15_000 });
  await page.getByText(assistantName).first().click();
  await page.getByRole("tab", { name: /advanced/i }).click();
  await page.getByRole("button", { name: /webhook server/i }).click();
  await expect(page.getByLabel("Server URL")).toBeVisible({ timeout: 15_000 });
}

test.describe.serial("Assistant Runtime Server configuration", () => {
  test("saves a Server URL and timeout through the real editor and persists them", async ({ page }) => {
    await signup(page, "runtime-server-ui");
    const assistantId = await createAssistant(page, "Runtime Target");
    await openRuntimeServerCard(page, "Runtime Target");

    await page.getByLabel("Server URL").fill(RUNTIME_URL);
    // If the field does not hold the typed value, the control is still bound to unloaded
    // state and nothing below would be meaningful.
    await expect(page.getByLabel("Server URL")).toHaveValue(RUNTIME_URL);
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeEnabled();
    await save.click();

    // Persisted into the caller's draft, not held in component state.
    await expect
      .poll(() => query(`
        SELECT runtime_server ->> 'url' FROM assistant_drafts WHERE assistant_id = ${sqlLiteral(assistantId)}
      `), { timeout: 15_000 })
      .toBe(RUNTIME_URL);

    // And it survives a full reload, which is what the old local-state version never did.
    await page.reload();
    await page.getByRole("tab", { name: /advanced/i }).click();
    await page.getByRole("button", { name: /webhook server/i }).click();
    await expect(page.getByLabel("Server URL")).toHaveValue(RUNTIME_URL, { timeout: 15_000 });
  });

  test("stores a header value encrypted and never renders it back", async ({ page }) => {
    await signup(page, "runtime-server-headers");
    const assistantId = await createAssistant(page, "Header Target");
    await openRuntimeServerCard(page, "Header Target");

    await page.getByLabel("Server URL").fill(RUNTIME_URL);
    await page.getByRole("button", { name: "Add Header" }).click();
    await page.getByLabel("Header 1 name").fill("X-Api-Key");
    await page.getByLabel("Header 1 value").fill("browser-secret-value");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect
      .poll(() => query(`
        SELECT count(*)::int FROM assistant_draft_runtime_server_headers
        WHERE assistant_id = ${sqlLiteral(assistantId)} AND name = 'X-Api-Key'
      `), { timeout: 15_000 })
      .toBe("1");

    // The stored value must be ciphertext, and the configuration document must hold the
    // name only.
    expect(query(`
      SELECT value_ciphertext FROM assistant_draft_runtime_server_headers
      WHERE assistant_id = ${sqlLiteral(assistantId)} AND name = 'X-Api-Key'
    `)).not.toContain("browser-secret-value");
    expect(query(`
      SELECT runtime_server::text FROM assistant_drafts WHERE assistant_id = ${sqlLiteral(assistantId)}
    `)).not.toContain("browser-secret-value");

    // A reload must not re-render the secret into the DOM.
    await page.reload();
    await page.getByRole("tab", { name: /advanced/i }).click();
    await page.getByRole("button", { name: /webhook server/i }).click();
    await expect(page.getByLabel("Header 1 name")).toHaveValue("X-Api-Key", { timeout: 15_000 });
    await expect(page.getByLabel("Header 1 value")).toHaveValue("");
    expect(await page.content()).not.toContain("browser-secret-value");
  });

  test("surfaces a rejected destination instead of appearing to save it", async ({ page }) => {
    await signup(page, "runtime-server-ssrf");
    const assistantId = await createAssistant(page, "Unsafe Target");
    await openRuntimeServerCard(page, "Unsafe Target");

    await page.getByLabel("Server URL").fill("http://127.0.0.1/hooks");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Filtered to an alert that actually says something. Next's route announcer is an empty
    // element that gains role="alert" once the app performs a client-side navigation, which
    // the editor now does when it records the open tab on the URL -- so a bare getByRole
    // matches two elements. Same reason auth-session.spec.ts filters its alert.
    const editorAlert = page.getByRole("alert").filter({ hasText: /\S/ });
    await expect(editorAlert).toBeVisible({ timeout: 15_000 });
    // Nothing unsafe reached storage, so a future sender never has to trust one.
    expect(query(`
      SELECT coalesce((SELECT runtime_server ->> 'url' FROM assistant_drafts
        WHERE assistant_id = ${sqlLiteral(assistantId)}), '')
    `)).toBe("");
  });

  test("offers real organization credentials and persists the chosen one", async ({ page }) => {
    // The picker previously offered a hardcoded ["No authentication"] list bound to local
    // state, so a selection went nowhere. It must now list real credentials and store the
    // choice against the Assistant, where a composite FK enforces same-org ownership.
    await signup(page, "runtime-server-credential");
    const assistantId = await createAssistant(page, "Auth Target");

    const created = await page.evaluate(async () => {
      const response = await fetch("/api/acalys/credentials", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Runtime Auth",
          tokenUrl: "https://auth.example.com/oauth2/token",
          clientId: "client-abc",
          clientSecret: "shhh-not-in-the-dom",
          scope: "runtime",
        }),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    });
    expect(created.status).toBe(201);

    await openRuntimeServerCard(page, "Auth Target");
    await page.getByLabel("Server URL").fill(RUNTIME_URL);

    const picker = page.getByLabel("Credential", { exact: true });
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await picker.click();
    // The dropdown renders options as buttons rather than role=option.
    await page.getByRole("button", { name: "Runtime Auth" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect
      .poll(() => query(`
        SELECT coalesce((SELECT runtime_server_credential_id FROM assistant_drafts
          WHERE assistant_id = ${sqlLiteral(assistantId)}), '')
      `), { timeout: 15_000 })
      .toBe(created.body.id as string);

    // The client secret must never reach the browser.
    expect(await page.content()).not.toContain("shhh-not-in-the-dom");
  });

  test("does not let one organization configure another organization's Assistant", async ({ page, browser }) => {
    await signup(page, "runtime-server-victim");
    const victimAssistant = await createAssistant(page, "Victim Runtime");

    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const attacker = await context.newPage();
    await signup(attacker, "runtime-server-attacker");
    const attempt = await attacker.evaluate(async (id) => {
      const response = await fetch(`/api/acalys/assistants/${id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtimeServer: { url: "https://attacker.example.com/hooks" } }),
      });
      return response.status;
    }, victimAssistant);
    // Not-found rather than forbidden, so the response cannot confirm the Assistant exists.
    expect(attempt).toBe(404);
    await context.close();

    expect(query(`
      SELECT coalesce((SELECT runtime_server ->> 'url' FROM assistant_drafts
        WHERE assistant_id = ${sqlLiteral(victimAssistant)}), '')
    `)).toBe("");
  });
});
