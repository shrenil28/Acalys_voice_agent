import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";
import { execFileSync } from "node:child_process";

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const PASSWORD = "correct-horse-battery-staple";
let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now().toString(36)}-${serial}`;
  return {
    token,
    email: `${prefix}-${token}@example.com`,
    organization: `${prefix} ${token}`,
  };
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sql(statement: string): void {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for Calls/Squad E2E fixtures");
  execFileSync("psql", [DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: "pipe" });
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
  await page.getByLabel("First name").fill("Calls");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  return account;
}

async function sessionInfo(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/acalys/auth/session", {
      credentials: "include",
      cache: "no-store",
    });
    return {
      status: response.status,
      body: await response.json().catch(() => null),
    };
  });
}

type BrowserApiResult<T = unknown> = {
  status: number;
  body: T;
  etag: string | null;
};

async function browserApi<T = unknown>(
  page: Page,
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<BrowserApiResult<T>> {
  return page.evaluate(async ({ method, route, body, headers }) => {
    const response = await fetch(`/api/acalys${route}`, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json().catch(() => null),
      etag: response.headers.get("etag"),
    };
  }, { method, route, body, headers });
}

async function createPublishedAssistant(page: Page, name: string): Promise<string> {
  const created = await browserApi<{ id: string }>(page, "POST", "/assistants", { name });
  expect(created.status).toBe(201);
  expect(created.body.id).toBeTruthy();
  expect(created.etag).toBeTruthy();

  const published = await browserApi(
    page,
    "POST",
    `/assistants/${encodeURIComponent(created.body.id)}/publish`,
    {},
    { "if-match": created.etag! },
  );
  expect(published.status).toBe(200);
  return created.body.id;
}

/**
 * A saved Squad and the membership row its entry Assistant is required to have.
 *
 * A Squad whose entry Assistant is not one of its members would start a Call on an Assistant
 * outside the Squad, so `squads_entry_is_member_trigger` refuses it. Being DEFERRABLE
 * INITIALLY DEFERRED the check lands at COMMIT, which is why both rows go in ONE statement:
 * psql runs a single `-c` as one transaction, so the Squad and its member commit together.
 */
function persistSquad(orgId: string, id: string, name: string, entryAssistantId: string): void {
  sql(`INSERT INTO squads (id, org_id, name, entry_assistant_id, created_at, updated_at)
       VALUES (${sqlLiteral(id)}, ${sqlLiteral(orgId)}, ${sqlLiteral(name)}, ${sqlLiteral(entryAssistantId)}, now(), now());
       INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name, position, created_at, updated_at)
       VALUES (${sqlLiteral(`sqm_${id}`)}, ${sqlLiteral(orgId)}, ${sqlLiteral(id)}, ${sqlLiteral(entryAssistantId)}, 'entry', 0, now(), now())`);
}

function persistOptionSquads(orgId: string, entryAssistantId: string, token: string, count: number): void {
  const ids = Array.from({ length: count }, (_, index) => `sqd_opt_${token}_${String(index + 1).padStart(2, "0")}`);
  const squadRows = ids.map((id, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return `(${sqlLiteral(id)}, ${sqlLiteral(orgId)}, ${sqlLiteral(`Option Squad ${token} ${suffix}`)}, ${sqlLiteral(entryAssistantId)}, now(), now())`;
  });
  // Same one-transaction requirement as persistSquad: every Squad needs its entry member
  // present by COMMIT.
  const memberRows = ids.map(
    (id) =>
      `(${sqlLiteral(`sqm_${id}`)}, ${sqlLiteral(orgId)}, ${sqlLiteral(id)}, ${sqlLiteral(entryAssistantId)}, 'entry', 0, now(), now())`,
  );
  sql(
    `INSERT INTO squads (id, org_id, name, entry_assistant_id, created_at, updated_at) VALUES ${squadRows.join(",")};
     INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name, position, created_at, updated_at) VALUES ${memberRows.join(",")}`,
  );
}

function softDeleteSquad(orgId: string, squadId: string): void {
  sql(`UPDATE squads SET deleted_at = now(), updated_at = now()
       WHERE org_id = ${sqlLiteral(orgId)} AND id = ${sqlLiteral(squadId)}`);
}

async function createWebCall(page: Page, target: { assistantId?: string; squadId?: string }): Promise<{ id: string }> {
  const created = await browserApi<{ id: string }>(page, "POST", "/calls", {
    transport: { type: "web" },
    ...target,
  });
  expect(created.status).toBe(201);
  expect(created.body.id).toBeTruthy();
  return created.body;
}

function callRow(page: Page, callId: string) {
  return page.getByRole("button", { name: `Select row ${callId}` }).locator("..");
}

function callsResponse(page: Page, predicate: (url: URL) => boolean) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET"
      && url.pathname === "/api/acalys/calls"
      && predicate(url);
  });
}

function squadOptionsResponse(page: Page, predicate: (url: URL) => boolean) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET"
      && url.pathname === "/api/acalys/logs/calls/filter-options"
      && url.searchParams.get("kind") === "squad"
      && predicate(url);
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test.describe.serial("production Calls/Squad dashboard stack", () => {
  let context: BrowserContext;
  let page: Page;
  let orgA = "";
  let assistantA = "";
  let primarySquad = "";
  let primarySquadName = "";
  let otherSquad = "";
  let deletedSquad = "";
  let deletedSquadName = "";
  let slowSquadName = "";
  let foreignSquad = "";
  let foreignSquadName = "";
  let primaryCall = "";
  let secondPrimaryCall = "";
  let unrelatedCall = "";
  let deletedHistoricalCall = "";
  let foreignCall = "";
  let fixtureToken = "";

  const initialOptionsRelease = deferred();
  const slowOptionsRelease = deferred();
  let initialOptionsCaptured = false;
  let slowOptionsCaptured = false;
  let failRecoverableOnce = true;

  async function routeSquadOptions(route: Route) {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/acalys/logs/calls/filter-options" || url.searchParams.get("kind") !== "squad") {
      await route.continue();
      return;
    }

    const query = url.searchParams.get("q") ?? "";
    if (!query && !initialOptionsCaptured) {
      initialOptionsCaptured = true;
      const response = await route.fetch();
      await initialOptionsRelease.promise;
      await route.fulfill({ response });
      return;
    }

    if (query === `recoverable-${fixtureToken}` && failRecoverableOnce) {
      failRecoverableOnce = false;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "E2E_TEMPORARY",
            message: "Temporary Squad option failure",
            retryable: true,
          },
        }),
      });
      return;
    }

    if (query === `slow-${fixtureToken}`) {
      slowOptionsCaptured = true;
      const response = await route.fetch();
      await slowOptionsRelease.promise;
      try {
        await route.fulfill({ response });
      } catch {
        // The UI intentionally aborts stale requests. A route whose browser-side
        // request was cancelled can no longer be fulfilled, which is the desired path.
      }
      return;
    }

    await route.continue();
  }

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    page = await context.newPage();

    const accountA = await signup(page, "calls-squad-a");
    fixtureToken = accountA.token.replaceAll("-", "_");
    const sessionA = await sessionInfo(page);
    expect(sessionA.status).toBe(200);
    orgA = sessionA.body.organization.id;

    assistantA = await createPublishedAssistant(page, `E2E Calls Assistant ${fixtureToken}`);
    primarySquad = `sqd_primary_${fixtureToken}`;
    primarySquadName = `Primary Squad ${fixtureToken}`;
    otherSquad = `sqd_other_${fixtureToken}`;
    deletedSquad = `sqd_deleted_${fixtureToken}`;
    deletedSquadName = `Deleted Historical Squad ${fixtureToken}`;
    const slowSquad = `sqd_slow_${fixtureToken}`;
    slowSquadName = `slow-${fixtureToken} squad`;

    persistSquad(orgA, primarySquad, primarySquadName, assistantA);
    persistSquad(orgA, otherSquad, `Other Squad ${fixtureToken}`, assistantA);
    persistSquad(orgA, deletedSquad, deletedSquadName, assistantA);
    persistSquad(orgA, slowSquad, slowSquadName, assistantA);
    persistOptionSquads(orgA, assistantA, fixtureToken, 30);

    primaryCall = (await createWebCall(page, { squadId: primarySquad })).id;
    secondPrimaryCall = (await createWebCall(page, { squadId: primarySquad })).id;
    deletedHistoricalCall = (await createWebCall(page, { squadId: deletedSquad })).id;
    await createWebCall(page, { squadId: slowSquad });
    for (let index = 1; index <= 30; index += 1) {
      const suffix = String(index).padStart(2, "0");
      await createWebCall(page, { squadId: `sqd_opt_${fixtureToken}_${suffix}` });
    }
    for (let index = 0; index < 9; index += 1) {
      await createWebCall(page, { assistantId: assistantA });
    }
    // Keep the unrelated saved-Squad Call newest so the browser can deterministically
    // prove that removing/rewinding the Squad filter returns the broader first page.
    unrelatedCall = (await createWebCall(page, { squadId: otherSquad })).id;
    softDeleteSquad(orgA, deletedSquad);

    const foreignContext = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const foreignPage = await foreignContext.newPage();
      const foreignAccount = await signup(foreignPage, "calls-squad-b");
      const foreignSession = await sessionInfo(foreignPage);
      expect(foreignSession.status).toBe(200);
      const foreignOrg = foreignSession.body.organization.id;
      const foreignAssistant = await createPublishedAssistant(foreignPage, `Foreign Assistant ${foreignAccount.token}`);
      foreignSquad = `sqd_foreign_${foreignAccount.token.replaceAll("-", "_")}`;
      foreignSquadName = `Foreign Tenant Squad ${foreignAccount.token}`;
      persistSquad(foreignOrg, foreignSquad, foreignSquadName, foreignAssistant);
      foreignCall = (await createWebCall(foreignPage, { squadId: foreignSquad })).id;
    } finally {
      await foreignContext.close();
    }

    await page.route("**/api/acalys/logs/calls/filter-options?**", routeSquadOptions);
  });

  test.afterAll(async () => {
    initialOptionsRelease.resolve();
    slowOptionsRelease.resolve();
    await context?.close();
  });

  test("loads remote Squad options and preserves server-backed filtering through URL navigation", async () => {
    await page.goto("/logs");
    await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
    await expect.poll(() => initialOptionsCaptured).toBe(true);

    await page.getByRole("button", { name: "Squads", exact: true }).click();
    const squadSearch = page.getByLabel("Search squads...");
    await expect(squadSearch).toBeVisible();
    await expect(squadSearch.locator("xpath=../..").locator("svg.animate-spin")).toBeVisible();
    initialOptionsRelease.resolve();

    await expect(page.getByRole("button", { name: "Load more", exact: true })).toBeVisible();
    const loadMoreResponse = squadOptionsResponse(page, (url) => Boolean(url.searchParams.get("cursor")));
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    expect((await loadMoreResponse).status()).toBe(200);

    const byNameResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === primarySquadName);
    await squadSearch.fill(primarySquadName);
    expect((await byNameResponse).status()).toBe(200);
    await expect(page.getByRole("button", { name: primarySquadName, exact: true })).toBeVisible();

    const byIdResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === primarySquad);
    await squadSearch.fill(primarySquad);
    expect((await byIdResponse).status()).toBe(200);
    await expect(page.getByRole("button", { name: primarySquadName, exact: true })).toBeVisible();

    const emptyQuery = `missing-${fixtureToken}`;
    const emptyResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === emptyQuery);
    await squadSearch.fill(emptyQuery);
    expect((await emptyResponse).status()).toBe(200);
    await expect(page.getByText("No results found.", { exact: true })).toBeVisible();

    const primarySearchResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === primarySquadName);
    await squadSearch.fill(primarySquadName);
    await primarySearchResponse;

    const filteredCalls = callsResponse(page, (url) => url.searchParams.get("squadIds") === primarySquad && !url.searchParams.has("cursor"));
    await page.getByRole("button", { name: primarySquadName, exact: true }).click();
    const filteredResponse = await filteredCalls;
    expect(filteredResponse.status()).toBe(200);
    expect(new URL(filteredResponse.url()).searchParams.get("squadIds")).toBe(primarySquad);

    await expect(callRow(page, primaryCall)).toBeVisible();
    await expect(callRow(page, secondPrimaryCall)).toBeVisible();
    await expect(page.getByRole("button", { name: `Select row ${unrelatedCall}` })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `Select row ${foreignCall}` })).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get("squads")).toBe(primarySquad);

    await page.reload();
    await expect(page.getByRole("button", { name: "Squads", exact: true })).toContainText("Squads (1)");
    await expect(callRow(page, primaryCall)).toBeVisible();
    await expect(page.getByRole("button", { name: `Select row ${unrelatedCall}` })).toHaveCount(0);

    const sharedUrl = page.url();
    const reopened = await context.newPage();
    try {
      await reopened.goto(sharedUrl);
      await expect(reopened.getByRole("button", { name: "Squads", exact: true })).toContainText("Squads (1)");
      await expect(callRow(reopened, primaryCall)).toBeVisible();
      await expect(reopened.getByRole("button", { name: `Select row ${unrelatedCall}` })).toHaveCount(0);
    } finally {
      await reopened.close();
    }

    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.get("squads")).toBeNull();
    await expect(callRow(page, unrelatedCall)).toBeVisible();

    await page.goForward();
    await expect.poll(() => new URL(page.url()).searchParams.get("squads")).toBe(primarySquad);
    await expect(callRow(page, primaryCall)).toBeVisible();
    await expect(page.getByRole("button", { name: `Select row ${unrelatedCall}` })).toHaveCount(0);

    await page.getByRole("button", { name: "Squads", exact: true }).click();
    const retainedSearch = page.getByLabel("Search squads...");
    const otherSearch = squadOptionsResponse(page, (url) => url.searchParams.get("q") === `Other Squad ${fixtureToken}`);
    await retainedSearch.fill(`Other Squad ${fixtureToken}`);
    await otherSearch;
    await expect(page.getByRole("button", { name: primarySquadName, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Squads", exact: true })).toContainText("Squads (1)");

    const broadenedCalls = callsResponse(page, (url) => !url.searchParams.has("squadIds") && !url.searchParams.has("cursor"));
    await page.getByRole("button", { name: primarySquadName, exact: true }).click();
    expect((await broadenedCalls).status()).toBe(200);
    await expect.poll(() => new URL(page.url()).searchParams.get("squads")).toBeNull();
    await expect(callRow(page, unrelatedCall)).toBeVisible();
  });

  test("resets cursor pagination, composes Squad with Call ID, preserves detail deep links, and blocks foreign tenant data", async () => {
    const initialList = callsResponse(page, (url) => url.searchParams.get("limit") === "25" && !url.searchParams.has("squadIds"));
    await page.goto("/logs");
    await initialList;

    const pageSizeResponse = callsResponse(page, (url) => url.searchParams.get("limit") === "10" && !url.searchParams.has("cursor"));
    await page.getByLabel("Rows per page").selectOption("10");
    await pageSizeResponse;

    const nextResponsePromise = callsResponse(page, (url) => url.searchParams.get("limit") === "10" && Boolean(url.searchParams.get("cursor")));
    await page.getByRole("button", { name: "Next page" }).click();
    const nextResponse = await nextResponsePromise;
    expect(nextResponse.status()).toBe(200);
    await expect(page.getByText(/Page 2 of/)).toBeVisible();

    await page.getByRole("button", { name: "Squads", exact: true }).click();
    const squadSearch = page.getByLabel("Search squads...");
    const optionResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === primarySquadName);
    await squadSearch.fill(primarySquadName);
    await optionResponse;
    const resetResponsePromise = callsResponse(page, (url) =>
      url.searchParams.get("squadIds") === primarySquad
      && url.searchParams.get("limit") === "10"
      && !url.searchParams.has("cursor"));
    await page.getByRole("button", { name: primarySquadName, exact: true }).click();
    await resetResponsePromise;
    await expect(page.getByText(/Page 1 of/)).toBeVisible();

    await page.getByRole("button", { name: "Call ID", exact: true }).click();
    const callIdInput = page.getByLabel("Enter Call ID");
    const composedResponsePromise = callsResponse(page, (url) =>
      url.searchParams.get("squadIds") === primarySquad
      && url.searchParams.get("id") === primaryCall);
    await callIdInput.fill(primaryCall);
    const composedResponse = await composedResponsePromise;
    expect(composedResponse.status()).toBe(200);
    await expect(callRow(page, primaryCall)).toBeVisible();
    await expect(page.getByRole("button", { name: `Select row ${secondPrimaryCall}` })).toHaveCount(0);

    const disjointResponsePromise = callsResponse(page, (url) =>
      url.searchParams.get("squadIds") === primarySquad
      && url.searchParams.get("id") === unrelatedCall);
    await callIdInput.fill(unrelatedCall);
    await disjointResponsePromise;
    await expect(page.getByText("No call logs available", { exact: true })).toBeVisible();

    const restoreResponsePromise = callsResponse(page, (url) =>
      url.searchParams.get("squadIds") === primarySquad
      && !url.searchParams.has("id"));
    await callIdInput.fill("");
    await restoreResponsePromise;
    await expect(callRow(page, primaryCall)).toBeVisible();

    await callRow(page, primaryCall).getByTitle(primaryCall).click();
    await expect(page.getByRole("dialog", { name: "Call details" })).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("call")).toBe(primaryCall);
    expect(new URL(page.url()).searchParams.get("squads")).toBe(primarySquad);
    await expect(page.getByRole("dialog", { name: "Call details" })).toContainText(primarySquadName);

    await page.getByRole("button", { name: "Close call details" }).click();
    await expect(page.getByRole("dialog", { name: "Call details" })).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get("call")).toBeNull();
    expect(new URL(page.url()).searchParams.get("squads")).toBe(primarySquad);

    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.get("squads")).toBeNull();
    await page.goForward();
    await expect.poll(() => new URL(page.url()).searchParams.get("squads")).toBe(primarySquad);
    await expect(callRow(page, primaryCall)).toBeVisible();

    const foreignUrlResponse = callsResponse(page, (url) => url.searchParams.get("squadIds") === foreignSquad);
    await page.goto(`/logs?squads=${encodeURIComponent(foreignSquad)}`);
    const foreignFiltered = await foreignUrlResponse;
    expect(foreignFiltered.status()).toBe(200);
    await expect(page.getByText("No call logs available", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `Select row ${foreignCall}` })).toHaveCount(0);

    const replay = await page.evaluate(async (squadId) => {
      const response = await fetch(`/api/acalys/calls?squadIds=${encodeURIComponent(squadId)}&limit=25`, {
        credentials: "include",
        cache: "no-store",
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    }, foreignSquad);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual([]);

    await page.getByRole("button", { name: "Squads", exact: true }).click();
    const foreignOptionResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === foreignSquadName);
    await page.getByLabel("Search squads...").fill(foreignSquadName);
    await foreignOptionResponse;
    await expect(page.getByRole("button", { name: foreignSquadName, exact: true })).toHaveCount(0);
  });

  test("renders deleted historical Squads and recovers from option errors without stale-response overwrite", async () => {
    const deletedListResponse = callsResponse(page, (url) => url.searchParams.get("squadIds") === deletedSquad);
    await page.goto(`/logs?squads=${encodeURIComponent(deletedSquad)}`);
    await deletedListResponse;
    await expect(callRow(page, deletedHistoricalCall)).toBeVisible();
    await expect(page.getByTitle(`${deletedSquadName} · ${deletedSquad}`)).toBeVisible();

    await page.getByRole("button", { name: "Squads", exact: true }).click();
    const deletedSearchResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === deletedSquadName);
    const squadSearch = page.getByLabel("Search squads...");
    await squadSearch.fill(deletedSquadName);
    await deletedSearchResponse;
    await expect(page.getByRole("button", { name: `${deletedSquadName} (deleted)`, exact: true })).toBeVisible();

    const staleCreate = await browserApi(page, "POST", "/calls", {
      transport: { type: "web" },
      squadId: deletedSquad,
    });
    expect(staleCreate.status).toBe(404);

    const recoverableQuery = `recoverable-${fixtureToken}`;
    await squadSearch.fill(recoverableQuery);
    await expect(page.getByText("Temporary Squad option failure", { exact: true })).toBeVisible();
    const retryResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === recoverableQuery);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect((await retryResponse).status()).toBe(200);
    await expect(page.getByText("No results found.", { exact: true })).toBeVisible();
    await expect(squadSearch).toHaveValue(recoverableQuery);

    const slowQuery = `slow-${fixtureToken}`;
    await squadSearch.fill(slowQuery);
    await expect.poll(() => slowOptionsCaptured).toBe(true);

    const newestResponse = squadOptionsResponse(page, (url) => url.searchParams.get("q") === primarySquadName);
    await squadSearch.fill(primarySquadName);
    expect((await newestResponse).status()).toBe(200);
    await expect(page.getByRole("button", { name: primarySquadName, exact: true })).toBeVisible();

    slowOptionsRelease.resolve();
    await expect(page.getByRole("button", { name: primarySquadName, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: slowSquadName, exact: true })).toHaveCount(0);
  });
});