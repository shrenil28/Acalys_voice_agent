import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Production readiness R3, slice 1: WHERE a real mail transport is required.
 *
 * The first version of this rule demanded SMTP of every production process, and the end-to-end run caught what
 * that means: the files worker and an API replica, neither of which delivers mail, refused to start on a
 * deployment with no SMTP configured (`files_worker_boot_failed`). A message waiting as a `pending` row is
 * recoverable; a fleet that will not boot is not.
 *
 * So the rule belongs to the process that publishes the outbox, and that process fails closed.
 */

/**
 * A complete production environment, stated here rather than inherited: this spec is about which
 * configurations are ACCEPTED, so it must not depend on values another setup file happens to provide.
 */
const PRODUCTION_BASE: Record<string, string> = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://acalys:acalys@127.0.0.1:5432/acalys_env_probe",
  CREDENTIAL_MASTER_KEY_BASE64: Buffer.alloc(32, 9).toString("base64"),
  DASHBOARD_ORIGIN: "https://app.acalys.test",
  SESSION_COOKIE_NAME: "__Host-acalys_session",
  DASHBOARD_GATEWAY_SHARED_SECRET: "a".repeat(48),
  AUTH_LOGIN_THROTTLE_KEY_SECRET: "b".repeat(48),
  FILE_MALWARE_SCAN_ACKNOWLEDGE_DISABLED: "true",
};

const TOUCHED = [
  ...Object.keys(PRODUCTION_BASE),
  "EMAIL_TRANSPORT",
  "EMAIL_OUTBOX_PUBLISHER_ENABLED",
  "EMAIL_FROM_ADDRESS",
  "SMTP_HOST",
];

const original = new Map<string, string | undefined>(TOUCHED.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
});

/** `env()` caches on first read, so each case parses in a freshly imported module. */
async function parse(overrides: Record<string, string>): Promise<{ ok: true } | { ok: false; message: string }> {
  vi.resetModules();
  for (const [key, value] of Object.entries({ ...PRODUCTION_BASE, ...overrides })) process.env[key] = value;
  const { env } = await import("../../src/config/env.js");
  try {
    env();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

describe("a production process that publishes the email outbox", () => {
  it("refuses to boot on the transport that reaches nobody", async () => {
    const result = await parse({
      EMAIL_OUTBOX_PUBLISHER_ENABLED: "true",
      EMAIL_TRANSPORT: "log",
      SMTP_HOST: "smtp.acalys.test",
      EMAIL_FROM_ADDRESS: "no-reply@acalys.test",
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("The log transport delivers nothing");
  });

  it("refuses to boot without a server to send through, or an address to send from", async () => {
    const noHost = await parse({
      EMAIL_OUTBOX_PUBLISHER_ENABLED: "true",
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "",
      EMAIL_FROM_ADDRESS: "no-reply@acalys.test",
    });
    expect(noHost.ok === false && noHost.message).toContain("SMTP_HOST is required");

    const noFrom = await parse({
      EMAIL_OUTBOX_PUBLISHER_ENABLED: "true",
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.acalys.test",
      EMAIL_FROM_ADDRESS: "",
    });
    expect(noFrom.ok === false && noFrom.message).toContain("EMAIL_FROM_ADDRESS is required");
  });

  it("boots when it can actually deliver", async () => {
    const result = await parse({
      EMAIL_OUTBOX_PUBLISHER_ENABLED: "true",
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.acalys.test",
      EMAIL_FROM_ADDRESS: "no-reply@acalys.test",
    });
    expect(result.ok, result.ok === false ? result.message : "").toBe(true);
  });
});

describe("a production process that does not publish the outbox", () => {
  it("boots on a deployment with no SMTP configured, instead of taking the fleet down", async () => {
    // The regression the end-to-end run caught: this is every worker, and every API replica that only
    // enqueues. Mail waits as pending rows until a publisher is configured.
    const result = await parse({
      EMAIL_OUTBOX_PUBLISHER_ENABLED: "false",
      EMAIL_TRANSPORT: "log",
      SMTP_HOST: "",
      EMAIL_FROM_ADDRESS: "",
    });
    expect(result.ok, result.ok === false ? result.message : "").toBe(true);
  });
});
