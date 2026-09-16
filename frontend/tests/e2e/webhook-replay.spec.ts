import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sql(statement: string): void {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for webhook replay E2E fixtures");
  execFileSync("psql", [DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: "pipe" });
}

function query(statement: string): string {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for webhook replay E2E fixtures");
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
  await page.getByLabel("First name").fill("Replay");
  await page.getByLabel("Last name").fill("Operator");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  return account;
}

function orgIdFor(organizationName: string): string {
  return query(`SELECT id FROM organizations WHERE name = ${sqlLiteral(organizationName)} LIMIT 1`);
}

/**
 * Seed one event with a completed failed delivery, which is the realistic state an operator
 * would be looking at when they decide to replay.
 */
function seedFailedDelivery(orgId: string, eventId: string, deliveryId: string): void {
  sql(`INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload, state, attempts, claim_generation, published_at)
       VALUES (${sqlLiteral(eventId)}, ${sqlLiteral(orgId)}, 'assistant.created', 'assistant', 'asst_e2e', '{"seeded":true}'::jsonb, 'pending', 1, 1, NULL)`);
  sql(`INSERT INTO webhook_deliveries (id, org_id, outbox_event_id, event_type, url, attempt, outcome, retryable, reason)
       VALUES (${sqlLiteral(deliveryId)}, ${sqlLiteral(orgId)}, ${sqlLiteral(eventId)}, 'assistant.created',
               'https://hooks.example.com/acalys', 1, 'failed', true, 'endpoint responded 500')`);
}

test.describe.serial("production webhook delivery replay", () => {
  test("an operator replays a failed delivery without altering history", async ({ page }) => {
    const account = await signup(page, "replay-e2e");
    const orgId = orgIdFor(account.organization);
    const eventId = `evt_e2e_${Date.now()}`;
    const deliveryId = `whd_e2e_${Date.now()}`;
    seedFailedDelivery(orgId, eventId, deliveryId);

    await page.goto("/settings/organization");

    // The failed attempt is visible in the delivery history.
    await page.getByText("Webhook Deliveries", { exact: true }).scrollIntoViewIfNeeded();
    const deliveries = page.locator("text=endpoint responded 500");
    await expect(deliveries.first()).toBeVisible();

    // Replay requires an explicit confirmation, because it sends to a real endpoint.
    await page.getByLabel(/^Replay assistant\.created/).first().click();
    await expect(page.getByRole("button", { name: "Send replay" })).toBeVisible();
    await page.getByRole("button", { name: "Send replay" }).click();

    // The request is durably recorded, attributed to the operator, before any delivery.
    await expect
      .poll(() => query(`SELECT count(*)::int FROM webhook_replay_requests WHERE org_id = ${sqlLiteral(orgId)}`), { timeout: 10_000 })
      .toBe("1");
    expect(query(`SELECT outbox_event_id FROM webhook_replay_requests WHERE org_id = ${sqlLiteral(orgId)}`)).toBe(eventId);
    expect(query(`SELECT requested_by_user_id IS NOT NULL FROM webhook_replay_requests WHERE org_id = ${sqlLiteral(orgId)}`)).toBe("t");

    // The original event and its historical delivery row are untouched.
    expect(query(`SELECT payload::text FROM outbox_events WHERE id = ${sqlLiteral(eventId)}`)).toContain("seeded");
    expect(query(`SELECT outcome FROM webhook_deliveries WHERE id = ${sqlLiteral(deliveryId)}`)).toBe("failed");
    expect(query(`SELECT reason FROM webhook_deliveries WHERE id = ${sqlLiteral(deliveryId)}`)).toBe("endpoint responded 500");

    // A separate execution row carries the replay, reproducing the event exactly.
    expect(query(`SELECT count(*)::int FROM outbox_events WHERE replay_of_event_id = ${sqlLiteral(eventId)}`)).toBe("1");
    expect(query(`SELECT payload::text FROM outbox_events WHERE replay_of_event_id = ${sqlLiteral(eventId)}`))
      .toBe(query(`SELECT payload::text FROM outbox_events WHERE id = ${sqlLiteral(eventId)}`));

    // The operator action is auditable.
    expect(query(`SELECT count(*)::int FROM audit_events WHERE org_id = ${sqlLiteral(orgId)} AND action = 'organization.webhook_delivery.replayed'`)).toBe("1");
  });

  test("the replay control is reachable and operable by keyboard", async ({ page }) => {
    const account = await signup(page, "replay-a11y");
    const orgId = orgIdFor(account.organization);
    const eventId = `evt_a11y_${Date.now()}`;
    seedFailedDelivery(orgId, eventId, `whd_a11y_${Date.now()}`);

    await page.goto("/settings/organization");
    const replayButton = page.getByLabel(/^Replay assistant\.created/).first();
    await expect(replayButton).toBeVisible();

    await replayButton.focus();
    await expect(replayButton).toBeFocused();
    await page.keyboard.press("Enter");

    // Confirmation appears and receives focus, so the flow can be completed without a mouse.
    const confirm = page.getByRole("button", { name: "Send replay" });
    await expect(confirm).toBeVisible();
    await expect(confirm).toBeFocused();

    // Escaping via Cancel leaves history untouched and sends nothing.
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    expect(query(`SELECT count(*)::int FROM webhook_replay_requests WHERE org_id = ${sqlLiteral(orgId)}`)).toBe("0");
  });
});
