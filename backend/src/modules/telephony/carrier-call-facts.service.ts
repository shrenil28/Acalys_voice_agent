import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  callCarrierCostParts,
  callCarrierFacts,
  phoneNumbers,
  type CarrierCostUnavailableReason,
} from "../../common/db/schema.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import type { CarrierCallFactsPort, CarrierCallLookup } from "./providers/carrier-call-facts.port.js";
import type { CarrierEventFacts } from "./providers/carrier-webhook-adapter.js";
import { carrierCallFactsFactory } from "./providers/telephony-provider-adapters.js";
import type { TelephonyProviderCredentials } from "./providers/telephony-provider-specs.js";

/** Statuses after which a call's carrier facts no longer change. */
const TERMINAL_STATUSES = new Set(["completed", "busy", "no-answer", "canceled", "failed"]);
/** Ended calls older than this are not seeded: they predate the ledger or were already swept. */
const SEED_WINDOW_HOURS = 72;
/** A just-ended call's record is often not final yet; the first look waits this long. */
const FIRST_LOOK_DELAY_SECONDS = 60;
/** Carriers publish a price within minutes, rarely hours; past this it is not coming. */
const PRICE_DEADLINE_HOURS = 24;
/**
 * Carriers that REPORT a call's cost per leg (Telnyx `call.cost`, Vonage's `completed` event) rather than publish it on a
 * record Acalys fetches. Their price is the sum of reported parts, settled after the legs have
 * had this long to report.
 */
const REPORTED_COST_PROVIDERS: ReadonlySet<string> = new Set(["telnyx", "vonage"]);
const REPORTED_COST_SETTLE_SECONDS = 300;
/** How long a claimed row is reserved for one worker's lookup. */
const CLAIM_LEASE_SECONDS = 120;
/** Wait before the next look, by attempts made so far. */
const BACKOFF_SECONDS = [120, 300, 900, 1_800, 3_600];
const LATE_BACKOFF_SECONDS = 3 * 3_600;

type FactsFactoryFor = (provider: string) => ((credentials: TelephonyProviderCredentials) => CarrierCallFactsPort) | undefined;

type Claimed = {
  callId: string;
  orgId: string;
  provider: string;
  providerCallId: string | null;
  fetchAttempts: number;
  endedAt: Date;
  phoneNumberId: string | null;
};

export type CarrierFactsSweepResult = { seeded: number; looked: number; priced: number; unavailable: number };

/**
 * What the carrier says about each phone Call: status, duration, SIP response, answered-by, and
 * the carrier's price.
 *
 * Callbacks fill in what they carry as they arrive; once a Call has ended, the telephony worker
 * reads the carrier's own record, which is authoritative and is the only source of price. A
 * carrier publishes price some time after the call, so the look is scheduled with backoff up to
 * a deadline, and a priced cost is final (the database refuses to change it).
 *
 * Nothing here overwrites what Acalys measured itself (`calls.duration_ms`, `calls.cost_micros`):
 * the two are kept apart so they can be reconciled, not blended.
 */
@Injectable()
export class CarrierCallFactsService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
  ) {}

  /** Test seam: the adapter a provider's facts are read through. */
  factsFactory: FactsFactoryFor = carrierCallFactsFactory;

  /**
   * Record what an authenticated inbound status callback carried, for the Call it belongs to.
   * Never overrides a fetched (authoritative) record, and only a terminal status is final.
   */
  async recordCallback(provider: string, providerCallId: string, facts: CarrierEventFacts): Promise<void> {
    if (facts.kind !== "voice_status") return;
    const terminal = TERMINAL_STATUSES.has(facts.status);
    await this.database.db.execute(sql`
      INSERT INTO call_carrier_facts (call_id, org_id, provider, direction, provider_call_id, final_status,
        duration_seconds, sip_response_code, answered_by, facts_source)
      SELECT a.call_id, a.org_id, a.provider, 'inbound', a.provider_call_id,
             ${terminal ? facts.status : null}, ${terminal ? facts.durationSeconds : null},
             ${facts.sipResponseCode}, ${facts.answeredBy}, 'callback'
        FROM inbound_call_admissions a
        JOIN calls c ON c.id = a.call_id AND c.org_id = a.org_id
       WHERE a.provider = ${provider} AND a.provider_call_id = ${providerCallId} AND a.call_id IS NOT NULL
      ON CONFLICT (call_id) DO UPDATE SET
        final_status = COALESCE(EXCLUDED.final_status, call_carrier_facts.final_status),
        duration_seconds = COALESCE(EXCLUDED.duration_seconds, call_carrier_facts.duration_seconds),
        sip_response_code = COALESCE(EXCLUDED.sip_response_code, call_carrier_facts.sip_response_code),
        answered_by = COALESCE(EXCLUDED.answered_by, call_carrier_facts.answered_by),
        facts_source = 'callback',
        updated_at = clock_timestamp()
      WHERE call_carrier_facts.facts_source IS DISTINCT FROM 'fetch'`);
    // A call forwarded to its number's fallback has no Call to hang facts on; its real duration
    // releases the time limit it reserved against the organization's daily minutes. Once.
    if (terminal && facts.durationSeconds !== null) {
      await this.database.db.execute(sql`
        UPDATE inbound_call_admissions
           SET fallback_settled_seconds = LEAST(GREATEST(${Math.round(facts.durationSeconds)}, 0), 86400),
               updated_at = clock_timestamp()
         WHERE provider = ${provider} AND provider_call_id = ${providerCallId}
           AND fallback_state = 'forwarded' AND fallback_settled_seconds IS NULL`);
    }
  }

  /**
   * One leg's reported cost, kept once per leg for the Call the carrier call was admitted as.
   * False when no Call answers to it (a leg Acalys never admitted).
   */
  async recordCostPart(input: {
    provider: string;
    providerCallId: string;
    providerLegId: string;
    micros: number;
    currency: string;
    billedSeconds: number | null;
  }): Promise<boolean> {
    const rows = await this.database.db.execute(sql`
      INSERT INTO call_carrier_cost_parts (call_id, org_id, provider, provider_leg_id, cost_micros, currency, billed_seconds)
      SELECT a.call_id, a.org_id, a.provider, ${input.providerLegId}, ${input.micros}, ${input.currency}, ${input.billedSeconds}
        FROM inbound_call_admissions a
       WHERE a.provider = ${input.provider} AND a.provider_call_id = ${input.providerCallId} AND a.call_id IS NOT NULL
      ON CONFLICT (call_id, provider_leg_id) DO NOTHING
      RETURNING call_id`);
    if ((rows as unknown as unknown[]).length > 0) return true;
    // Already kept (a redelivery), or no Call: only the first is new evidence.
    const [known] = await this.database.db.execute(sql`
      SELECT 1 FROM inbound_call_admissions
       WHERE provider = ${input.provider} AND provider_call_id = ${input.providerCallId} AND call_id IS NOT NULL
       LIMIT 1`) as unknown as unknown[];
    return known !== undefined;
  }

  /** One pass: seed rows for newly ended phone Calls, then look up those that are due. */
  async sweep(limit = 50): Promise<CarrierFactsSweepResult> {
    const seeded = await this.seed(limit);
    const claimed = await this.claimDue(limit);
    let priced = 0;
    let unavailable = 0;
    for (const row of claimed) {
      const settled = await this.lookAndSettle(row);
      if (settled === "priced") priced += 1;
      if (settled === "unavailable") unavailable += 1;
    }
    return { seeded, looked: claimed.length, priced, unavailable };
  }

  /**
   * A row for each recently ended phone Call that has none, with the carrier identity each
   * direction records: the admitted CallSid inbound, the dialled leg's carrier id outbound. An
   * outbound leg the carrier never identified cannot be looked up, and says so.
   */
  private async seed(limit: number): Promise<number> {
    const rows = await this.database.db.execute(sql`
      INSERT INTO call_carrier_facts (call_id, org_id, provider, direction, provider_call_id, sip_response_code,
        cost_state, cost_unavailable_reason, next_fetch_at)
      SELECT c.id, c.org_id, c.telephony_provider,
             CASE WHEN c.type = 'inboundPhoneCall' THEN 'inbound' ELSE 'outbound' END,
             COALESCE(a.provider_call_id, d.carrier_call_id),
             d.sip_status_code,
             CASE WHEN COALESCE(a.provider_call_id, d.carrier_call_id) IS NULL THEN 'unavailable' ELSE 'pending' END,
             CASE WHEN COALESCE(a.provider_call_id, d.carrier_call_id) IS NULL THEN 'no_carrier_call_id' END,
             CASE WHEN COALESCE(a.provider_call_id, d.carrier_call_id) IS NULL THEN NULL
                  ELSE c.ended_at + make_interval(secs => ${FIRST_LOOK_DELAY_SECONDS}) END
        FROM calls c
        LEFT JOIN inbound_call_admissions a
          ON c.type = 'inboundPhoneCall' AND a.call_id = c.id AND a.org_id = c.org_id
        LEFT JOIN call_outbound_dial_attempts d
          ON c.type = 'outboundPhoneCall' AND d.call_id = c.id AND d.org_id = c.org_id
       WHERE c.status = 'ended'
         AND c.telephony_provider IS NOT NULL
         AND c.type IN ('inboundPhoneCall', 'outboundPhoneCall')
         AND c.ended_at > clock_timestamp() - make_interval(hours => ${SEED_WINDOW_HOURS})
         AND NOT EXISTS (SELECT 1 FROM call_carrier_facts f WHERE f.call_id = c.id)
       ORDER BY c.ended_at
       LIMIT ${limit}
      ON CONFLICT (call_id) DO NOTHING
      RETURNING call_id`);
    return (rows as unknown as unknown[]).length;
  }

  /**
   * Due rows, reserved for this worker by pushing their next look past a lease. Committed before
   * any carrier request, so replicas never look up the same Call at once and a worker that dies
   * mid-lookup releases it when the lease passes.
   */
  private async claimDue(limit: number): Promise<Claimed[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE call_carrier_facts f
         SET next_fetch_at = clock_timestamp() + make_interval(secs => ${CLAIM_LEASE_SECONDS}),
             fetch_attempts = f.fetch_attempts + 1,
             updated_at = clock_timestamp()
        FROM calls c
       WHERE c.id = f.call_id
         AND f.call_id IN (
           SELECT f2.call_id FROM call_carrier_facts f2
             JOIN calls c2 ON c2.id = f2.call_id
            WHERE f2.cost_state = 'pending'
              AND c2.status = 'ended'
              -- A row a callback created before the Call ended has no schedule yet: its first
              -- look waits the same settling delay as a seeded one.
              AND COALESCE(f2.next_fetch_at, c2.ended_at + make_interval(secs => ${FIRST_LOOK_DELAY_SECONDS}))
                  <= clock_timestamp()
            ORDER BY f2.next_fetch_at NULLS FIRST
            LIMIT ${limit}
            FOR UPDATE OF f2 SKIP LOCKED)
      RETURNING f.call_id AS "callId", f.org_id AS "orgId", f.provider, f.provider_call_id AS "providerCallId",
                f.fetch_attempts AS "fetchAttempts", c.ended_at AS "endedAt", c.phone_number_id AS "phoneNumberId"`);
    return (rows as unknown as Array<Claimed & { endedAt: Date | string }>).map((row) => ({
      ...row,
      endedAt: row.endedAt instanceof Date ? row.endedAt : new Date(row.endedAt),
    }));
  }

  private async lookAndSettle(row: Claimed): Promise<"priced" | "unavailable" | "pending"> {
    const pastDeadline = Date.now() - row.endedAt.getTime() >= PRICE_DEADLINE_HOURS * 3_600_000;
    if (REPORTED_COST_PROVIDERS.has(row.provider)) return this.settleReported(row, pastDeadline);
    const factory = this.factsFactory(row.provider);
    if (!factory) return this.giveUp(row, "provider_unsupported");
    if (!row.providerCallId) return this.giveUp(row, "no_carrier_call_id");

    const port = await this.portFor(row, factory);
    if (!port) return pastDeadline ? this.giveUp(row, "credentials_unavailable") : this.later(row);

    let lookup: CarrierCallLookup;
    try {
      lookup = await port.lookup(row.providerCallId);
    } catch {
      lookup = { kind: "unavailable", permanent: false };
    }
    if (lookup.kind === "not_found") return this.giveUp(row, "not_found");
    if (lookup.kind === "unavailable") {
      return pastDeadline || lookup.permanent ? this.giveUp(row, "carrier_unreachable") : this.later(row);
    }

    const record = lookup.record;
    const terminal = TERMINAL_STATUSES.has(record.status);
    const common = {
      finalStatus: terminal ? record.status : null,
      durationSeconds: terminal ? record.durationSeconds : null,
      answeredBy: record.answeredBy,
      factsSource: "fetch" as const,
      updatedAt: sql`clock_timestamp()`,
    };
    const where = and(eq(callCarrierFacts.callId, row.callId), eq(callCarrierFacts.costState, "pending"));
    if (terminal && record.price) {
      await this.database.db.update(callCarrierFacts).set({
        ...common,
        costState: "priced",
        costMicros: record.price.micros,
        costCurrency: record.price.currency,
        pricedAt: sql`clock_timestamp()`,
        nextFetchAt: null,
      }).where(where);
      return "priced";
    }
    if (pastDeadline) {
      await this.database.db.update(callCarrierFacts).set({
        ...common,
        costState: "unavailable",
        costUnavailableReason: "price_never_published",
        nextFetchAt: null,
      }).where(where);
      return "unavailable";
    }
    await this.database.db.update(callCarrierFacts).set({ ...common, nextFetchAt: this.nextLook(row) }).where(where);
    return "pending";
  }

  /**
   * A reported-cost carrier's price: the sum of the parts its legs reported, settled once the
   * legs have had time to report. A call no leg ever reported is never priced by guesswork.
   */
  private async settleReported(row: Claimed, pastDeadline: boolean): Promise<"priced" | "unavailable" | "pending"> {
    if (!row.providerCallId) return this.giveUp(row, "no_carrier_call_id");
    const where = and(eq(callCarrierFacts.callId, row.callId), eq(callCarrierFacts.costState, "pending"));
    const settleAt = row.endedAt.getTime() + REPORTED_COST_SETTLE_SECONDS * 1_000;
    if (Date.now() < settleAt) {
      await this.database.db.update(callCarrierFacts).set({ nextFetchAt: new Date(settleAt), updatedAt: sql`clock_timestamp()` })
        .where(where);
      return "pending";
    }
    const parts = await this.database.db.select({
      micros: callCarrierCostParts.costMicros,
      currency: callCarrierCostParts.currency,
    }).from(callCarrierCostParts).where(eq(callCarrierCostParts.callId, row.callId));
    if (parts.length === 0) {
      if (!pastDeadline) {
        await this.database.db.update(callCarrierFacts).set({ nextFetchAt: this.nextLook(row), updatedAt: sql`clock_timestamp()` })
          .where(where);
        return "pending";
      }
      await this.database.db.update(callCarrierFacts).set({
        costState: "unavailable", costUnavailableReason: "price_never_published", nextFetchAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(where);
      return "unavailable";
    }
    const currencies = new Set(parts.map((part) => part.currency));
    if (currencies.size !== 1) return this.giveUp(row, "cost_parts_inconsistent");
    await this.database.db.update(callCarrierFacts).set({
      costState: "priced",
      costMicros: parts.reduce((sum, part) => sum + part.micros, 0),
      costCurrency: [...currencies][0]!,
      pricedAt: sql`clock_timestamp()`,
      nextFetchAt: null,
      updatedAt: sql`clock_timestamp()`,
    }).where(where);
    return "priced";
  }

  private async portFor(
    row: Claimed,
    factory: (credentials: TelephonyProviderCredentials) => CarrierCallFactsPort,
  ): Promise<CarrierCallFactsPort | null> {
    if (!row.phoneNumberId) return null;
    const [registration] = await this.database.db.select({
      id: phoneNumbers.id,
      orgId: phoneNumbers.orgId,
      provider: phoneNumbers.provider,
      telephonyProviderAccountId: phoneNumbers.telephonyProviderAccountId,
      providerSecretCiphertext: phoneNumbers.providerSecretCiphertext,
      providerSecretIv: phoneNumbers.providerSecretIv,
      providerSecretTag: phoneNumbers.providerSecretTag,
      providerSecretKeyVersion: phoneNumbers.providerSecretKeyVersion,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.id, row.phoneNumberId),
      eq(phoneNumbers.orgId, row.orgId),
    )).limit(1);
    if (!registration || registration.provider !== row.provider) return null;
    const resolved = await this.credentials.resolve(registration);
    return resolved ? factory(resolved.credentials) : null;
  }

  private nextLook(row: Claimed): Date {
    const wait = BACKOFF_SECONDS[row.fetchAttempts - 1] ?? LATE_BACKOFF_SECONDS;
    return new Date(Date.now() + wait * 1_000);
  }

  private async later(row: Claimed): Promise<"pending"> {
    await this.database.db.update(callCarrierFacts).set({ nextFetchAt: this.nextLook(row), updatedAt: sql`clock_timestamp()` })
      .where(and(eq(callCarrierFacts.callId, row.callId), eq(callCarrierFacts.costState, "pending")));
    return "pending";
  }

  private async giveUp(row: Claimed, reason: CarrierCostUnavailableReason): Promise<"unavailable"> {
    await this.database.db.update(callCarrierFacts).set({
      costState: "unavailable",
      costUnavailableReason: reason,
      nextFetchAt: null,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(callCarrierFacts.callId, row.callId), eq(callCarrierFacts.costState, "pending")));
    return "unavailable";
  }
}
