import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import type { CarrierUsageTotal } from "./providers/carrier-usage.port.js";
import { carrierUsageBinding, type CarrierUsageBinding } from "./providers/telephony-provider-adapters.js";

/**
 * How one ended phone Call's carrier record compares with what Acalys measured.
 *
 *   matched                 both durations present and within tolerance
 *   duration_drift          both present and apart by more than the tolerance
 *   not_connected           the carrier says the call never connected (busy, no answer, ...)
 *   carrier_pending         the carrier has not reported a final record yet
 *   carrier_unavailable     the carrier's record will not be available (see facts' reason)
 *   no_carrier_facts        no facts row at all: the sweep has not reached it, or it predates T4
 *   acalys_duration_missing the carrier billed a connected call Acalys has no duration for
 */
export type CallReconciliationClass =
  | "matched" | "duration_drift" | "not_connected" | "carrier_pending" | "carrier_unavailable"
  | "no_carrier_facts" | "acalys_duration_missing";

/** Carriers bill whole seconds and start the clock at their own answer, not ours. */
export const DURATION_TOLERANCE_SECONDS = 5;
export const DURATION_TOLERANCE_RATIO = 0.05;

export function classifyCall(row: {
  hasFacts: boolean;
  acalysDurationMs: number | null;
  carrierDurationSeconds: number | null;
  carrierFinalStatus: string | null;
  costState: string | null;
}): CallReconciliationClass {
  if (!row.hasFacts) return "no_carrier_facts";
  if (row.carrierFinalStatus !== null && row.carrierFinalStatus !== "completed") return "not_connected";
  if (row.carrierDurationSeconds === null) {
    return row.costState === "unavailable" ? "carrier_unavailable" : "carrier_pending";
  }
  if (row.acalysDurationMs === null) return "acalys_duration_missing";
  const drift = Math.abs(row.carrierDurationSeconds - row.acalysDurationMs / 1_000);
  const tolerance = Math.max(DURATION_TOLERANCE_SECONDS, row.carrierDurationSeconds * DURATION_TOLERANCE_RATIO);
  return drift <= tolerance ? "matched" : "duration_drift";
}

export type OrganizationCarrierTotals = {
  orgId: string;
  currency: string | null;
  pricedCalls: number;
  unpricedCalls: number;
  carrierCostMicros: number;
  carrierSeconds: number;
  acalysSeconds: number;
};

export type InvoiceComparison = {
  orgId: string;
  provider: string;
  providerAccountId: string;
  currency: string | null;
  /** The sum of this account's priced per-call facts in the window. */
  factsCostMicros: number;
  pricedCalls: number;
  status: "compared" | "carrier_unavailable" | "credentials_unavailable" | "provider_unsupported";
  /**
   * The carrier's own totals, per voice category. The account may carry traffic Acalys did not
   * place, and a category may overlap another; these are evidence for a person to read, not a
   * pass/fail check.
   */
  carrier: readonly CarrierUsageTotal[];
};

export type CarrierReconciliationReport = {
  window: { from: string; to: string };
  calls: {
    total: number;
    truncated: boolean;
    byClass: Record<CallReconciliationClass, number>;
    /** Up to `SAMPLE_SIZE` Call ids per class that needs a look. Never a number or name. */
    samples: Partial<Record<CallReconciliationClass, string[]>>;
  };
  totals: OrganizationCarrierTotals[];
  invoice: InvoiceComparison[] | null;
};

const SAMPLE_SIZE = 20;
const MAX_CALLS = 200_000;
const NEEDS_A_LOOK: ReadonlySet<CallReconciliationClass> = new Set([
  "duration_drift", "acalys_duration_missing", "carrier_unavailable", "no_carrier_facts",
]);

type CallRow = {
  callId: string;
  orgId: string;
  provider: string;
  providerAccountId: string | null;
  acalysDurationMs: string | number | null;
  carrierDurationSeconds: number | null;
  carrierFinalStatus: string | null;
  costState: string | null;
  costMicros: string | number | null;
  costCurrency: string | null;
  hasFacts: boolean;
};

/**
 * Usage and invoice reconciliation for carrier-billed telephony (T4).
 *
 * Read-only. It compares, per ended phone Call, the carrier's own record with what Acalys
 * measured; totals the carrier's cost per organization and currency; and, per carrier account,
 * sets those totals beside the carrier's own usage records for the same days. It changes nothing:
 * discrepancies are for an operator to investigate, and both sides are kept as they were.
 */
@Injectable()
export class CarrierReconciliationService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
  ) {}

  /** Test seam: how a provider's usage records are read. */
  usageBinding: (provider: string) => CarrierUsageBinding | undefined = carrierUsageBinding;

  /**
   * @param from inclusive, and `to` exclusive, both midnight UTC when `invoice` is requested:
   *   carriers report usage by calendar day.
   */
  async reconcile(input: { from: Date; to: Date; orgId?: string; invoice?: boolean }): Promise<CarrierReconciliationReport> {
    if (!(input.to > input.from)) throw new Error("The window must end after it starts.");
    if (input.invoice && (!isMidnightUtc(input.from) || !isMidnightUtc(input.to))) {
      throw new Error("Invoice reconciliation needs whole UTC days: from and to at 00:00Z.");
    }
    const rows = await this.database.db.execute(sql`
      SELECT c.id AS "callId", c.org_id AS "orgId", c.telephony_provider AS provider,
             c.telephony_provider_account_id AS "providerAccountId", c.duration_ms AS "acalysDurationMs",
             f.duration_seconds AS "carrierDurationSeconds", f.final_status AS "carrierFinalStatus",
             f.cost_state AS "costState", f.cost_micros AS "costMicros", f.cost_currency AS "costCurrency",
             (f.call_id IS NOT NULL) AS "hasFacts"
        FROM calls c
        LEFT JOIN call_carrier_facts f ON f.call_id = c.id
       WHERE c.status = 'ended'
         AND c.type IN ('inboundPhoneCall', 'outboundPhoneCall')
         AND c.telephony_provider IS NOT NULL
         AND c.ended_at >= ${input.from.toISOString()} AND c.ended_at < ${input.to.toISOString()}
         ${input.orgId ? sql`AND c.org_id = ${input.orgId}` : sql``}
       ORDER BY c.ended_at, c.id
       LIMIT ${MAX_CALLS + 1}`) as unknown as CallRow[];
    const truncated = rows.length > MAX_CALLS;
    const calls = truncated ? rows.slice(0, MAX_CALLS) : rows;

    const byClass = Object.fromEntries([
      "matched", "duration_drift", "not_connected", "carrier_pending", "carrier_unavailable",
      "no_carrier_facts", "acalys_duration_missing",
    ].map((name) => [name, 0])) as Record<CallReconciliationClass, number>;
    const samples: Partial<Record<CallReconciliationClass, string[]>> = {};
    const totals = new Map<string, OrganizationCarrierTotals>();
    const accounts = new Map<string, InvoiceComparison>();

    for (const row of calls) {
      const acalysDurationMs = row.acalysDurationMs === null ? null : Number(row.acalysDurationMs);
      const verdict = classifyCall({
        hasFacts: row.hasFacts,
        acalysDurationMs,
        carrierDurationSeconds: row.carrierDurationSeconds,
        carrierFinalStatus: row.carrierFinalStatus,
        costState: row.costState,
      });
      byClass[verdict] += 1;
      if (NEEDS_A_LOOK.has(verdict)) {
        const list = (samples[verdict] ??= []);
        if (list.length < SAMPLE_SIZE) list.push(row.callId);
      }

      const priced = row.costState === "priced" && row.costMicros !== null;
      const currency = priced ? row.costCurrency : null;
      const key = `${row.orgId}\u0000${currency ?? ""}`;
      const total = totals.get(key) ?? {
        orgId: row.orgId, currency, pricedCalls: 0, unpricedCalls: 0, carrierCostMicros: 0, carrierSeconds: 0, acalysSeconds: 0,
      };
      if (priced) {
        total.pricedCalls += 1;
        total.carrierCostMicros += Number(row.costMicros);
      } else {
        total.unpricedCalls += 1;
      }
      total.carrierSeconds += row.carrierDurationSeconds ?? 0;
      total.acalysSeconds += acalysDurationMs === null ? 0 : Math.round(acalysDurationMs / 1_000);
      totals.set(key, total);

      if (input.invoice && priced && row.providerAccountId) {
        const accountKey = `${row.orgId}\u0000${row.provider}\u0000${row.providerAccountId}\u0000${currency}`;
        const account = accounts.get(accountKey) ?? {
          orgId: row.orgId, provider: row.provider, providerAccountId: row.providerAccountId, currency,
          factsCostMicros: 0, pricedCalls: 0, status: "compared" as const, carrier: [],
        };
        account.factsCostMicros += Number(row.costMicros);
        account.pricedCalls += 1;
        accounts.set(accountKey, account);
      }
    }

    return {
      window: { from: input.from.toISOString(), to: input.to.toISOString() },
      calls: { total: calls.length, truncated, byClass, samples },
      totals: [...totals.values()],
      invoice: input.invoice ? await this.compareInvoices([...accounts.values()], input.from, input.to) : null,
    };
  }

  private async compareInvoices(accounts: InvoiceComparison[], from: Date, to: Date): Promise<InvoiceComparison[]> {
    const firstDay = from.toISOString().slice(0, 10);
    const lastDay = new Date(to.getTime() - 86_400_000).toISOString().slice(0, 10);
    const compared: InvoiceComparison[] = [];
    for (const account of accounts) {
      const binding = this.usageBinding(account.provider);
      if (!binding) {
        compared.push({ ...account, status: "provider_unsupported" });
        continue;
      }
      const resolved = await this.credentials.resolveAccount(account.orgId, account.provider, account.providerAccountId);
      if (!resolved) {
        compared.push({ ...account, status: "credentials_unavailable" });
        continue;
      }
      const lookup = await binding.adapter(resolved.credentials).totals({ firstDay, lastDay, categories: binding.voiceCategories });
      compared.push(lookup.kind === "found"
        ? { ...account, carrier: lookup.totals }
        : { ...account, status: "carrier_unavailable" });
    }
    return compared;
  }
}

function isMidnightUtc(value: Date): boolean {
  return value.getUTCHours() === 0 && value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0;
}
