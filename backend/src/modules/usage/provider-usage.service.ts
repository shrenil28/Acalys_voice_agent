import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { newId } from "../../common/security/ids.js";

/**
 * Recording what an organization used and whose account bore it.
 *
 * Rounds 1-3 and 6 decided which account a unit of work authenticates against. This records
 * the consequence, so the deployment can answer two questions it previously could not:
 *
 *   - how much has this organization used, which is what a quota needs;
 *   - what is Acalys paying for on behalf of customers who brought no key.
 *
 * ## Why usage is recorded even when nothing was billed
 *
 * A deployment can be configured with a provider that runs locally and charges nobody. The
 * organization still consumed work, and a quota must be able to stop it. Recording usage only
 * where money changed hands would make such a deployment unlimited -- the opposite of what a
 * quota exists for -- so `accountKind: "none"` records the consumption and positively states
 * that no account bore it.
 */

export type ProviderUsageAccount =
  | { readonly kind: "organization"; readonly credentialId: string }
  | { readonly kind: "platform" }
  | { readonly kind: "none" };

export type ProviderUsageRecord = {
  readonly orgId: string;
  readonly providerKey: string;
  readonly unit: "tokens" | "requests" | "seconds";
  readonly quantity: number;
  readonly account: ProviderUsageAccount;
  readonly resourceKind: "call" | "file_ingestion" | "kb_query" | "structured_output_run" | "voicemail_detection";
  /** The unit of work. With `providerKey` and `unit`, this is what makes a retry idempotent. */
  readonly resourceId: string;
};

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

@Injectable()
export class ProviderUsageService {
  constructor(private readonly database: Database) {}

  /**
   * Record one measurement, at most once per (unit of work, provider, unit measured).
   *
   * ## Why the duplicate is swallowed rather than raised
   *
   * Every producer of these rows retries: an ingestion job that embedded successfully and then
   * failed before committing runs again and re-reports. The second report is not an error --
   * it is the same work, already counted -- and turning it into one would fail a job that had
   * genuinely succeeded, which would then retry and fail again.
   *
   * The uniqueness is enforced by the DATABASE, not by reading first and then inserting: two
   * workers racing the same job would both pass a check-then-insert and bill twice.
   */
  async record(usage: ProviderUsageRecord, tx?: Transaction): Promise<void> {
    if (!Number.isFinite(usage.quantity) || usage.quantity < 0) {
      // A non-finite or negative quantity is a bug in the caller, and letting it through would
      // corrupt a total that a quota and an invoice both read.
      throw new Error(`Refusing to record a ${usage.quantity} ${usage.unit} usage quantity.`);
    }
    const credentialId = usage.account.kind === "organization" ? usage.account.credentialId : null;
    // Written inside the caller's transaction when one is given, so a usage row commits with
    // the work it records or not at all -- a row that outlived a rolled-back Call would bill
    // for something that never happened.
    const write = tx ?? this.database.db;

    /**
     * The event, and only if it was actually written, the counters over it.
     *
     * `RETURNING id` is what makes this correct rather than merely fast. The insert is
     * deduplicated by unique index, so a retried job inserts nothing -- and must therefore
     * increment nothing. Incrementing unconditionally would make the counter drift upward on
     * every retry, and a quota reading it would refuse a customer who never used that much.
     */
    const inserted = await write.execute(sql`
      INSERT INTO provider_usage_events (
        id, org_id, provider_key, unit, quantity, account_kind, credential_id,
        resource_kind, resource_id
      ) VALUES (
        ${newId("providerUsageEvent")}, ${usage.orgId}, ${usage.providerKey}, ${usage.unit},
        ${usage.quantity}, ${usage.account.kind}, ${credentialId},
        ${usage.resourceKind}, ${usage.resourceId}
      )
      ON CONFLICT (org_id, provider_key, resource_kind, resource_id, unit) DO NOTHING
      RETURNING id
    `);
    if ((inserted as unknown as unknown[]).length === 0) return;

    // Both windows, because a quota may be set on either and the answer must be a primary-key
    // read for both. Written in the SAME transaction as the event, so the two cannot disagree.
    for (const windowKind of ["day", "month"] as const) {
      await write.execute(sql`
        INSERT INTO provider_usage_counters (org_id, provider_key, unit, window_kind, window_start, quantity)
        VALUES (
          ${usage.orgId}, ${usage.providerKey}, ${usage.unit}, ${windowKind},
          date_trunc(${windowKind}, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
          ${usage.quantity}
        )
        ON CONFLICT (org_id, provider_key, unit, window_kind, window_start)
        DO UPDATE SET quantity = provider_usage_counters.quantity + EXCLUDED.quantity,
                      updated_at = clock_timestamp()
      `);
    }
  }

  /**
   * What an organization has consumed in the CURRENT window, read by primary key.
   *
   * The bounded answer a quota gate needs. `consumedSince` still exists and still sums the
   * events -- it is the honest answer for an arbitrary range, and it is what a reconciliation
   * against this counter would use.
   */
  async consumedInWindow(
    orgId: string,
    providerKey: string,
    unit: ProviderUsageRecord["unit"],
    windowKind: "day" | "month",
  ): Promise<number> {
    const rows = await this.database.db.execute<{ quantity: string }>(sql`
      SELECT quantity::text AS quantity FROM provider_usage_counters
       WHERE org_id = ${orgId} AND provider_key = ${providerKey} AND unit = ${unit}
         AND window_kind = ${windowKind}
         AND window_start = date_trunc(${windowKind}, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    `);
    const total = (rows as unknown as Array<{ quantity: string }>)[0]?.quantity;
    return total === undefined ? 0 : Number(total);
  }

  /**
   * What an organization has consumed of one provider since `since`.
   *
   * Summed rather than kept in a counter column. A counter is faster and is what a quota will
   * eventually want, but it is also a second copy of the truth that can drift from the rows it
   * summarises -- and drift in an accounting total is the failure that is hardest to notice
   * and worst to explain. The index this reads is built for the window query.
   */
  async consumedSince(
    orgId: string,
    providerKey: string,
    unit: ProviderUsageRecord["unit"],
    since: Date,
  ): Promise<number> {
    const rows = await this.database.db.execute<{ total: string | null }>(sql`
      SELECT COALESCE(SUM(quantity), 0)::text AS total
        FROM provider_usage_events
       WHERE org_id = ${orgId}
         AND provider_key = ${providerKey}
         AND unit = ${unit}
         AND occurred_at >= ${since.toISOString()}
    `);
    const total = (rows as unknown as Array<{ total: string | null }>)[0]?.total;
    return total === null || total === undefined ? 0 : Number(total);
  }
}

/**
 * The account an embedding request billed, in the shape a usage record takes.
 *
 * Reads what the credential already carries rather than resolving again. A second resolution
 * could return a different account -- a rotation landing between the request and the record --
 * and would attribute work to a credential that did not pay for it.
 */
export function usageAccountOf(
  credential: { accountKind: "organization" | "platform" | "none"; credentialId: string | null },
): ProviderUsageAccount {
  if (credential.accountKind === "organization") {
    if (credential.credentialId === null) {
      // The credential contract makes this unreachable. If it ever happens, an unattributable
      // organization cost is worse than a loud failure here.
      throw new Error("An organization embedding credential carried no credential id.");
    }
    return { kind: "organization", credentialId: credential.credentialId };
  }
  return credential.accountKind === "platform" ? { kind: "platform" } : { kind: "none" };
}
