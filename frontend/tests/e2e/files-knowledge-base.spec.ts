import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";

/**
 * Real browser, real gateway, real backend, real PostgreSQL, real object storage, and the
 * real ingestion worker. Nothing here is mocked.
 *
 * The Files page previously kept its list in `localStorage`, so a user could upload a
 * document, see it in a table, reload, and still see it -- while the server had never
 * heard of it. A component test with a mocked API cannot tell that apart from working
 * software. These assertions therefore lean on the things only a real stack can prove: a
 * file that reaches `ready` because a separate worker process actually parsed it, state
 * that survives a reload, and a deletion that stays deleted.
 *
 * A Knowledge Base is NOT a resource here. It is a set of Files named inside a Query Tool,
 * which is the only edge from a document to an Assistant. These tests drove a `/knowledge-bases`
 * page that no longer exists -- they were written against the model that refactor removed and
 * were never updated, so they asserted an empty state no build could render.
 */

const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

/**
 * Signing up leaves an account whose address is not yet confirmed, and production readiness R3 slice 2
 * refuses every change from one. This suite is about the flow it names, so the address is confirmed here --
 * exactly as clicking the emailed link does -- while the gate stays on for the whole application.
 */
async function signup(page: Page, prefix: string): Promise<void>  {
  const created = await signupUnconfirmed(page, prefix);
  confirmSignupEmails();
  return created;
}

async function signupUnconfirmed(page: Page, prefix: string): Promise<void>  {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
  await page.goto("/signup");
  await page.getByLabel(/email/i).fill(`${prefix}-${token}@example.com`);
  await page.getByLabel(/password/i).first().fill(PASSWORD);
  const organization = page.getByLabel(/organization/i);
  if (await organization.count()) await organization.first().fill(`${prefix} ${token}`);
  await page.getByRole("button", { name: /sign up|create account/i }).click();
  await page.waitForURL((url) => !/\/(signup|login)$/.test(url.pathname), { timeout: 30_000 });
}

/** Uploads through the real file input, so the browser sends the bytes the server verifies. */
async function uploadDocument(page: Page, name: string, body: string): Promise<void> {
  // Wait for the list to have rendered before attaching bytes. `setInputFiles` waits for the
  // input to EXIST, which it does in the server-rendered markup well before React has wired
  // its change handler -- attaching too early drops the upload silently, and the failure then
  // surfaces somewhere else entirely as a file that never appears in a picker.
  await expect(page.getByText(/No files uploaded yet|Ready|Processing/).first())
    .toBeVisible({ timeout: 20_000 });
  await page.setInputFiles('input[type="file"]', {
    name,
    mimeType: name.endsWith(".md") ? "text/markdown" : "text/plain",
    buffer: Buffer.from(body, "utf8"),
  });
}

/**
 * The Tool is created through the real gateway rather than the nested hover menu that opens
 * it in the UI. What is worth protecting here is the Files control inside the Query Tool --
 * it was once a dropdown hardcoded to `options={[]}`, so it read "No uploaded documents yet"
 * however many files existed and could never attach one. That control is driven for real.
 */
async function createQueryTool(page: Page, name: string): Promise<string> {
  const id = await page.evaluate(async (toolName) => {
    const response = await fetch("/api/acalys/tools", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: toolName, apiType: "query" }),
    });
    if (!response.ok) throw new Error(`tool create failed: ${response.status}`);
    return (await response.json()).id as string;
  }, name);
  expect(id).toBeTruthy();
  return id;
}

/**
 * Expands the Knowledge Bases card on an open Query Tool.
 *
 * Tool detail cards start COLLAPSED, and a collapsed card renders none of its children -- so
 * every control below is absent from the DOM until this runs, including after a reload.
 */
async function openKnowledgeBases(page: Page): Promise<void> {
  const header = page.getByRole("button", { name: /Knowledge Bases/ }).first();
  await expect(header).toBeVisible({ timeout: 20_000 });
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
}

/**
 * Adds a Knowledge Base to an open Query Tool and attaches one file to it, through the UI.
 *
 * The file is picked BEFORE the text fields are typed. The editor saves as you type, and the
 * options panel is portalled into `document.body` and re-measured against the trigger, so a
 * save landing while it is open re-renders the row out from under the click.
 */
async function attachFile(page: Page, toolId: string, fileName: string, baseName: string): Promise<void> {
  await page.getByRole("button", { name: "Add Knowledge Base" }).click();

  const picker = page.getByRole("button", { name: "Knowledge base files" });
  await expect(picker).toBeVisible({ timeout: 20_000 });
  // Let the write for the newly added Knowledge Base land before opening the panel.
  await page.waitForLoadState("networkidle");

  await picker.click();
  // Filter first, the way anyone with more than a handful of documents would.
  await page.getByLabel("Search Knowledge base files").fill(fileName);
  const option = page.getByRole("option", { name: new RegExp(fileName.replace(".", "\\.")) });
  await expect(option).toBeVisible({ timeout: 20_000 });
  await option.click();
  // Close the listbox so the selection is committed the way a user commits it.
  await page.keyboard.press("Escape");

  await page.getByLabel("Knowledge base name").fill(baseName);
  await page.getByLabel("Knowledge base description").fill("Customer-facing refund and shipping rules.");

  // Wait for the SERVER to hold it, not for the network to fall quiet.
  //
  // The editor saves on a debounce, so "no requests in flight" is true both after the write
  // has landed and before it has been sent -- reloading on that reads back the defaults and
  // reports a persistence bug that is really a race in the test. Asking the API what it
  // actually stores is the only signal that means the write happened.
  await expect.poll(
    () => page.evaluate(async (id) => {
      const response = await fetch(`/api/acalys/tools/${id}`, { credentials: "include", cache: "no-store" });
      if (!response.ok) return null;
      const base = (await response.json())?.query?.knowledgeBases?.[0];
      return base ? { name: base.name, files: base.fileIds?.length ?? 0 } : null;
    }, toolId),
    { timeout: 30_000 },
  ).toEqual({ name: baseName, files: 1 });
}

test.describe.configure({ mode: "serial" });

test.describe("Files and Knowledge Bases against the real stack", () => {
  test("a document is uploaded, ingested, grouped, queried, and stays that way across a reload", async ({ page }) => {
    await signup(page, "fileskb");

    /* ---- Upload a File, and watch a real worker take it to ready ---- */
    await page.goto("/files");
    await expect(page.getByText("No files uploaded yet")).toBeVisible();

    await uploadDocument(page, "refund-policy.md",
      "# Refund policy\n\nCustomers may request a refund within thirty days of purchase. "
      + "Refunds are returned to the original payment method and take five business days to appear.");

    const row = page.getByText("refund-policy.md");
    await expect(row).toBeVisible({ timeout: 20_000 });
    // The worker is a separate process; reaching Ready means it genuinely parsed and
    // chunked the document, not that the browser optimistically said so.
    await expect(page.getByText("Ready", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/\d+ chunks/)).toBeVisible();

    /* ---- The list is server state: a reload must not lose it ---- */
    await page.reload();
    await expect(page.getByText("refund-policy.md")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();

    /* ---- Name it inside a Query Tool, which is the only edge to an Assistant ---- */
    const toolId = await createQueryTool(page, "support_lookup");
    await page.goto(`/tools/${toolId}`);
    await openKnowledgeBases(page);
    await expect(page.getByText("No knowledge bases configured")).toBeVisible({ timeout: 20_000 });

    await attachFile(page, toolId, "refund-policy.md", "support_policies");

    // The control lists the organization's real Files. If it were still the hardcoded empty
    // dropdown it once was, the option above would not exist and this would never pass.
    // The trigger renders the selected options' own labels, and a file option's label is the
    // file's name -- so the name appearing here means the control really resolved the id.
    await expect(page.getByRole("button", { name: "Knowledge base files" }))
      .toContainText("refund-policy.md", { timeout: 20_000 });

    /* ---- The Tool is server state: the attachment survives a reload ---- */
    await page.reload();
    await openKnowledgeBases(page);
    await expect(page.getByLabel("Knowledge base name")).toHaveValue("support_policies", { timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Knowledge base files" }))
      .toContainText("refund-policy.md");
  });

  test("a deleted file is reported as unavailable, not silently dropped", async ({ page }) => {
    await signup(page, "fileskb-delete");

    await page.goto("/files");
    await uploadDocument(page, "shipping.md",
      "Standard delivery arrives in three to five business days. Express delivery is next day.");
    await expect(page.getByText("Ready", { exact: true })).toBeVisible({ timeout: 30_000 });

    const toolId = await createQueryTool(page, "shipping_lookup");
    await page.goto(`/tools/${toolId}`);
    await openKnowledgeBases(page);
    await attachFile(page, toolId, "shipping.md", "shipping");

    /* ---- Delete the File from the Files page ---- */
    await page.goto("/files");
    await page.getByRole("button", { name: "Delete shipping.md" }).click();
    await expect(page.getByText("shipping.md")).toBeHidden({ timeout: 20_000 });

    // Gone after a reload too: the server deleted it, this tab did not merely hide it.
    await page.reload();
    await expect(page.getByText("No files uploaded yet")).toBeVisible({ timeout: 20_000 });

    /* ---- The Tool says so, rather than quietly rewriting its own saved configuration ---- */
    await page.goto(`/tools/${toolId}`);
    await openKnowledgeBases(page);
    // Dropping the id on render would discard saved configuration the moment someone opened
    // the editor. Saying the file is gone is the honest behaviour, and it is what a customer
    // needs in order to fix it.
    await expect(page.getByText(/no longer available and will not be searched/i))
      .toBeVisible({ timeout: 20_000 });
  });

  test("an unsupported document is refused with a reason and creates no file", async ({ page }) => {
    await signup(page, "fileskb-reject");
    await page.goto("/files");

    // A ZIP container. It is refused on its BYTES, so the .txt name changes nothing.
    await page.setInputFiles('input[type="file"]', {
      name: "bundle.txt",
      mimeType: "text/plain",
      buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 7)]),
    });

    await expect(page.getByText(/Archives.*not supported/i)).toBeVisible({ timeout: 20_000 });

    // Nothing was stored, so no durable File may exist claiming content that never landed.
    await page.reload();
    await expect(page.getByText("No files uploaded yet")).toBeVisible({ timeout: 20_000 });
  });
});
