import { expect, test } from "@playwright/test";

/**
 * The invariant, proved in a real browser:
 *
 *   Opening the Squads list reports no failure, because nothing failed.
 *
 * React runs the list's load effect, tears it down and runs it again on every mount in
 * development, which aborts the first request. That abort used to reach the user as
 * "Could not save: The dashboard API did not respond in time" -- over a page whose only
 * request was a GET that succeeded on its second run, for an account that had never saved
 * anything. Only a browser reproduces it: the double-invoke, the abort and the banner all
 * come from React and the fetch layer, none of which a request-mapping test exercises.
 */

const PASSWORD = "correct-horse-battery-staple";

/** Long enough to cover the retry backoff the abandoned request used to spend before failing. */
const SETTLE_MS = 3_000;

test("opening the Squads list reports no error", async ({ page }) => {
  const token = Date.now().toString(36);
  await page.goto("/signup");
  await page.getByLabel("First name").fill("Squad");
  await page.getByLabel("Last name").fill("Owner");
  await page.getByLabel("Organization").fill(`Load Cancellation ${token}`);
  await page.getByLabel("Work Email").fill(`squad-load-${token}@example.com`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign Up" }).click();
  await page.waitForURL((url) => url.pathname !== "/signup");

  await page.goto("/squads");
  await expect(page.getByRole("heading", { name: "Create Your First Squad" })).toBeVisible({
    timeout: 25_000,
  });

  // The banner arrived late, after the abandoned request had exhausted its retries, so the
  // list rendering successfully first is not on its own evidence that nothing was reported.
  await page.waitForTimeout(SETTLE_MS);
  await expect(page.getByText("Could not save:")).toHaveCount(0);
});
