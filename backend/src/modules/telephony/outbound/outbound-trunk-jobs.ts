import { sql } from "drizzle-orm";
import type { Database } from "../../../common/db/database.js";
import { newId } from "../../../common/security/ids.js";
import {
  TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND,
  TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND,
} from "../telephony-jobs.js";

/**
 * Transaction-level job writes, in a file with no provider dependencies, so the phone-number
 * and account domains can schedule outbound-trunk work without being able to reach LiveKit or a
 * carrier themselves.
 */

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/** In the caller's transaction, so a job never exists without the state it acts on. */
export async function enqueueOutboundTrunkJob(
  tx: Transaction,
  orgId: string,
  bindingId: string,
  kind: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
    VALUES (${newId("durableJob")}, ${orgId}, ${kind}, ${JSON.stringify({ bindingId })}::jsonb, 20)
  `);
}

/**
 * The account's caller IDs changed (a number was registered or removed), so every live binding
 * for it must converge on the new set -- or, with none left, tear itself down.
 */
export async function enqueueOutboundTrunkRefreshForAccountTx(
  tx: Transaction,
  orgId: string,
  accountId: string,
): Promise<void> {
  const rows = await tx.execute(sql`
    SELECT id FROM telephony_outbound_trunk_bindings
     WHERE org_id = ${orgId}
       AND telephony_provider_account_id = ${accountId}
       AND deleted_at IS NULL
       AND deprovision_requested_at IS NULL
  `) as unknown as Array<{ id: string }>;
  for (const row of rows) {
    await enqueueOutboundTrunkJob(tx, orgId, row.id, TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND);
  }
}

/**
 * Ask the telephony worker to provision the account's outbound path in the organization's
 * current project. Deduplicated against an ensure that is still waiting, so a Call retrying
 * dispatch while the trunk converges does not queue one job per retry.
 */
export async function enqueueOutboundTrunkEnsureTx(tx: Transaction, orgId: string, accountId: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
    SELECT ${newId("durableJob")}, ${orgId}, ${TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND},
           ${JSON.stringify({ accountId })}::jsonb, 10
     WHERE NOT EXISTS (
       SELECT 1 FROM durable_jobs
        WHERE org_id = ${orgId}
          AND kind = ${TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND}
          AND payload->>'accountId' = ${accountId}
          AND state IN ('pending', 'leased', 'retry_wait')
     )
  `);
}
