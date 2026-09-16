import { execFileSync } from "node:child_process";

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

/**
 * Confirms the email address of every account that has just signed up.
 *
 * Production readiness R3 slice 2 refuses every mutating request from an unverified account, and signing up
 * through the browser leaves exactly that. Without this, each of these suites would be testing the
 * verification gate instead of the flow it names -- API keys, Squads, campaigns, files and the rest.
 *
 * The gate itself is proven where it belongs: its decision-table unit spec, and the backend verification
 * suite, which drives real links against genuinely unverified accounts. Here the address is simply confirmed,
 * the way a customer clicking the link confirms it, so the rest of the product is exercised with the rule ON.
 *
 * Every unverified account is confirmed rather than one by id: these suites run against a disposable
 * end-to-end database, and each test owns its own organization.
 */
export function confirmSignupEmails(): void {
  if (!DATABASE_URL) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required to confirm end-to-end accounts");
  execFileSync(
    "psql",
    [DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-c", "UPDATE users SET email_verified_at = now() WHERE email_verified_at IS NULL"],
    { encoding: "utf8" },
  );
}
