import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { inboundCallAdmissions, phoneNumbers } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { env } from "../../../config/env.js";
import { reserveTransferTx } from "../../telephony/outbound/outbound-calling-policy.js";
import type { InboundRefusalCode } from "../inbound-admission.service.js";

/**
 * Where a refused inbound call goes instead of nowhere: the number's fallback destination.
 *
 * ## When
 *
 * Only for refusals a person could still take: the number has nothing routed, its Assistant or
 * Squad is gone or unpublished, or the organization has no room for one more call (including the
 * Acalys-side breach where its concurrency row is missing -- the caller is still helped). Never
 * for an unknown or unregistered number: there is no organization to act for, and forwarding on a
 * stranger's behalf is exactly what a caller probing the deployment would want.
 *
 * ## Under what policy
 *
 * A forward is an outbound leg on the customer's carrier, so it passes the same live gate as a
 * transfer (owner decision, 2026-10-02): outbound calling enabled, the destination's country
 * allowed and outside the blocked ranges, the rate, and the daily minutes, reserving the forward's
 * time limit until the carrier reports its real duration. A fallback that is itself a number
 * registered on Acalys is skipped, so two numbers cannot forward a caller between each other.
 *
 * ## Once
 *
 * The decision is written on the admission in its own transaction, after the refusal committed,
 * so the policy row's lock never nests inside admission's concurrency lock. A carrier retry finds
 * it and replays the same forward without reserving again; a crash before it was written leaves
 * the next delivery to decide it. Any failure here returns no forward: the caller then hears the
 * refusal they would have heard anyway, never silence.
 */

export type InboundForward = { readonly destination: string; readonly maxSeconds: number };

export type InboundFallbackCode =
  | "fallback_not_configured"
  | "fallback_loop"
  | "fallback_not_enabled"
  | "fallback_destination_not_allowed"
  | "fallback_destination_emergency"
  | "fallback_rate_limited"
  | "fallback_minutes_exhausted";

export const FALLBACK_ELIGIBLE_REFUSALS: ReadonlySet<InboundRefusalCode> = new Set<InboundRefusalCode>([
  "number_not_routed",
  "route_target_missing",
  "route_target_unpublished",
  "organization_concurrency_exhausted",
  "concurrency_invariant_missing",
]);

const POLICY_CODES: Readonly<Record<string, InboundFallbackCode>> = {
  OUTBOUND_CALLING_NOT_ENABLED: "fallback_not_enabled",
  OUTBOUND_DESTINATION_NOT_ALLOWED: "fallback_destination_not_allowed",
  EMERGENCY_NUMBER_REFUSED: "fallback_destination_emergency",
  OUTBOUND_RATE_LIMITED: "fallback_rate_limited",
  OUTBOUND_DAILY_MINUTES_EXHAUSTED: "fallback_minutes_exhausted",
};

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

@Injectable()
export class InboundFallbackService {
  constructor(private readonly database: Database) {}

  /** The forward for this refused admission, deciding it if nobody has yet; null for none. */
  async resolve(admissionId: string): Promise<InboundForward | null> {
    return this.database.db.transaction(async (tx) => {
      const [admission] = await tx.select().from(inboundCallAdmissions)
        .where(eq(inboundCallAdmissions.id, admissionId)).limit(1).for("update");
      if (!admission || admission.state !== "refused") return null;
      if (admission.fallbackState === "forwarded") {
        return { destination: admission.fallbackDestination!, maxSeconds: admission.fallbackMaxSeconds! };
      }
      if (admission.fallbackState === "not_forwarded") return null;
      if (!admission.orgId || !admission.phoneNumberId
        || !FALLBACK_ELIGIBLE_REFUSALS.has(admission.refusalCode as InboundRefusalCode)) {
        return null;
      }

      const [number] = await tx.select({ number: phoneNumbers.number, fallback: phoneNumbers.fallbackDestination })
        .from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, admission.orgId),
          eq(phoneNumbers.id, admission.phoneNumberId),
          isNull(phoneNumbers.deletedAt),
        )).limit(1);
      const destination = number?.fallback ?? "";
      const maxSeconds = env().TELEPHONY_FALLBACK_MAX_SECONDS;
      const refused = await this.gateTx(tx, admission.orgId, destination, number?.number ?? null, maxSeconds);

      if (refused) {
        await tx.update(inboundCallAdmissions).set({
          fallbackState: "not_forwarded",
          fallbackCode: refused,
          fallbackDecidedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        }).where(eq(inboundCallAdmissions.id, admission.id));
        return null;
      }
      await tx.update(inboundCallAdmissions).set({
        fallbackState: "forwarded",
        fallbackDestination: destination,
        fallbackMaxSeconds: maxSeconds,
        fallbackDecidedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(inboundCallAdmissions.id, admission.id));
      return { destination, maxSeconds };
    });
  }

  private async gateTx(
    tx: Transaction,
    orgId: string,
    destination: string,
    dialled: string | null,
    maxSeconds: number,
  ): Promise<InboundFallbackCode | null> {
    if (destination === "") return "fallback_not_configured";
    if (destination === dialled) return "fallback_loop";
    // Any organization's live number, deliberately: two tenants' numbers forwarding to each other
    // loop just as surely as one tenant's. Only the yes/no is used, never anything about the row.
    const [registered] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
      eq(phoneNumbers.number, destination),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (registered) return "fallback_loop";
    try {
      await reserveTransferTx(tx, {
        orgId,
        destinationKind: "phone",
        target: destination,
        verb: "dial",
        maxCallDurationSeconds: maxSeconds,
      });
    } catch (error) {
      const code = error instanceof ApiError ? POLICY_CODES[error.code] : undefined;
      if (code) return code;
      throw error;
    }
    return null;
  }
}
