import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { ApiError } from "../../common/errors/api-error.js";
import { ProviderUsageService } from "./provider-usage.service.js";

/**
 * Refusing work an organization has no allowance left for.
 *
 * 4A recorded what was used; nothing stopped it. Where the account bearing the cost is the
 * deployment's own -- every organization that has brought no key -- unbounded use lands on
 * Acalys with no ceiling and no signal until an invoice arrives.
 *
 * ## No row means no limit
 *
 * The same compatibility reasoning as the platform credential fallback: every organization
 * that predates this table has no quota row, and a default limit applied to all of them would
 * be an outage dressed as a feature. A limit is something an operator sets deliberately.
 *
 * Zero, by contrast, IS a limit. It stops an organization entirely, which is what suspending
 * one looks like, and it is why "no row" and "a row with zero" cannot be the same state.
 */

export type QuotaWindow = "day" | "month";
export type QuotaUnit = "tokens" | "requests" | "seconds";

type QuotaRow = { unit: QuotaUnit; window_kind: QuotaWindow; limit_quantity: string };

/**
 * The start of the calendar window `kind` that `at` falls in, in UTC.
 *
 * Calendar rather than rolling, so a customer can be told when their limit resets. Exported
 * because the boundary is the part worth testing directly: an off-by-one here silently widens
 * or narrows every limit on the deployment.
 */
export function windowStart(kind: QuotaWindow, at: Date): Date {
  return kind === "day"
    ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
    : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

@Injectable()
export class ProviderQuotaService {
  constructor(
    private readonly database: Database,
    private readonly usage: ProviderUsageService,
  ) {}

  /**
   * Refuse if the organization has already spent its allowance for this provider.
   *
   * ## Checked before the work, not after
   *
   * The alternative -- record, then refuse the next one -- lets a single unit of work overshoot
   * by however much it consumes, which for a long Call or a large document is exactly the case
   * a limit exists to prevent.
   *
   * ## What this does NOT promise
   *
   * Exactness under concurrency. Two requests that both check while both are under the limit
   * will both proceed, so a limit can be exceeded by the work already in flight when the last
   * of the allowance was consumed. Closing that would mean holding a lock across the work
   * itself -- seconds for an embedding batch, minutes for a Call -- which would serialise an
   * organization's traffic to make an accounting total exact. The overshoot is bounded by
   * concurrency and is the right trade; it is stated here rather than left for someone to
   * discover in a reconciliation.
   */
  async assertWithinQuota(orgId: string, providerKey: string, at: Date = new Date()): Promise<void> {
    const rows = await this.database.db.execute<QuotaRow>(sql`
      SELECT unit, window_kind, limit_quantity::text AS limit_quantity
        FROM organization_provider_quotas
       WHERE org_id = ${orgId} AND provider_key = ${providerKey}
    `);
    const quotas = rows as unknown as QuotaRow[];
    if (quotas.length === 0) return;

    for (const quota of quotas) {
      const limit = Number(quota.limit_quantity);
      /**
       * Read from the maintained counter, not by summing the events.
       *
       * Measured before changing: summing one organization's month over 500,000 events took
       * 53 ms as a sequential scan of 136,057 rows, and a covering index did not help because
       * summing those rows IS the work. The cost grew with what the customer had used, so the
       * busiest organizations -- the ones a quota exists for -- got the slowest answers, on a
       * path where a caller is listening to silence.
       */
      const consumed = await this.usage.consumedInWindow(
        orgId, providerKey, quota.unit, quota.window_kind,
      );
      if (consumed >= limit) {
        throw new ApiError(
          429,
          "ORGANIZATION_QUOTA_EXHAUSTED",
          // Deliberately distinct from `provider_quota_exhausted`, which means the customer's
          // account with the PROVIDER ran out and is fixed by topping that account up. This is
          // a limit Acalys imposes; sending someone to the wrong remedy wastes their time.
          "This organization has used its configured allowance for this provider.",
          {
            providerKey,
            unit: quota.unit,
            window: quota.window_kind,
            limit,
            // Included because "how much have I used" is the first question this raises, and
            // withholding it would make the limit impossible to plan against. No secret is
            // involved: it is the organization's own consumption.
            consumed,
          },
        );
      }
    }
  }
}
