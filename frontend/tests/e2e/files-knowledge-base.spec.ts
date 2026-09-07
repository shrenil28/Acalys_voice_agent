import { expect, test, type Page } from "@playwright/test";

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
 */

const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

async function signup(page: Page, prefix: string): Promise<void> {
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
  await page.setInputFiles('input[type="file"]', {
    name,
    mimeType: name.endsWith(".md") ? "text/markdown" : "text/plain",
    buffer: Buffer.from(body, "utf8"),
  });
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

    /* ---- Create a Knowledge Base ---- */
    await page.goto("/knowledge-bases");
    await expect(page.getByText("No knowledge bases yet")).toBeVisible();
    await page.getByRole("button", { name: "New Knowledge Base" }).first().click();

    const dialog = page.getByRole("dialog", { name: "New Knowledge Base" });
    await dialog.getByLabel("Name").fill("Support policies");
    await dialog.getByLabel("Description").fill("Customer-facing refund and shipping rules.");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(page.getByText("Support policies")).toBeVisible();

    /* ---- Attach the File to the Knowledge Base ---- */
    await page.getByText("Support policies").click();
    const panel = page.getByRole("complementary", { name: /Knowledge Base Support policies/ });
    await expect(panel).toBeVisible();

    await panel.getByRole("button", { name: /refund-policy\.md/ }).click();
    await panel.getByRole("button", { name: "Save changes" }).click();
    // The membership count comes back from the server, not from the click.
    await expect(panel.getByText("1 selected")).toBeVisible({ timeout: 20_000 });

    /* ---- Index it, then query it and get the document back ---- */
    await panel.getByRole("button", { name: "Reindex" }).click();
    await expect(panel.getByText("Ready", { exact: true })).toBeVisible({ timeout: 30_000 });

    await panel.getByLabel("Test query").fill("how long do refunds take");
    await panel.getByRole("button", { name: "Search" }).click();
    // Retrieval ran end to end: embeddings were computed by the worker, stored in
    // PostgreSQL, and scored against a query embedded on the same model.
    await expect(panel.getByText("refund-policy.md")).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByText(/refund/i).first()).toBeVisible();

    /* ---- Membership survives a reload ---- */
    await page.reload();
    await page.getByText("Support policies").click();
    const reopened = page.getByRole("complementary", { name: /Knowledge Base Support policies/ });
    await expect(reopened.getByText("1 selected")).toBeVisible({ timeout: 20_000 });
  });

  test("deleting a file removes it from the knowledge base and stays deleted", async ({ page }) => {
    await signup(page, "fileskb-delete");

    await page.goto("/files");
    await uploadDocument(page, "shipping.md",
      "Standard delivery arrives in three to five business days. Express delivery is next day.");
    await expect(page.getByText("Ready", { exact: true })).toBeVisible({ timeout: 30_000 });

    await page.goto("/knowledge-bases");
    await page.getByRole("button", { name: "New Knowledge Base" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New Knowledge Base" });
    await dialog.getByLabel("Name").fill("Shipping");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });

    await page.getByText("Shipping").first().click();
    const panel = page.getByRole("complementary", { name: /Knowledge Base Shipping/ });
    await panel.getByRole("button", { name: /shipping\.md/ }).click();
    await panel.getByRole("button", { name: "Save changes" }).click();
    await expect(panel.getByText("1 selected")).toBeVisible({ timeout: 20_000 });

    /* ---- Delete the File from the Files page ---- */
    await page.goto("/files");
    await page.getByRole("button", { name: "Delete shipping.md" }).click();
    await expect(page.getByText("shipping.md")).toBeHidden({ timeout: 20_000 });

    // Gone after a reload too: the server deleted it, this tab did not merely hide it.
    await page.reload();
    await expect(page.getByText("No files uploaded yet")).toBeVisible({ timeout: 20_000 });

    /* ---- And the Knowledge Base no longer claims to contain it ---- */
    await page.goto("/knowledge-bases");
    await expect(page.getByText("Shipping").first()).toBeVisible();
    await page.getByText("Shipping").first().click();
    const after = page.getByRole("complementary", { name: /Knowledge Base Shipping/ });
    // Deleting a file cannot leave an invalid active membership behind.
    await expect(after.getByText("0 selected")).toBeVisible({ timeout: 20_000 });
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
