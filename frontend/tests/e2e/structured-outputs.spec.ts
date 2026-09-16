import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * Structured Outputs, proved in a real browser against the real stack.
 *
 * The whole path is production code:
 *
 *   browser -> Next gateway -> backend -> PostgreSQL -> post-call worker
 *           -> real Structured Output executor -> real provider adapter
 *           -> hermetic local provider -> schema validation -> persisted result
 *           -> Call artifact -> browser
 *
 * Exactly two things are not the real remote article, and both are NETWORK boundaries rather
 * than Acalys rules:
 *
 *  - The model provider is a local OpenAI-compatible server (scripts/e2e-openai-stub.mjs). The
 *    backend runs its REAL executor -- the environment refuses to boot with the deterministic
 *    double under NODE_ENV=production, and that guard is not relaxed here -- and reaches the
 *    stub through OPENAI_BASE_URL, which exists because the same adapter drives OpenAI, Azure
 *    OpenAI and any compatible gateway.
 *  - The Call is ended by a harness binary that calls the REAL CallService transition, because
 *    a web Call ends when its media session ends and this environment has no media provider.
 *    The Structured Output scheduling hook runs inside that real transaction.
 *
 * Everything else -- creating the definition, attaching it, publishing, and reading the result
 * back -- happens through the browser and the product's own UI.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const BACKEND_ROOT = path.resolve(process.cwd(), "../backend");
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

/** The conversation the extraction actually reads. Written to real transcript tables. */
const CONVERSATION = [
  { role: "assistant" as const, content: "Thanks for calling Northside Dental, how can I help?" },
  { role: "user" as const, content: "I'd like to book a cleaning for next Tuesday if you have anything." },
  { role: "assistant" as const, content: "Tuesday the 16th at 9:30am works. Shall I confirm that?" },
  { role: "user" as const, content: 'Yes please, booked. My name is "Dana Whitfield".' },
];

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now().toString(36)}-${serial}`;
  return { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for the Structured Output E2E");
  return execFileSync("psql", [DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: "pipe" })
    .toString().trim();
}

/**
 * Ends the Call through the real service, standing in for the media provider.
 *
 * Deliberately a separate process running the built backend: Nest resolves constructor
 * dependencies from decorator metadata that the tsx transform drops, so the harness runs from
 * dist for the same reason the acceptance binary does.
 */
function endCall(orgId: string, callId: string): void {
  execFileSync("node", ["dist/bin/e2e-call-lifecycle.js", orgId, callId, JSON.stringify(CONVERSATION)], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, ACALYS_E2E_HARNESS: "1" },
    stdio: "pipe",
  });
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
  await page.getByLabel("First name").fill("Structured");
  await page.getByLabel("Last name").fill("Outputs");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible({ timeout: 20_000 });
  return account;
}

async function api(page: Page, path: string, init: { method?: string; body?: unknown; etag?: string } = {}) {
  return page.evaluate(async ([requestPath, options]) => {
    const response = await fetch(`/api/acalys${requestPath}`, {
      method: (options as { method?: string }).method ?? "GET",
      credentials: "include",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        ...((options as { etag?: string }).etag ? { "if-match": (options as { etag: string }).etag } : {}),
      },
      ...((options as { body?: unknown }).body === undefined
        ? {}
        : { body: JSON.stringify((options as { body: unknown }).body) }),
    });
    return { status: response.status, etag: response.headers.get("etag"), body: await response.json().catch(() => null) };
  }, [path, init] as const);
}

async function orgIdFor(email: string): Promise<string> {
  return query(`SELECT m.org_id FROM organization_memberships m
                JOIN users u ON u.id = m.user_id WHERE u.email_normalized = '${email.toLowerCase()}'`);
}

/** Creates a Structured Output through the drawer, as a person would. */
async function createOutputInUi(page: Page, options: {
  name: string;
  description: string;
  resultFormat: RegExp;
  assistantName?: string;
}): Promise<void> {
  await page.goto("/structured-outputs");
  await page.getByRole("button", { name: "Create Structured Output" }).first().click();

  await page.getByLabel("Name").fill(options.name);
  await page.getByLabel("Description").first().fill(options.description);

  // These pickers are custom controls built from plain buttons, not native selects, so the
  // options carry the button role rather than `option`. Driving them the way the DOM actually
  // exposes them is the point: a test that needed the markup changed to suit it would be
  // testing a component that does not ship.
  await page.getByLabel("Result Format").click();
  await page.getByRole("button", { name: options.resultFormat }).click();

  if (options.assistantName) {
    // Exact, because the panel this opens contains a "Search assistants" box whose label also
    // matches a loose "Assistants" query.
    const assistants = page.getByRole("button", { name: "Assistants", exact: true });
    await assistants.click();
    await page.getByRole("button", { name: options.assistantName, exact: false }).first().click();
    // Collapse the multi-select so its panel stops covering Save.
    await assistants.click();
  }

  await page.getByRole("button", { name: "Save" }).click();
  // Save only closes the drawer when the platform accepted the write, so the row appearing is
  // the proof -- not a local optimistic echo.
  await expect(page.getByText(options.name).first()).toBeVisible({ timeout: 20_000 });
}

/**
 * Opens a Call's detail panel and switches to its Structured Outputs tab.
 *
 * Through the panel's own `?call=` deep link rather than by hunting for a row: the link is a
 * real product affordance (it is what makes a Call shareable), and matching on rendered row
 * text would couple this test to the log table's column formatting instead of to the behaviour
 * under test.
 */
async function openCallOutputs(page: Page, callId: string): Promise<void> {
  // `/logs` with the Calls tab, which is its default; the panel reads `?call=` itself.
  await page.goto(`/logs?tab=Calls&call=${encodeURIComponent(callId)}`);
  const tab = page.getByRole("button", { name: "Structured Outputs" });
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
}

test.describe.configure({ mode: "serial" });

/**
 * Longer than the suite default: this test waits on a SEPARATE worker process to claim a lease,
 * call a provider and commit, and the config-wide 45s leaves no headroom on a cold CI runner --
 * where the failure would read as a product defect rather than as a machine being slow.
 */
test.setTimeout(120_000);

test("a structured output created in the UI extracts a real value onto a real call", async ({ page }) => {
  const account = await signup(page, "so-e2e");
  const orgId = await orgIdFor(account.email);

  const assistantName = "Reception";
  const created = await api(page, "/assistants", { method: "POST", body: { name: assistantName } });
  expect(created.status).toBe(201);
  const assistantId = created.body.id as string;

  // The definition is created and attached through the drawer, not through the API: the point
  // of this suite is that the UI a customer uses drives the platform.
  await createOutputInUi(page, {
    name: "booking_made",
    description: "true only if an appointment was actually confirmed",
    resultFormat: /True\/false/i,
    assistantName,
  });

  // Publishing freezes the artifact plan the Call will run.
  const assistant = await api(page, `/assistants/${assistantId}`);
  const published = await api(page, `/assistants/${assistantId}/publish`, {
    method: "POST", body: {}, etag: assistant.etag!,
  });
  expect(published.status).toBe(200);

  const call = await api(page, "/calls", { method: "POST", body: { transport: { type: "web" }, assistantId } });
  expect(call.status).toBe(201);
  const callId = call.body.id as string;

  endCall(orgId, callId);

  /**
   * The worker is a separate process on its own poll interval, so this waits for a result the
   * browser can see rather than driving the worker itself. Polling the UI is the point: it
   * proves the value survived every layer between the executor and the screen.
   */
  await expect(async () => {
    await openCallOutputs(page, callId);
    /**
     * Scoped to the card, and EXACT.
     *
     * The first version of this gate waited on a page-wide `getByText("Extracted")`, which
     * matches case-insensitively on a substring by default -- so it matched the panel's own
     * description, "These are the structured outputs extracted or skipped based on the
     * conversation". That text is present the moment the tab opens, whatever the run is doing,
     * so the gate waited for nothing and the test read the card while it still said
     * "Processing". A fast local worker hid that; CI did not.
     */
    const pending = page.locator("section").filter({ hasText: "booking_made" });
    await expect(pending.getByText("Extracted", { exact: true })).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 90_000, intervals: [2_000] });

  /**
   * What PostgreSQL holds is asserted BEFORE anything about the screen.
   *
   * Ordered this way on purpose: the database is the authority, so when these two disagree the
   * failure should name the layer that is wrong. Asserting the rendered text first reports
   * "could not find the word true" whether the executor stored something else, the API dropped
   * it, or the component rendered it differently -- three very different bugs behind one
   * message.
   */
  expect(query(`SELECT state FROM structured_output_runs WHERE call_id = '${callId}'`)).toBe("succeeded");
  expect(query(`SELECT result ->> 'value' FROM structured_output_runs WHERE call_id = '${callId}'`)).toBe("true");
  // A real provider request happened: the run records the model that answered and its usage.
  expect(query(`SELECT provider FROM structured_output_runs WHERE call_id = '${callId}'`)).toBe("openai");
  expect(Number(query(`SELECT prompt_tokens FROM structured_output_runs WHERE call_id = '${callId}'`)))
    .toBeGreaterThan(0);

  /**
   * The API layer, between the database and the screen.
   *
   * Asserted separately because "the value is in PostgreSQL" and "the value reached the
   * browser" are different claims with different owners, and a single failing UI locator cannot
   * tell them apart.
   */
  const detail = await api(page, `/calls/${callId}`);
  const outputs = (detail.body?.artifact?.structuredOutputs ?? {}) as Record<string, { name: string; result: unknown }>;
  const entry = Object.values(outputs).find((candidate) => candidate.name === "booking_made");
  expect(entry, `artifact.structuredOutputs did not carry booking_made: ${JSON.stringify(detail.body?.artifact)}`)
    .toBeTruthy();
  expect(entry!.result, `unexpected result shape: ${JSON.stringify(entry)}`).toBe(true);

  /**
   * And the screen shows that same value, scoped to the card that owns it.
   *
   * Scoped rather than a bare page-wide `getByText("true")`: "true" is four letters that appear
   * in plenty of incidental places, so an unscoped match can pass for reasons unrelated to this
   * output -- which is exactly how a green test hides a broken one.
   *
   * On failure the panel's own markup is reported, because "could not find the text true" says
   * nothing about WHY, and this assertion has already cost two CI runs that each only proved it
   * was still red.
   */
  const card = page.locator("section").filter({ hasText: "booking_made" });
  try {
    await expect(card.getByText("true", { exact: true })).toBeVisible({ timeout: 10_000 });
  } catch (error) {
    const rendered = await page.locator("section").filter({ hasText: "booking_made" }).first()
      .innerHTML().catch(() => "(no matching section in the DOM)");
    throw new Error(`${(error as Error).message}\n\nRendered card markup:\n${rendered}`);
  }

  // And it is durable, not component state.
  await page.reload();
  await openCallOutputs(page, callId);
  const reloaded = page.locator("section").filter({ hasText: "booking_made" });
  await expect(reloaded.getByText("Extracted", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(reloaded.getByText("true", { exact: true })).toBeVisible({ timeout: 10_000 });
});
