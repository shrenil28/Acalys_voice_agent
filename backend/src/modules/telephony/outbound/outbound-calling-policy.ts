import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../../common/db/database.js";
import { organizationOutboundCallingPolicies } from "../../../common/db/schema.js";
import { TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND } from "../telephony-jobs.js";
import { enqueueOutboundTrunkJob } from "./outbound-trunk-jobs.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { isEmergencyNumber } from "../emergency-numbers.js";

/**
 * Per-organization outbound calling controls (migration 0110).
 *
 * Checked twice. Admission refuses early with a clear reason; the dial checks again,
 * authoritatively, under a row lock on the organization's policy -- a Call scheduled last week
 * is dialed under the policy in force now, and two dials racing each other cannot both fit into
 * the last minute of a budget.
 */

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Policy = typeof organizationOutboundCallingPolicies.$inferSelect;

/**
 * Destinations refused regardless of an organization's allowlist: premium-rate and satellite or
 * international-network ranges, the classic toll-fraud targets. Country calling codes are
 * prefix-free, so a prefix match is exact.
 */
export const BLOCKED_DESTINATION_PREFIXES: readonly string[] = [
  "+1900", // NANP premium rate
  "+1976", // NANP historic premium exchange
  "+870", // Inmarsat
  "+881", // Global Mobile Satellite System
  "+882", // International networks
  "+883", // International networks
  "+888", // Telecommunications for disaster relief (OCHA)
  "+979", // International premium rate service
];

const E164 = /^\+[1-9][0-9]{6,14}$/;

export type DestinationRefusal = "emergency_number" | "not_e164" | "blocked_range" | "country_not_allowed";

export function destinationRefusal(destination: string, allowedCountryCodes: readonly string[]): DestinationRefusal | null {
  // First, and before the shape check: `+91112` is not E.164-shaped, and calling it a malformed
  // number would hide that it is an emergency line Acalys will never dial.
  if (isEmergencyNumber(destination)) return "emergency_number";
  if (!E164.test(destination)) return "not_e164";
  if (BLOCKED_DESTINATION_PREFIXES.some((prefix) => destination.startsWith(prefix))) return "blocked_range";
  if (!allowedCountryCodes.some((code) => destination.startsWith(`+${code}`))) return "country_not_allowed";
  return null;
}

async function readPolicyTx(tx: Transaction, orgId: string, lock: boolean): Promise<Policy | undefined> {
  const query = tx.select().from(organizationOutboundCallingPolicies)
    .where(eq(organizationOutboundCallingPolicies.orgId, orgId)).limit(1);
  const [policy] = lock ? await query.for("update") : await query;
  return policy;
}

function notEnabled(): ApiError {
  return new ApiError(
    403,
    "OUTBOUND_CALLING_NOT_ENABLED",
    "Outbound phone calling is not enabled for this organization.",
  );
}

/** The reason (and which customer), never the number: that is already in the caller's request. */
function refused(reason: DestinationRefusal, index?: number): ApiError {
  if (reason === "emergency_number") {
    return new ApiError(
      422,
      "EMERGENCY_NUMBER_REFUSED",
      "Acalys is not an emergency-calling service and does not dial emergency numbers.",
      index === undefined ? { reason } : { reason, index },
    );
  }
  return new ApiError(
    422,
    "OUTBOUND_DESTINATION_NOT_ALLOWED",
    "This destination cannot be dialed under the organization's outbound calling policy.",
    index === undefined ? { reason } : { reason, index },
  );
}

/** Admission: the organization may dial, and every destination is allowed. */
export async function assertOutboundAdmissionTx(tx: Transaction, orgId: string, destinations: readonly string[]): Promise<void> {
  const policy = await readPolicyTx(tx, orgId, false);
  if (!policy?.enabled) throw notEnabled();
  destinations.forEach((destination, index) => {
    const reason = destinationRefusal(destination, policy.allowedCountryCodes);
    if (reason) throw refused(reason, index);
  });
}

/**
 * The authoritative check at dial time, reserving the dial's maximum duration against today's
 * budget. Serialized per organization by the policy row lock, held until the caller's
 * transaction (which inserts the dial attempt) commits.
 */
export async function reserveOutboundDialTx(tx: Transaction, input: {
  orgId: string;
  destination: string;
  maxCallDurationSeconds: number;
}): Promise<void> {
  const policy = await readPolicyTx(tx, input.orgId, true);
  if (!policy?.enabled) throw notEnabled();
  const reason = destinationRefusal(input.destination, policy.allowedCountryCodes);
  if (reason) throw refused(reason);

  const usage = await usageTx(tx, input.orgId);

  if ((usage?.lastMinute ?? 0) >= policy.callsPerMinute) {
    throw new ApiError(
      429,
      "OUTBOUND_RATE_LIMITED",
      "The organization's outbound dial rate was reached; the Call will be retried.",
      {},
      true,
    );
  }
  const reserving = Math.ceil(input.maxCallDurationSeconds / 60);
  if ((usage?.minutesToday ?? 0) + reserving > policy.dailyMinutesCap) {
    throw new ApiError(
      422,
      "OUTBOUND_DAILY_MINUTES_EXHAUSTED",
      "The organization's daily outbound minutes are used up.",
      { dailyMinutesCap: policy.dailyMinutesCap },
    );
  }
}

/**
 * The organization's outbound usage that the rate and the daily budget count: dials placed, and
 * transfer legs -- a transfer to a phone number is an outbound call the customer pays for too.
 * A leg still ringing or live counts at its worst case; a finished one at what it actually ran.
 */
async function usageTx(tx: Transaction, orgId: string): Promise<{ lastMinute: number; minutesToday: number } | undefined> {
  const [usage] = await tx.execute(sql`
    WITH window_start AS (
      SELECT LEAST(
        clock_timestamp() - interval '1 minute',
        date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      ) AS since,
      date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS today
    ),
    legs AS (
      SELECT attempt.created_at,
        CASE
          WHEN attempt.state IN ('awaiting_runtime', 'dialing')
            THEN ceil(attempt.max_call_duration_seconds / 60.0)
          WHEN attempt.state = 'answered' AND call.ended_at IS NOT NULL
            THEN ceil(GREATEST(extract(epoch FROM call.ended_at - attempt.answered_at), 0) / 60.0)
          WHEN attempt.state = 'answered'
            THEN ceil(attempt.max_call_duration_seconds / 60.0)
          ELSE 0
        END AS minutes
      FROM call_outbound_dial_attempts attempt
      JOIN calls call ON call.org_id = attempt.org_id AND call.id = attempt.call_id, window_start
      WHERE attempt.org_id = ${orgId} AND attempt.created_at >= window_start.since
      UNION ALL
      SELECT transfer.created_at,
        CASE
          WHEN transfer.verb <> 'dial' THEN 0
          WHEN transfer.state IN ('requested', 'dialing', 'bridged')
            THEN ceil(COALESCE(transfer.max_call_duration_seconds, 0) / 60.0)
          WHEN transfer.state = 'completed'
            THEN ceil(GREATEST(extract(epoch FROM transfer.completed_at - transfer.answered_at), 0) / 60.0)
          ELSE 0
        END AS minutes
      FROM call_transfers transfer, window_start
      WHERE transfer.org_id = ${orgId} AND transfer.created_at >= window_start.since
      UNION ALL
      -- An inbound call forwarded to its number's fallback is a leg on the same carrier bill.
      SELECT forward.fallback_decided_at,
        ceil(COALESCE(forward.fallback_settled_seconds, forward.fallback_max_seconds) / 60.0)
      FROM inbound_call_admissions forward, window_start
      WHERE forward.org_id = ${orgId} AND forward.fallback_state = 'forwarded'
        AND forward.fallback_decided_at >= window_start.since
    )
    SELECT
      count(*) FILTER (WHERE legs.created_at > clock_timestamp() - interval '1 minute')::int AS "lastMinute",
      COALESCE(sum(legs.minutes) FILTER (WHERE legs.created_at >= window_start.today), 0)::int AS "minutesToday"
    FROM legs, window_start
  `) as unknown as Array<{ lastMinute: number; minutesToday: number }>;
  return usage;
}

/**
 * The authoritative check before a transfer leaves Acalys, under the same policy row lock as a
 * dial. A transfer is outbound calling: the organization must be enabled for it, a phone
 * destination must be allowed (the premium and satellite blocks apply whatever the allowlist
 * says), and the leg counts against the per-minute rate and -- when Acalys dials it -- today's
 * minutes, reserved at its worst case.
 */
export async function reserveTransferTx(tx: Transaction, input: {
  orgId: string;
  destinationKind: "phone" | "sip";
  target: string;
  verb: "refer" | "dial";
  maxCallDurationSeconds: number;
}): Promise<void> {
  const policy = await readPolicyTx(tx, input.orgId, true);
  if (!policy?.enabled) throw notEnabled();
  if (input.destinationKind === "phone") {
    const reason = destinationRefusal(input.target, policy.allowedCountryCodes);
    if (reason) throw refused(reason);
  }
  const usage = await usageTx(tx, input.orgId);
  if ((usage?.lastMinute ?? 0) >= policy.callsPerMinute) {
    throw new ApiError(429, "OUTBOUND_RATE_LIMITED", "The organization's outbound call rate was reached.", {}, true);
  }
  const reserving = input.verb === "dial" ? Math.ceil(input.maxCallDurationSeconds / 60) : 0;
  if ((usage?.minutesToday ?? 0) + reserving > policy.dailyMinutesCap) {
    throw new ApiError(
      422,
      "OUTBOUND_DAILY_MINUTES_EXHAUSTED",
      "The organization's daily outbound minutes are used up.",
      { dailyMinutesCap: policy.dailyMinutesCap },
    );
  }
}

/**
 * The authoritative check before one SMS is recorded and sent (T7 slice 4a), under the policy
 * row lock so two sends racing for the last message of the day cannot both fit.
 *
 * SMS has its own switch (`sms_enabled`, off by default) and its own daily cap, counted from the
 * message log; the destination rules are the outbound ones (emergency numbers, blocked ranges,
 * the country allowlist). Opt-out is checked by the caller before this, so a refused recipient
 * never counts toward the cap.
 */
export async function reserveSmsSendTx(tx: Transaction, input: { orgId: string; to: string }): Promise<void> {
  const policy = await readPolicyTx(tx, input.orgId, true);
  if (!policy?.smsEnabled) {
    throw new ApiError(403, "SMS_NOT_ENABLED", "Sending SMS is not enabled for this organization.");
  }
  const reason = destinationRefusal(input.to, policy.allowedCountryCodes);
  if (reason) throw refused(reason);
  const [today] = await tx.execute(sql`
    SELECT count(*)::int AS sent FROM sms_messages
     WHERE org_id = ${input.orgId} AND direction = 'outbound'
       AND created_at >= date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  `) as unknown as Array<{ sent: number }>;
  if ((today?.sent ?? 0) >= policy.smsDailyCap) {
    throw new ApiError(429, "SMS_DAILY_CAP_REACHED", "The organization's daily SMS limit is reached.", {
      smsDailyCap: policy.smsDailyCap,
    });
  }
}

/** Operator write, used by the policy CLI. */
export async function upsertOutboundCallingPolicy(db: Database["db"], input: {
  orgId: string;
  updatedBy: string;
  enabled?: boolean;
  allowedCountryCodes?: string[];
  callsPerMinute?: number;
  dailyMinutesCap?: number;
  smsEnabled?: boolean;
  smsDailyCap?: number;
}): Promise<Policy> {
  const values = {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.allowedCountryCodes ? { allowedCountryCodes: input.allowedCountryCodes } : {}),
    ...(input.callsPerMinute !== undefined ? { callsPerMinute: input.callsPerMinute } : {}),
    ...(input.dailyMinutesCap !== undefined ? { dailyMinutesCap: input.dailyMinutesCap } : {}),
    ...(input.smsEnabled !== undefined ? { smsEnabled: input.smsEnabled } : {}),
    ...(input.smsDailyCap !== undefined ? { smsDailyCap: input.smsDailyCap } : {}),
  };
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(organizationOutboundCallingPolicies).values({
      orgId: input.orgId,
      updatedBy: input.updatedBy,
      allowedCountryCodes: input.allowedCountryCodes ?? ["1"],
      ...values,
    }).onConflictDoUpdate({
      target: organizationOutboundCallingPolicies.orgId,
      set: { ...values, updatedBy: input.updatedBy, updatedAt: sql`clock_timestamp()` },
    }).returning();
    // A carrier that enforces its own destination list (Telnyx) holds a copy of the allowed
    // countries; it converges now, in the same transaction, rather than at the next sweep.
    if (input.allowedCountryCodes) {
      const bindings = await tx.execute(sql`
        SELECT id FROM telephony_outbound_trunk_bindings
         WHERE org_id = ${input.orgId} AND provider_key = 'telnyx'
           AND deleted_at IS NULL AND deprovision_requested_at IS NULL
      `) as unknown as Array<{ id: string }>;
      for (const binding of bindings) {
        await enqueueOutboundTrunkJob(tx, input.orgId, binding.id, TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND);
      }
    }
    return row!;
  });
}

export async function readOutboundCallingPolicy(db: Database["db"], orgId: string): Promise<Policy | undefined> {
  const [row] = await db.select().from(organizationOutboundCallingPolicies)
    .where(and(eq(organizationOutboundCallingPolicies.orgId, orgId))).limit(1);
  return row;
}
