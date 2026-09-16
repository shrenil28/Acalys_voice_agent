import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

/**
 * Campaigns, proved in a real browser against the real stack.
 *
 * Browser -> Next gateway -> backend -> PostgreSQL, with nothing about the Campaign API mocked.
 * The invariants it exists to prove are the ones a unit test cannot reach:
 *
 *   a campaign created through the wizard is DURABLE -- it survives a reload, because it lives
 *   in PostgreSQL rather than in the tab that made it;
 *
 *   a CSV's dynamic columns reach the contact rows the worker will dial from;
 *
 *   cancelling stops contacts that have not been dialed, and archiving preserves history.
 *
 * It stops at the transport boundary. It does NOT prove a telephone rings: that needs carrier
 * acceptance, which is externally blocked and recorded as such in
 * docs/CAMPAIGNS_IMPLEMENTATION_LEDGER.md. What it proves is that the exact rows the dispatcher
 * consumes are the ones the operator authored.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now().toString(36)}-${serial}`;
  return { email: `${prefix}-${token}@example.com`, organization: `${prefix} ${token}` };
}

/** Reads what PostgreSQL actually holds, independently of anything the API chose to return. */
function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for the Campaign E2E");
  return execFileSync("psql", [DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    stdio: "pipe",
  }).toString().trim();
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
  await page.getByLabel("First name").fill("Campaign");
  await page.getByLabel("Last name").fill("Operator");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible({ timeout: 20_000 });
  return account;
}

/** Every request goes through the gateway with the browser's own session, as the product does. */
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

async function publishedAssistant(page: Page, name: string) {
  const created = await api(page, "/assistants", { method: "POST", body: { name } });
  expect(created.status).toBe(201);
  const published = await api(page, `/assistants/${created.body.id}/publish`, {
    method: "POST", body: {}, etag: created.etag!,
  });
  expect(published.status).toBe(200);
  return created.body.id as string;
}

/**
 * A dialable phone number, inserted directly.
 *
 * A number created through the API sits in `requires_setup` until carrier provisioning connects
 * it, and carrier provisioning is precisely the externally-blocked work this slice does not
 * reopen. Inserting gives the `legacy` registration a dialable number has.
 */
function seedPhoneNumber(orgId: string, number: string): string {
  const id = `pn_e2e_${Date.now().toString(36)}${serial}`;
  query(`INSERT INTO phone_numbers (id, org_id, provider, number, name)
         VALUES ('${id}', '${orgId}', 'twilio', '${number}', 'Campaign E2E')`);
  return id;
}

test("a campaign authored in the browser is durable, personalized, and cancellable", async ({ page }) => {
  const account = await signup(page, "campaign");
  const orgId = query(`SELECT id FROM organizations WHERE name = '${account.organization.replace(/'/g, "''")}'`);
  expect(orgId).toMatch(/^org_/);

  // Created for the wizard's pickers to find. The ids are not needed here: the whole point is
  // that the operator chooses them in the browser rather than the test supplying them.
  await publishedAssistant(page, "Campaign assistant");
  seedPhoneNumber(orgId, `+1415555${String(3000 + serial).slice(0, 4)}`);

  /* --- the wizard ------------------------------------------------- */

  await page.goto("/campaigns/new");
  await expect(page.getByRole("heading", { name: "New campaign" })).toBeVisible();

  await page.getByLabel("Campaign name").fill("Renewal outreach");
  await page.getByRole("button", { name: "Phone Number" }).click();
  await page.getByRole("option").first().click();
  await page.getByRole("button", { name: "Select assistant" }).click();
  await page.getByRole("option", { name: "Campaign assistant" }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();

  /* --- contacts, from a real CSV ----------------------------------- */

  await expect(page.getByRole("button", { name: "CSV Upload" })).toBeVisible();
  const csv = [
    "number,name,renewal_date",
    "+14155550100,Ada Lovelace,2026-10-01",
    "+14155550101,Grace Hopper,2026-10-02",
    "(415) 555-0102,Alan Turing,2026-10-03",
  ].join("\r\n");
  await page.getByLabel("Upload contacts CSV").setInputFiles({
    name: "contacts.csv", mimeType: "text/csv", buffer: Buffer.from(csv, "utf8"),
  });

  // Uploading opens the complete audience list on the right, including dynamic columns.
  await expect(page.getByText("3 valid")).toBeVisible();
  const audience = page.getByRole("complementary", { name: "Complete contact list" });
  await expect(audience).toBeVisible();
  await expect(audience.getByRole("columnheader", { name: "renewal_date" })).toBeVisible();
  await expect(audience.getByText("Ada Lovelace")).toBeVisible();
  await expect(audience.getByText("Grace Hopper")).toBeVisible();
  await expect(audience.getByText("Alan Turing")).toBeVisible();
  // Spreadsheet formatting is normalized rather than refused.
  await expect(audience.getByText("4155550102")).toBeVisible();

  await page.getByRole("button", { name: "Next", exact: true }).click();

  /* --- schedule and launch ----------------------------------------- */

  await expect(page.getByText("Ready to launch")).toBeVisible();
  await expect(page.getByText("3 contacts")).toBeVisible();
  await page.getByRole("button", { name: "Launch campaign" }).click();

  // The confirmation is deliberate: a campaign cannot be edited once it exists.
  const dialog = page.getByRole("dialog", { name: "Confirm campaign launch" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/can't be edited after it's created/)).toBeVisible();
  await dialog.getByRole("button", { name: "Launch campaign" }).click();

  await page.waitForURL((url) => url.pathname === "/campaigns");
  await expect(page.getByText("Renewal outreach")).toBeVisible({ timeout: 20_000 });

  /* --- it is durable, not browser state ---------------------------- */

  const campaignId = query(`SELECT id FROM campaigns WHERE org_id = '${orgId}' AND name = 'Renewal outreach'`);
  expect(campaignId).toMatch(/^camp_/);
  expect(query(`SELECT status FROM campaigns WHERE id = '${campaignId}'`)).toBe("in-progress");
  expect(query(`SELECT count(*) FROM campaign_contacts WHERE campaign_id = '${campaignId}'`)).toBe("3");

  // The CSV's dynamic column reached the contact row the dispatcher will read.
  const overrides = query(`
    SELECT assistant_overrides::text FROM campaign_contacts
    WHERE campaign_id = '${campaignId}' AND position = 0`);
  expect(overrides).toContain("renewal_date");
  expect(overrides).toContain("2026-10-01");

  // Audience order is upload order.
  expect(query(`
    SELECT string_agg(number, ',' ORDER BY position) FROM campaign_contacts
    WHERE campaign_id = '${campaignId}'`)).toBe("+14155550100,+14155550101,4155550102");

  // And nothing was written to the browser store the old implementation used.
  const stored = await page.evaluate(() => window.localStorage.getItem("acalys.campaigns.v1"));
  expect(stored).toBeNull();

  /* --- it survives a reload ---------------------------------------- */

  await page.reload();
  await expect(page.getByText("Renewal outreach")).toBeVisible({ timeout: 20_000 });
  // The list reports call outcomes, not audience size, so what proves this row was rehydrated
  // from the server rather than the browser store is the live status arriving with it.
  await expect(page.getByRole("row", { name: /Renewal outreach/ }).first().getByText("In progress"))
    .toBeVisible();

  /* --- the detail view --------------------------------------------- */

  await page.getByText("Renewal outreach").click();
  await page.waitForURL((url) => url.pathname === `/campaigns/${campaignId}`);
  await expect(page.getByText("Audience")).toBeVisible();
  await expect(page.getByText("+14155550100")).toBeVisible();
  await expect(page.getByText("Ada Lovelace")).toBeVisible();
  // No Call has been placed, and the table says so rather than inventing one.
  await expect(page.getByText("No call placed").first()).toBeVisible();

  /* --- duplicate opens a pre-filled wizard, and launches nothing ---- */

  await page.getByRole("button", { name: "Duplicate" }).click();
  await page.waitForURL((url) =>
    url.pathname === "/campaigns/new" && url.searchParams.get("duplicateFrom") === campaignId);
  await expect(page.getByRole("heading", { name: "Duplicate campaign" })).toBeVisible();
  await expect(page.getByLabel("Campaign name")).toHaveValue("Renewal outreach (copy)", { timeout: 20_000 });
  // One click must not become live phone calls: nothing exists until Launch.
  expect(query(`
    SELECT count(*) FROM campaigns WHERE org_id = '${orgId}' AND name = 'Renewal outreach (copy)'`)).toBe("0");
  // Caller and number came across, so the details step is already complete.
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeEnabled();

  /* --- a header with no value blocks the copy ---------------------- */

  // Header values are write-only, so a duplicate always meets this case. The API drops an
  // empty-valued header, which would ship the webhook without its credential -- so the wizard
  // refuses to go on rather than launching without it.
  await page.getByRole("button", { name: "Webhook settings (optional)" }).click();
  await page.getByLabel("Server URL").fill("https://hooks.example.com/renewal-copy");
  await page.getByRole("button", { name: "Add Header" }).click();
  await page.getByLabel("Header key").fill("X-Renewal-Token");
  await expect(page.getByRole("alert").filter({ hasText: "Enter a value for the X-Renewal-Token header" }))
    .toBeVisible();
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await page.getByLabel("Header value").fill("renewal-secret");
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Next", exact: true }).click();

  /* --- the source's real audience, variables included -------------- */

  const copiedAudience = page.getByRole("complementary", { name: "Complete contact list" });
  await expect(copiedAudience).toBeVisible();
  await expect(copiedAudience.getByRole("columnheader", { name: "renewal_date" })).toBeVisible();
  await expect(copiedAudience.getByText("Ada Lovelace")).toBeVisible();
  await expect(copiedAudience.getByText("Alan Turing")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();

  await expect(page.getByText("Ready to launch")).toBeVisible();
  await expect(page.getByText("3 contacts")).toBeVisible();
  await page.getByRole("button", { name: "Launch campaign" }).click();
  const copyDialog = page.getByRole("dialog", { name: "Confirm campaign launch" });
  await copyDialog.getByRole("button", { name: "Launch campaign" }).click();
  await page.waitForURL((url) => url.pathname === "/campaigns");

  /* --- the copy is independent, and remembers where it came from --- */

  const copyId = query(`
    SELECT id FROM campaigns WHERE org_id = '${orgId}' AND name = 'Renewal outreach (copy)'`);
  expect(copyId).toMatch(/^camp_/);
  expect(copyId).not.toBe(campaignId);
  // Recorded through the dashboard's lineage-only field, which copies no configuration.
  expect(query(`SELECT duplicated_from_campaign_id FROM campaigns WHERE id = '${copyId}'`)).toBe(campaignId);
  // Same audience in the same order, entirely new contact rows, none of the source's outcomes.
  expect(query(`
    SELECT string_agg(number, ',' ORDER BY position) FROM campaign_contacts
    WHERE campaign_id = '${copyId}'`)).toBe("+14155550100,+14155550101,4155550102");
  expect(query(`
    SELECT count(*) FROM campaign_contacts
    WHERE campaign_id = '${copyId}' AND (call_id IS NOT NULL OR status <> 'contact.pending')`)).toBe("0");
  expect(query(`
    SELECT count(*) FROM campaign_contacts c JOIN campaign_contacts s
      ON s.campaign_id = '${campaignId}' AND s.id = c.id
    WHERE c.campaign_id = '${copyId}'`)).toBe("0");
  // The personalization survived the round trip through the wizard.
  const copiedOverrides = query(`
    SELECT assistant_overrides::text FROM campaign_contacts
    WHERE campaign_id = '${copyId}' AND position = 0`);
  expect(copiedOverrides).toContain("renewal_date");
  expect(copiedOverrides).toContain("2026-10-01");
  // The header was stored with its value -- encrypted, and never on the campaign row.
  expect(query(`SELECT count(*) FROM campaign_server_headers WHERE campaign_id = '${copyId}'`)).toBe("1");
  expect(query(`SELECT server::text FROM campaigns WHERE id = '${copyId}'`)).not.toContain("renewal-secret");

  /* --- cancel stops undialed contacts ------------------------------ */

  await page.goto(`/campaigns/${campaignId}`);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Cancelled")).toBeVisible({ timeout: 20_000 });
  expect(query(`SELECT status FROM campaigns WHERE id = '${campaignId}'`)).toBe("cancelled");
  expect(query(`SELECT ended_reason FROM campaigns WHERE id = '${campaignId}'`))
    .toBe("campaign.in-progress.ended-by-user");

  /* --- archive preserves history ----------------------------------- */

  await page.getByRole("button", { name: "Archive" }).click();
  await expect(page.getByText("Archived")).toBeVisible({ timeout: 20_000 });

  // Out of the working list...
  await page.goto("/campaigns");
  await expect(page.getByText("Renewal outreach (copy)")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Renewal outreach", { exact: true })).toBeHidden();

  // ...but nothing was deleted. A campaign is the record of real calls.
  expect(query(`SELECT count(*) FROM campaign_contacts WHERE campaign_id = '${campaignId}'`)).toBe("3");
  expect(Number(query(`
    SELECT count(*) FROM campaign_state_transitions WHERE campaign_id = '${campaignId}'`))).toBeGreaterThanOrEqual(2);
  expect(query(`SELECT archived_at IS NOT NULL FROM campaigns WHERE id = '${campaignId}'`)).toBe("t");

  // And it is still reachable under Archived.
  await page.getByRole("button", { name: /Archived/ }).click();
  await expect(page.getByText("Renewal outreach", { exact: true })).toBeVisible();
});

test("the wizard refuses an audience it cannot read, and a schedule it cannot honour", async ({ page }) => {
  const account = await signup(page, "campaign-validation");
  const orgId = query(`SELECT id FROM organizations WHERE name = '${account.organization.replace(/'/g, "''")}'`);
  await publishedAssistant(page, "Validation assistant");
  seedPhoneNumber(orgId, `+1415555${String(4000 + serial).slice(0, 4)}`);

  await page.goto("/campaigns/new");
  await page.getByLabel("Campaign name").fill("Validation");
  await page.getByRole("button", { name: "Phone Number" }).click();
  await page.getByRole("option").first().click();
  await page.getByRole("button", { name: "Select assistant" }).click();
  await page.getByRole("option", { name: "Validation assistant" }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();

  // A file with no `number` column is refused with the reason, not silently accepted.
  await page.getByLabel("Upload contacts CSV").setInputFiles({
    name: "bad.csv", mimeType: "text/csv",
    buffer: Buffer.from("phone,name\n+14155550100,Ada\n", "utf8"),
  });
  await expect(page.getByText(/needs a "number" column/)).toBeVisible();
  // And with no valid rows there is nothing to advance to.
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();

  await page.getByLabel("Upload contacts CSV").setInputFiles({
    name: "mixed.csv", mimeType: "text/csv",
    buffer: Buffer.from("number,name\n+14155550100,Ada\n,Nobody\n12,Too short\n", "utf8"),
  });
  // The good row survives; the two broken ones are reported by row number.
  await expect(page.getByText("1 valid")).toBeVisible();
  await expect(page.getByText(/2 rows could not be read/)).toBeVisible();
  await expect(page.getByText(/Row 2 has no phone number/)).toBeVisible();

  await page.getByRole("button", { name: "Next", exact: true }).click();

  // A schedule in the past is refused before anything is sent.
  await page.getByRole("button", { name: "Start immediately" }).click();
  await page.getByRole("option", { name: "Schedule for later" }).click();
  const past = new Date(Date.now() - 86_400_000).toISOString().slice(0, 16);
  await page.getByRole("textbox", { name: "Start", exact: true }).fill(past);
  await expect(page.getByText("The start time must be in the future.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Launch campaign" })).toBeDisabled();

  expect(query(`SELECT count(*) FROM campaigns WHERE org_id = '${orgId}'`)).toBe("0");
});
