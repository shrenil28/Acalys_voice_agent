import { sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { newId } from "../../common/security/ids.js";
import { TELEPHONY_NUMBER_DEPROVISION_JOB_KIND } from "./telephony-jobs.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * Put blocked releases back to work, inside the caller's transaction.
 *
 * A `release_blocked` number dead-lettered its teardown for a reason only its owner can fix,
 * usually credentials not allowed to change the number, so nothing retries it by itself. This
 * runs when the owner may have fixed it: they asked (`numberId`), or they replaced the credentials
 * of the account the number authenticates through (`accountId`). Each number is cleared back to
 * `releasing` and gets one new teardown job, unless one is already live for it.
 *
 * Returns the ids it queued. Like provisioning, the job is written in the same transaction as the
 * state it acts on, so neither commits without the other.
 */
export async function requeueBlockedReleasesTx(
  tx: Transaction,
  orgId: string,
  scope: { readonly numberId: string } | { readonly accountId: string },
): Promise<string[]> {
  const match = "numberId" in scope
    ? sql`id = ${scope.numberId}`
    : sql`telephony_provider_account_id = ${scope.accountId}`;
  const cleared = await tx.execute(sql`
    UPDATE phone_numbers
       SET release_failure_code = NULL, release_failure_retryable = NULL
     WHERE org_id = ${orgId} AND lifecycle = 'release_blocked' AND ${match}
       AND NOT EXISTS (
         SELECT 1 FROM durable_jobs
          WHERE org_id = ${orgId} AND kind = ${TELEPHONY_NUMBER_DEPROVISION_JOB_KIND}
            AND state IN ('pending', 'leased', 'retry_wait')
            AND payload->>'phoneNumberId' = phone_numbers.id
       )
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  const ids = [...cleared].map((row) => row.id);
  for (const id of ids) {
    await tx.execute(sql`
      INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
      VALUES (${newId("durableJob")}, ${orgId}, ${TELEPHONY_NUMBER_DEPROVISION_JOB_KIND},
              ${JSON.stringify({ phoneNumberId: id })}::jsonb, 100)
    `);
  }
  return ids;
}
