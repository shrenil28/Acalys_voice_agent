import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

/**
 * The invariant, proved in a real browser against the real stack:
 *
 *   Admitting a Squad Call freezes the whole multi-agent system that Call will run, and
 *   nothing anyone does to the Squad afterwards changes it.
 *
 * This covers browser -> Next gateway -> backend -> PostgreSQL, and stops at the runtime
 * boundary. It does NOT prove a LiveKit room connects or that a handoff happens on a live
 * call: that needs real provider credentials and is recorded as unverified in
 * docs/SQUAD_PARITY_LEDGER.md. What it does prove is that the exact topology the worker will
 * consume is the one that was admitted.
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
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for the Squad admission E2E");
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
  await page.getByLabel("First name").fill("Squad");
  await page.getByLabel("Last name").fill("Admission");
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
    return {
      status: response.status,
      etag: response.headers.get("etag"),
      body: await response.json().catch(() => null),
    };
  }, [path, init] as const);
}

/** An Assistant published so a Call can actually be admitted against it. */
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
 * One account and one fixture set for both halves.
 *
 * Originally because the harness left the global edge rate limiter at its production default and
 * the suite ran close to that ceiling: a second signup and a second set of Assistants here was
 * once enough to push an unrelated spec into a 429. The harness now raises that limiter for
 * itself -- see `scripts/run-auth-e2e.sh` -- because squeezing every test to fit a ceiling this
 * suite does not assert was coupling unrelated specs together.
 *
 * Sharing the fixtures is still right on its own terms: the cost of a test is not only its own
 * runtime, and neither half of this spec needs an account the other half cannot see.
 */
test("a Squad Call freezes the graph the runtime will execute, and later edits do not touch it", async ({ page }) => {
  await signup(page, "squad-admission");

  const greeterId = await publishedAssistant(page, "Greeter");
  const billingId = await publishedAssistant(page, "Billing");

  const squad = await api(page, "/squads", {
    method: "POST",
    body: {
      name: "Admission Squad",
      entryMemberName: "greeter",
      members: [
        {
          assistantId: greeterId, memberName: "greeter",
          handoffTools: [{ name: "handoff_to_billing", destinations: [{ kind: "member", toMemberName: "billing" }] }],
        },
        { assistantId: billingId, memberName: "billing" },
      ],
    },
  });
  expect(squad.status).toBe(201);
  const squadId = squad.body.id as string;

  const call = await api(page, "/calls", { method: "POST", body: { transport: { type: "web" }, squadId } });
  expect(call.status).toBe(201);
  const callId = call.body.id as string;

  /* ---- what PostgreSQL holds is what the worker will load ------------------ */

  const [frozenSquadId, frozenEntry, memberCount] = query(
    `SELECT squad_id, squad_entry_member_name, jsonb_array_length(squad_members)
     FROM call_runtime_resolutions WHERE call_id = '${callId}'`,
  ).split("|");
  expect(frozenSquadId).toBe(squadId);
  expect(frozenEntry).toBe("greeter");
  expect(memberCount).toBe("2");

  // Every member carries the published version it will run.
  expect(query(
    `SELECT count(*) FROM call_runtime_resolutions, jsonb_array_elements(squad_members) AS member
     WHERE call_id = '${callId}' AND member ->> 'assistantVersionId' IS NOT NULL`,
  )).toBe("2");

  // And the routing, so who can reach whom is settled before the call starts.
  const routingCount = () => query(
    `SELECT count(*) FROM call_runtime_resolutions,
            jsonb_array_elements(squad_members) AS member,
            jsonb_array_elements(COALESCE(member -> 'handoffTools', '[]'::jsonb)) AS tool
     WHERE call_id = '${callId}' AND tool ->> 'name' = 'handoff_to_billing'`,
  );
  expect(routingCount()).toBe("1");

  const admittedBillingVersion = query(
    `SELECT member ->> 'assistantVersionId'
     FROM call_runtime_resolutions, jsonb_array_elements(squad_members) AS member
     WHERE call_id = '${callId}' AND member ->> 'memberName' = 'billing'`,
  );

  /* ---- now move the Squad on underneath it -------------------------------- */

  const current = await api(page, `/squads/${squadId}`);
  const rewired = await api(page, `/squads/${squadId}/composition`, {
    method: "PUT", etag: current.etag!,
    body: {
      entryMemberName: "greeter",
      members: [
        { assistantId: greeterId, memberName: "greeter" },
        { assistantId: billingId, memberName: "billing" },
      ],
    },
  });
  expect(rewired.status).toBe(200);

  const assistant = await api(page, `/assistants/${billingId}`);
  const changed = await api(page, `/assistants/${billingId}/model`, {
    method: "PATCH", etag: assistant.etag!, body: { systemPrompt: "REPUBLISHED" },
  });
  expect(changed.status).toBe(200);
  expect((await api(page, `/assistants/${billingId}/publish`, {
    method: "POST", body: {}, etag: changed.etag!,
  })).status).toBe(200);

  // The greeter can no longer reach billing, and billing has a newer version -- but the
  // admitted Call still describes the multi-agent system it agreed to run.
  expect(routingCount()).toBe("1");
  expect(admittedBillingVersion).not.toBe(
    query(`SELECT published_version_id FROM assistants WHERE id = '${billingId}'`),
  );
});
