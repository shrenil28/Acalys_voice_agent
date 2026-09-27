import { sql } from "drizzle-orm";
import type { Database } from "../../../common/db/database.js";
import { newId } from "../../../common/security/ids.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * In the caller's transaction, so a job never exists without the row it acts on. A file with no
 * provider dependencies, so the number and account domains can schedule application work
 * without being able to reach a carrier themselves.
 */
export async function enqueueCarrierApplicationJob(
  tx: Transaction,
  orgId: string,
  applicationId: string,
  kind: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
    VALUES (${newId("durableJob")}, ${orgId}, ${kind}, ${JSON.stringify({ applicationId })}::jsonb, 20)
  `);
}
