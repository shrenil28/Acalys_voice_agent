import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { Database } from "../common/db/database.js";
import { auditEvents } from "../common/db/schema.js";
import { newId } from "../common/security/ids.js";
import { env } from "../config/env.js";
import {
  readOutboundCallingPolicy,
  upsertOutboundCallingPolicy,
} from "../modules/telephony/outbound/outbound-calling-policy.js";

/**
 * The operator entry point for per-organization outbound calling (T3).
 *
 * Outbound calling needs BOTH the deployment switch (TELEPHONY_OUTBOUND_ENABLED) and an
 * organization enabled here. Every change names the operator (`--by`) and is audited.
 *
 *   show    --org <orgId>
 *   enable  --org <orgId> --by <operator> [--countries 1,44] [--calls-per-minute 10] [--daily-minutes 60]
 *   set     --org <orgId> --by <operator> [--countries ...] [--calls-per-minute ...] [--daily-minutes ...]
 *   disable --org <orgId> --by <operator>
 *
 * SMS (T7 4a) has its own switch and cap, set with `set`: `--sms on|off` and `--sms-daily 100`.
 */

function connect(): { database: Database; close: () => Promise<void> } {
  const client = postgres(env().DATABASE_URL, { max: 2, prepare: false });
  const database = { db: drizzle(client) } as unknown as Database;
  return { database, close: async () => { await client.end({ timeout: 5 }); } };
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
}

function integer(args: readonly string[], name: string, min: number, max: number): number | undefined {
  const raw = option(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return value;
}

function countries(args: readonly string[]): string[] | undefined {
  const raw = option(args, "--countries");
  if (raw === undefined) return undefined;
  const codes = [...new Set(raw.split(",").map((code) => code.trim().replace(/^\+/, "")))];
  if (codes.length === 0 || codes.some((code) => !/^[1-9][0-9]{0,2}$/.test(code))) {
    throw new Error("--countries must be comma-separated country calling codes, e.g. 1,44.");
  }
  return codes;
}

function smsSwitch(args: readonly string[]): boolean | undefined {
  const raw = option(args, "--sms");
  if (raw === undefined) return undefined;
  if (raw !== "on" && raw !== "off") throw new Error("--sms must be on or off.");
  return raw === "on";
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const orgId = option(rest, "--org");
  if (!command || !["show", "enable", "set", "disable"].includes(command) || !orgId) {
    throw new Error("Usage: outbound-calling-policy <show | enable | set | disable> --org <orgId> [--by <operator>] ...");
  }
  const { database, close } = connect();
  try {
    if (command === "show") {
      const policy = await readOutboundCallingPolicy(database.db, orgId);
      process.stdout.write(`${JSON.stringify(policy ?? { orgId, enabled: false, note: "no policy: outbound refused" }, null, 2)}\n`);
      return;
    }
    const updatedBy = option(rest, "--by");
    if (!updatedBy) throw new Error("--by <operator> is required for every change.");
    const change = {
      ...(command === "enable" ? { enabled: true } : command === "disable" ? { enabled: false } : {}),
      allowedCountryCodes: countries(rest),
      callsPerMinute: integer(rest, "--calls-per-minute", 1, 1000),
      dailyMinutesCap: integer(rest, "--daily-minutes", 1, 1_000_000),
      smsEnabled: smsSwitch(rest),
      smsDailyCap: integer(rest, "--sms-daily", 1, 1_000_000),
    };
    const policy = await database.db.transaction(async (tx) => {
      const written = await upsertOutboundCallingPolicy(tx as unknown as Database["db"], { orgId, updatedBy, ...change });
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "system",
        actorId: null,
        action: "organization.outbound_calling_policy.updated",
        resourceType: "organization",
        resourceId: orgId,
        metadata: {
          operator: updatedBy,
          enabled: written.enabled,
          allowedCountryCodes: written.allowedCountryCodes,
          callsPerMinute: written.callsPerMinute,
          dailyMinutesCap: written.dailyMinutesCap,
        },
      });
      return written;
    });
    process.stdout.write(`${JSON.stringify(policy, null, 2)}\n`);
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (cause !== undefined) {
    process.stderr.write(`Database operation failed${typeof cause.code === "string" ? ` (SQLSTATE ${cause.code})` : ""}.\n`);
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
});
