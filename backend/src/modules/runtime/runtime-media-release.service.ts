import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { runtimeMediaReleases, runtimeSessions } from "../../common/db/schema.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";

/** Attempts before a release is abandoned; by then the room's own limits have ended it anyway. */
const MAX_ATTEMPTS = 12;
const RETRY_SECONDS = [5, 15, 30, 60, 120, 300];
const LATE_RETRY_SECONDS = 900;
/** Sessions whose Call ended longer ago than this are not seeded: they predate releases. */
const SEED_WINDOW_HOURS = 24;
/** Leaves the ending worker time to release its own Call before the sweep steps in. */
const SEED_GRACE_SECONDS = 10;

export type MediaReleaseOutcome = "released" | "pending" | "abandoned" | "not_terminal" | "not_found";

/**
 * Hangs up an ended Call's media: deletes its LiveKit room and agent dispatch, which disconnects
 * every participant and sends the caller's leg a SIP BYE.
 *
 * Ending a Call used to stop only the Assistant. The caller's SIP leg stayed in the room, hearing
 * silence, while the carrier kept billing -- the Assistant had "hung up" and the phone had not.
 * The ending worker now releases at once, and `sweep` retries anything it missed (a crash, a
 * provider error, a Call ended from the dashboard while no worker held it).
 */
@Injectable()
export class RuntimeMediaReleaseService {
  constructor(
    private readonly database: Database,
    private readonly runtime: RuntimeProvisioningService,
  ) {}

  /** Release one session's media now, if its Call is over. Idempotent; never throws. */
  async release(sessionId: string): Promise<MediaReleaseOutcome> {
    // Recorded only for a session whose Call is over: a failed session awaiting a retry keeps its room.
    await this.database.db.execute(sql`
      INSERT INTO runtime_media_releases (runtime_session_id, org_id, call_id)
      SELECT s.id, s.org_id, s.call_id FROM runtime_sessions s JOIN calls c ON c.id = s.call_id
       WHERE s.id = ${sessionId} AND (s.state = 'ended' OR (s.state = 'failed' AND c.status = 'ended'))
      ON CONFLICT (runtime_session_id) DO NOTHING
      RETURNING runtime_session_id`);
    const [existing] = await this.database.db.select().from(runtimeMediaReleases)
      .where(eq(runtimeMediaReleases.runtimeSessionId, sessionId)).limit(1);
    if (!existing) return "not_terminal";
    if (existing.state !== "pending") return existing.state;
    return this.attempt(existing.runtimeSessionId, existing.attempts);
  }

  /** One pass: seed ended Calls' sessions that have no release yet, then retry what is due. */
  async sweep(limit = 50, graceSeconds = SEED_GRACE_SECONDS): Promise<{ seeded: number; released: number; abandoned: number }> {
    const seeded = await this.database.db.execute(sql`
      INSERT INTO runtime_media_releases (runtime_session_id, org_id, call_id, next_attempt_at)
      SELECT s.id, s.org_id, s.call_id, clock_timestamp()
        FROM runtime_sessions s
        JOIN calls c ON c.id = s.call_id AND c.org_id = s.org_id
       WHERE c.status = 'ended'
         AND s.state IN ('ended', 'failed')
         AND c.ended_at > clock_timestamp() - make_interval(hours => ${SEED_WINDOW_HOURS})
         AND c.ended_at <= clock_timestamp() - make_interval(secs => ${graceSeconds})
         AND NOT EXISTS (SELECT 1 FROM runtime_media_releases r WHERE r.runtime_session_id = s.id)
       ORDER BY c.ended_at
       LIMIT ${limit}
      ON CONFLICT (runtime_session_id) DO NOTHING
      RETURNING runtime_session_id`);
    // Claimed by pushing the next attempt past a lease, so replicas never release one room twice
    // at once and a process that dies mid-release hands it back when the lease passes.
    const claimed = await this.database.db.execute(sql`
      UPDATE runtime_media_releases r
         SET next_attempt_at = clock_timestamp() + interval '60 seconds', updated_at = clock_timestamp()
       WHERE r.runtime_session_id IN (
         SELECT runtime_session_id FROM runtime_media_releases
          WHERE state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
          ORDER BY next_attempt_at NULLS FIRST
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
      RETURNING r.runtime_session_id AS "sessionId", r.attempts`) as unknown as Array<{ sessionId: string; attempts: number }>;
    let released = 0;
    let abandoned = 0;
    for (const row of claimed) {
      const outcome = await this.attempt(row.sessionId, row.attempts);
      if (outcome === "released") released += 1;
      if (outcome === "abandoned") abandoned += 1;
    }
    return { seeded: (seeded as unknown as unknown[]).length, released, abandoned };
  }

  private async attempt(sessionId: string, attemptsSoFar: number): Promise<MediaReleaseOutcome> {
    const [session] = await this.database.db.select().from(runtimeSessions)
      .where(eq(runtimeSessions.id, sessionId)).limit(1);
    if (!session) return "not_found";
    try {
      const outcome = await this.runtime.cleanup(session.dispatchIdempotencyKey, session.id);
      if (outcome === "not_found") return this.settle(sessionId, "released");
    } catch (error) {
      const code = (error as { code?: unknown }).code === "RUNTIME_CANCEL_REQUIRES_TERMINAL_CALL"
        ? "session_not_terminal" as const
        : "provider_error" as const;
      const attempts = attemptsSoFar + 1;
      if (attempts >= MAX_ATTEMPTS) return this.settle(sessionId, "abandoned", code, attempts);
      const wait = RETRY_SECONDS[attempts - 1] ?? LATE_RETRY_SECONDS;
      await this.database.db.update(runtimeMediaReleases).set({
        attempts,
        failureCode: code,
        nextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${wait})`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(runtimeMediaReleases.runtimeSessionId, sessionId), eq(runtimeMediaReleases.state, "pending")));
      return "pending";
    }
    return this.settle(sessionId, "released");
  }

  private async settle(
    sessionId: string,
    state: "released" | "abandoned",
    failureCode?: "provider_error" | "session_not_terminal",
    attempts?: number,
  ): Promise<"released" | "abandoned"> {
    await this.database.db.update(runtimeMediaReleases).set({
      state,
      nextAttemptAt: null,
      ...(state === "released" ? { releasedAt: sql`clock_timestamp()`, failureCode: null } : { failureCode: failureCode ?? "provider_error" }),
      ...(attempts !== undefined ? { attempts } : {}),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(runtimeMediaReleases.runtimeSessionId, sessionId), eq(runtimeMediaReleases.state, "pending")));
    return state;
  }
}
