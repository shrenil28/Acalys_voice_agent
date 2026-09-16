import { expect, test, type Page } from "@playwright/test";
import { confirmSignupEmails } from "./confirm-email";

/**
 * The invariant, proved in a real browser:
 *
 *   No secret-bearing production configuration may use browser storage as authoritative or
 *   persistent state.
 *
 * An earlier implementation persisted Server Configuration credentials -- `clientSecret` in
 * plaintext -- into `localStorage`. Anyone who used that dialog still has those values. Unit
 * tests cover the sanitising policy; what they cannot show is that the residue never reaches
 * the running page, so that is asserted here against the built app.
 *
 * The synthetic secret is a fixed marker rather than anything real, and the run is configured
 * with trace/screenshot/video off, so the value cannot be captured into an artifact.
 */

const PASSWORD = "correct-horse-battery-staple";
const SETTINGS_KEY = "acalys.settings.v1";

/** Distinctive enough that finding it anywhere is unambiguous. */
const LEGACY_SECRET = "SYNTHETIC-LEGACY-CLIENT-SECRET-a1b2c3d4";
const NESTED_SECRET = "SYNTHETIC-NESTED-BEARER-TOKEN-e5f6g7h8";

let serial = 0;

function identity(prefix: string) {
  serial += 1;
  const token = `${Date.now()}-${serial}`;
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
  await page.getByLabel("First name").fill("Residue");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(account.organization);
  await page.getByLabel("Work Email").fill(account.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");
  await expect(page.getByRole("button", { name: account.organization }).first()).toBeVisible();
  return account;
}

/** Write what the previous implementation would have left behind. */
async function seedLegacyResidue(page: Page, extra: Record<string, unknown> = {}) {
  await page.evaluate(
    ([key, secret, nested, more]) => {
      window.localStorage.setItem(
        key as string,
        JSON.stringify({
          org: { name: "Preserved Org", timeout: 42, credentialId: "none" },
          hideChannelPrompt: true,
          credentials: [{ id: "legacy-1", name: "Legacy", clientSecret: secret }],
          auth: { credentials: { token: nested } },
          ...(more as Record<string, unknown>),
        }),
      );
    },
    [SETTINGS_KEY, LEGACY_SECRET, NESTED_SECRET, extra] as const,
  );
}

/**
 * Wait for the app to have actually rendered.
 *
 * `networkidle` was used here and is the wrong signal: it requires 500ms with no network
 * activity at all, so any polling or keepalive makes it time out regardless of whether the
 * page is ready. The organization button is the same rendered-app signal the rest of the
 * suite waits on, and the bootstrap purge runs when the bundle is evaluated, so seeing it
 * means the purge has already happened.
 */
async function appReady(page: Page, organization: string) {
  await expect(page.getByRole("button", { name: organization }).first()).toBeVisible({
    timeout: 20_000,
  });
}

async function storedSettings(page: Page): Promise<string | null> {
  return page.evaluate((key) => window.localStorage.getItem(key), SETTINGS_KEY);
}

test.describe.serial("legacy credential residue in browser storage", () => {
  test("is purged on the next load, without the user visiting Settings", async ({ page }) => {
    const account = await signup(page, "residue-purge");
    await seedLegacyResidue(page);

    // Reload onto the dashboard, NOT onto Settings. The cleanup used to live in an effect
    // that only ran when a credentials-consuming page mounted, so a user who never opened
    // Settings kept the plaintext indefinitely.
    await page.goto("/");
    await appReady(page, account.organization);

    const raw = await storedSettings(page);
    expect(raw ?? "").not.toContain(LEGACY_SECRET);
    // Nested secret material is removed too: a guard that only inspects the top level
    // regresses the moment somebody stores { auth: { credentials: { token } } }.
    expect(raw ?? "").not.toContain(NESTED_SECRET);

    // Unrelated preferences survive. Clearing a security problem must not destroy data it
    // never touched.
    expect(raw ?? "").toContain("Preserved Org");
    expect(JSON.parse(raw ?? "{}")).toMatchObject({
      org: { name: "Preserved Org", timeout: 42 },
      hideChannelPrompt: true,
    });
  });

  test("never reaches the DOM, and is not sent to the server", async ({ page }) => {
    const account = await signup(page, "residue-dom");
    await seedLegacyResidue(page);

    // Every request body and URL is inspected, so a "cleanup" that helpfully uploaded the
    // residue would fail here rather than look like success.
    const leaked: string[] = [];
    page.on("request", (request) => {
      const body = request.postData() ?? "";
      if (body.includes(LEGACY_SECRET) || request.url().includes(LEGACY_SECRET)) {
        leaked.push(`${request.method()} ${request.url()}`);
      }
      if (body.includes(NESTED_SECRET) || request.url().includes(NESTED_SECRET)) {
        leaked.push(`${request.method()} ${request.url()}`);
      }
    });
    const consoleText: string[] = [];
    page.on("console", (message) => consoleText.push(message.text()));

    await page.goto("/settings/organization");
    await appReady(page, account.organization);

    expect(leaked).toEqual([]);
    expect(await page.content()).not.toContain(LEGACY_SECRET);
    expect(consoleText.join(" ")).not.toContain(LEGACY_SECRET);
    // The residue is destroyed rather than migrated: values of unknown provenance must not
    // become authoritative server state without the user choosing to enter them.
    const raw = await storedSettings(page);
    expect(raw ?? "").not.toContain(LEGACY_SECRET);
    expect(raw ?? "").not.toContain(NESTED_SECRET);
    // Asserted explicitly rather than tolerating an absent entry: if sanitising had removed
    // the whole record it would have taken the user's unrelated preferences with it, which
    // is the failure the three-way semantics exist to prevent.
    expect(JSON.parse(raw ?? "null")).toMatchObject({ org: { name: "Preserved Org" } });
  });

  test("does not come back when settings are saved again", async ({ page }) => {
    const account = await signup(page, "residue-resave");
    await seedLegacyResidue(page);
    await page.goto("/settings/organization");
    await appReady(page, account.organization);

    // A real persisted write is the whole point of this test. The previous version fell back
    // to dispatching a resize event when the control was not visible, which mutates nothing
    // -- so it could pass without the write path ever running.
    const timeout = page.getByLabel(/timeout/i).first();
    await expect(timeout).toBeVisible({ timeout: 15_000 });
    await timeout.fill("31");
    await timeout.blur();

    // Wait for the store to have actually persisted, rather than for a fixed delay.
    await expect
      .poll(async () => JSON.parse((await storedSettings(page)) ?? "{}")?.org?.timeout, {
        timeout: 15_000,
      })
      .toBe(31);

    const raw = await storedSettings(page);
    expect(raw ?? "").not.toContain(LEGACY_SECRET);
    expect(raw ?? "").not.toContain(NESTED_SECRET);
  });

  test("a sanitized entry survives mounting Settings unchanged", async ({ page }) => {
    // The exact post-bootstrap shape: preferences present, no credential material left. A
    // superseded cleanup helper was still wired into a Settings-only hook and read "no
    // credentials key" as "delete the entry", so opening Settings destroyed the preferences
    // the sanitizer had just preserved. Two cleanup paths, individually plausible, wrong in
    // composition.
    const account = await signup(page, "residue-sanitized");
    await page.evaluate(
      ([key]) => {
        window.localStorage.setItem(
          key as string,
          JSON.stringify({
            org: { name: "Survives Settings", timeout: 55, credentialId: "none" },
            hideChannelPrompt: true,
          }),
        );
      },
      [SETTINGS_KEY] as const,
    );

    await page.goto("/settings/organization");
    await appReady(page, account.organization);

    const parsed = JSON.parse((await storedSettings(page)) ?? "null");
    expect(parsed).toMatchObject({
      org: { name: "Survives Settings", timeout: 55 },
      hideChannelPrompt: true,
    });
  });

  test("an entry holding only preferences is left intact", async ({ page }) => {
    const account = await signup(page, "residue-preferences");
    // No credential material at all. The previous helper deleted the whole entry in this
    // case, so a user who never created a credential lost every unrelated preference.
    await page.evaluate(
      ([key]) => {
        window.localStorage.setItem(
          key as string,
          JSON.stringify({ org: { name: "Untouched Org", timeout: 77 }, hideChannelPrompt: true }),
        );
      },
      [SETTINGS_KEY] as const,
    );

    await page.goto("/");
    await appReady(page, account.organization);

    const parsed = JSON.parse((await storedSettings(page)) ?? "null");
    expect(parsed).toMatchObject({
      org: { name: "Untouched Org", timeout: 77 },
      hideChannelPrompt: true,
    });
  });
});
