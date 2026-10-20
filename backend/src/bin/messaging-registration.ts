import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Database } from "../common/db/database.js";
import { env } from "../config/env.js";
import { REGISTRATION_STATUSES, type RegistrationStatus } from "../modules/messaging/compliance/registration-domain.js";
import { MessagingRegistrationService } from "../modules/messaging/compliance/messaging-registration.service.js";
import {
  HEADER_ACTIVITY, RESOURCE_VERIFICATIONS, ROUTE_STATUSES, TEMPLATE_ACTIVITY,
  setHeaderActivity, setResourceVerification, setRouteStatus, setTemplateActivity,
} from "../modules/messaging/compliance/india/india-operator.js";
import { setSenderTransportVerification } from "../modules/messaging/messaging-sender-transport.js";

/**
 * The operator entry point for sender registrations (SMS phase 2B).
 *
 * The only way, until a provider integration exists, to record what a regulator or carrier
 * decided about a registration: an Acalys operator who has checked the regulator's or provider's
 * own record says so here. The result is `manual_verified` -- never `provider_api` -- and every
 * change names the operator (`--by`) and is audited. The lifecycle is the same one the database
 * enforces: expired and cancelled are final, and nothing jumps from draft to approved.
 *
 *   us-report                                  (every active US sender: class, grace, registration state; read-only)
 *   show       --org <orgId> --id <registrationId>
 *   transition --org <orgId> --id <registrationId> --to <status> --by <operator>
 *              [--external-id <id>] [--reason <code>] [--expires <ISO date>]
 *
 * India (SMS phase 4A), each after checking the DLT platform's or provider's own record:
 *   india-route             --org <orgId> --id <routeId>    --status <draft|action_required|pending|ready|blocked> --by <operator>
 *   india-resource          --org <orgId> --id <resourceId> --verification <declared|manual_verified|revoked> --by <operator>
 *   india-header-activity   --org <orgId> --id <headerId>   --state <active|temporarily_deactivated|suspended|blacklisted> --by <operator>
 *   india-template-activity --org <orgId> --id <templateId> --state <active|temporarily_deactivated|reactivation_pending|suspended|blacklisted> --by <operator>
 *
 * Sender transport (SMS phase 4B), after checking the provider account's own record (for Exotel:
 * the account's approved Sender IDs and its SMS enablement, which no Exotel API reads back):
 *   transport-verify --org <orgId> --id <endpointId> --verified <yes|no> --account-messaging <unknown|enabled|not_enabled> --by <operator>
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

/**
 * The migration impact of US enforcement: every active US sender, whether it predates enforcement
 * (and so is inside the grace period), and the state of what it is linked to. Changes nothing.
 */
async function usReport(database: Database): Promise<void> {
  const rows = await database.db.execute(sql`
    SELECT e.org_id, e.id AS endpoint_id, e.provider, e.sender_class, e.compliance_grandfathered_at IS NOT NULL AS grandfathered,
           coalesce(string_agg(r.registration_type || ':' || r.status || ':' || l.assignment_status, ',' ORDER BY r.registration_type), '') AS registrations
      FROM messaging_endpoints e
      LEFT JOIN messaging_endpoint_registrations l ON l.endpoint_id = e.id
      LEFT JOIN messaging_registrations r ON r.id = l.registration_id
     WHERE e.active AND e.kind = 'e164' AND e.address LIKE '+1%'
     GROUP BY e.org_id, e.id, e.provider, e.sender_class, e.compliance_grandfathered_at
     ORDER BY e.org_id, e.id
  `);
  // Organization and endpoint ids only: never the numbers themselves.
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "us-report") {
    const { database, close } = connect();
    try {
      await usReport(database);
    } finally {
      await close();
    }
    return;
  }
  const orgId = option(rest, "--org");
  const id = option(rest, "--id");
  if (command?.startsWith("india-") && orgId && id) {
    const operator = option(rest, "--by");
    if (!operator) throw new Error("--by <operator> is required for every change.");
    const pick = <T extends string>(name: string, allowed: readonly T[]): T => {
      const value = option(rest, name);
      if (!value || !(allowed as readonly string[]).includes(value)) throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
      return value as T;
    };
    const { database, close } = connect();
    try {
      const result = command === "india-route" ? await setRouteStatus(database, orgId, id, pick("--status", ROUTE_STATUSES), operator)
        : command === "india-resource" ? await setResourceVerification(database, orgId, id, pick("--verification", RESOURCE_VERIFICATIONS), operator)
          : command === "india-header-activity" ? await setHeaderActivity(database, orgId, id, pick("--state", HEADER_ACTIVITY), operator)
            : command === "india-template-activity" ? await setTemplateActivity(database, orgId, id, pick("--state", TEMPLATE_ACTIVITY), operator)
              : null;
      if (!result) throw new Error(`Unknown command ${command}.`);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
      await close();
    }
    return;
  }
  if (command === "transport-verify" && orgId && id) {
    const operator = option(rest, "--by");
    if (!operator) throw new Error("--by <operator> is required for every change.");
    const verified = option(rest, "--verified");
    const accountMessaging = option(rest, "--account-messaging");
    if (verified !== "yes" && verified !== "no") throw new Error("--verified must be yes or no.");
    if (accountMessaging !== "unknown" && accountMessaging !== "enabled" && accountMessaging !== "not_enabled") {
      throw new Error("--account-messaging must be one of: unknown, enabled, not_enabled.");
    }
    const { database, close } = connect();
    try {
      const state = await setSenderTransportVerification(database, orgId, id, { verified: verified === "yes", accountMessaging }, operator);
      process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    } finally {
      await close();
    }
    return;
  }
  if (!command || !["show", "transition"].includes(command) || !orgId || !id) {
    throw new Error("Usage: messaging-registration <show | transition> --org <orgId> --id <registrationId> [--to <status> --by <operator>] ...");
  }
  const { database, close } = connect();
  const registrations = new MessagingRegistrationService(database);
  try {
    if (command === "show") {
      process.stdout.write(`${JSON.stringify(await registrations.get(orgId, id), null, 2)}\n`);
      return;
    }
    const to = option(rest, "--to");
    const operator = option(rest, "--by");
    if (!operator) throw new Error("--by <operator> is required for every change.");
    if (!to || !(REGISTRATION_STATUSES as readonly string[]).includes(to)) {
      throw new Error(`--to must be one of: ${REGISTRATION_STATUSES.join(", ")}.`);
    }
    const reason = option(rest, "--reason");
    if (reason !== undefined && !/^[a-z][a-z0-9_]{0,63}$/.test(reason)) throw new Error("--reason must be a snake_case code.");
    const expires = option(rest, "--expires");
    const expiresAt = expires === undefined ? undefined : new Date(expires);
    if (expiresAt && !Number.isFinite(expiresAt.getTime())) throw new Error("--expires must be an ISO date.");
    const registration = await registrations.transition(orgId, id, {
      to: to as RegistrationStatus,
      reasonCode: reason,
      externalRegistrationId: option(rest, "--external-id"),
      expiresAt,
    }, "operator", { kind: "operator", operator });
    process.stdout.write(`${JSON.stringify(registration, null, 2)}\n`);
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
