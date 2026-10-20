import { sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";

/**
 * Clear SMS bodies past the retention window (T7 slice 4a), a bounded batch at a time.
 *
 * Transcript-class content, so transcript-class retention (production readiness R9: 90 days by
 * default, `SMS_BODY_RETENTION_DAYS`). The row stays -- direction, numbers, state and failure
 * codes are what billing and support need -- and `body_purged_at` records that the text is gone.
 * A plain function so the telephony worker can run it without depending on the messaging module.
 */
export async function purgeSmsBodies(db: Database["db"], retentionDays: number, limit = 1_000): Promise<number> {
  const purged = await db.execute(sql`
    UPDATE sms_messages SET body = NULL, body_purged_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE id IN (
       SELECT id FROM sms_messages
        WHERE body IS NOT NULL AND created_at < clock_timestamp() - make_interval(days => ${retentionDays})
        ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  return [...purged].length;
}
