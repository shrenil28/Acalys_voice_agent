import { Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { campaignCapacityLeases, campaignContacts, campaigns } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";

/**
 * Campaign slot authority.
 *
 * ## Two limits, not one
 *
 * Campaign concurrency and organization concurrency are different limits with different
 * owners, and this service is only the first. The organization limit is untouched: the Call
 * dispatcher still acquires `organization_concurrency_limits` at dispatch time exactly as it
 * does for a Call no campaign asked for. A campaign slot reserves nothing there.
 *
 * Both hold at once, which is the point. A campaign may hold ten campaign slots while the
 * organization grants it two dispatches -- that is not a bug, it is what "this campaign may
 * run ten at a time, and the organization twenty across everything" means.
 *
 * ## Why PostgreSQL and nothing else
 *
 * Every decision here is made under a row lock on the campaign, inside the caller's
 * transaction. No in-memory semaphore, no per-process counter, no Redis. Two workers seeing
 * one remaining slot serialize on that lock and exactly one wins -- and because acquisition
 * commits in the SAME transaction as the Call insert, a rolled-back admission takes its slot
 * back with it. There is no compensating release to forget.
 *
 * ## The lease's two lives
 *
 *   UNBOUND   held across the blocking pre-dial request, when no Call exists yet and nothing
 *             else can vouch for the slot. Carries an expiry; the sweep reclaims it.
 *   BOUND     the Call exists and is authoritative. NO expiry, because a timer cannot tell a
 *             stuck call from a long one, and reclaiming a live call's slot would over-admit.
 *
 * The lease is also the contact CLAIM token. A contact being worked on is a contact with an
 * unbound active lease, so ownership has exactly one mechanism rather than two that can
 * disagree -- and the public contact status stays inside its six documented values instead of
 * growing an internal `claimed`.
 */

/** How long an unbound lease may be held while a pre-dial decision is outstanding. */
export const DEFAULT_PREDIAL_LEASE_MS = 90_000;

export type CampaignSlot = {
  leaseId: string;
  campaignId: string;
  contactId: string;
};

export type SlotReleaseReason =
  | "call_terminal"
  | "predial_ineligible"
  | "predial_failed"
  | "dispatch_failed"
  | "campaign_cancelled"
  | "window_expired"
  | "lease_expired"
  | "contact_not_eligible"
  /** The deployment's Call transport cannot dial outbound phone numbers (production readiness R4). */
  | "outbound_phone_unavailable"
  /** Claimed by a worker that began shutting down before it started on the contact. */
  | "worker_shutdown"
  /** The campaign's calling window closed while the contact was being prepared (0142). */
  | "outside_call_time_window";

@Injectable()
export class CampaignCapacityService {
  private readonly logger = new Logger(CampaignCapacityService.name);

  constructor(private readonly database: Database) {}

  /**
   * Take one slot for a contact, or return null when the campaign is full.
   *
   * The caller MUST already hold `FOR UPDATE` on the campaign row. That is not a convenience:
   * the lock is what serializes two workers racing for the last slot, and taking it here
   * instead would leave a window between the caller's read of the campaign and this one in
   * which the campaign could be cancelled.
   *
   * Returns null rather than throwing, because "full right now" is the ordinary case for a
   * campaign at its limit and the worker simply tries the contact again later.
   */
  async acquireTx(
    tx: any,
    campaign: { id: string; orgId: string; maxConcurrency: number; activeSlotCount: number },
    contactId: string,
    workerId: string,
    now: Date,
    leaseMs = DEFAULT_PREDIAL_LEASE_MS,
  ): Promise<CampaignSlot | null> {
    if (campaign.activeSlotCount >= campaign.maxConcurrency) return null;

    const leaseId = newId("campaignCapacityLease");
    // onConflictDoNothing against the partial unique index on (contact_id) WHERE released_at
    // IS NULL. That index is the real exactly-once guarantee: even if two workers somehow both
    // reached here for one contact, only one row lands and only one increments the counter.
    const inserted = await tx.insert(campaignCapacityLeases).values({
      id: leaseId,
      orgId: campaign.orgId,
      campaignId: campaign.id,
      contactId,
      callId: null,
      workerId,
      acquiredAt: now,
      expiresAt: new Date(now.getTime() + leaseMs),
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing().returning({ id: campaignCapacityLeases.id });

    if (!inserted.length) return null;

    await tx.update(campaigns)
      .set({ activeSlotCount: sql`${campaigns.activeSlotCount} + 1`, updatedAt: now })
      .where(eq(campaigns.id, campaign.id));

    return { leaseId, campaignId: campaign.id, contactId };
  }

  /**
   * Bind a held slot to the Call it produced.
   *
   * Called inside the admission transaction, immediately after the Call is inserted. The
   * expiry is dropped in the same statement: from here the Call is authoritative, and the only
   * thing that may release this slot is the Call reaching a terminal state.
   */
  async bindTx(tx: any, leaseId: string, callId: string, now: Date): Promise<void> {
    const bound = await tx.update(campaignCapacityLeases).set({
      callId,
      boundAt: now,
      expiresAt: null,
      updatedAt: now,
    }).where(and(
      eq(campaignCapacityLeases.id, leaseId),
      isNull(campaignCapacityLeases.releasedAt),
      isNull(campaignCapacityLeases.callId),
    )).returning({ id: campaignCapacityLeases.id });

    // Unreachable while the caller holds the campaign lock and the lease was acquired in this
    // same transaction. Loud rather than silent: continuing would leave a Call whose slot
    // nothing will ever release.
    if (!bound.length) {
      throw new Error(`Campaign capacity lease ${leaseId} could not be bound to call ${callId}.`);
    }
  }

  /**
   * Give a slot back. Idempotent, and safe to call from any path.
   *
   * The conditional UPDATE is what makes double release impossible: a second call matches zero
   * rows and therefore decrements nothing. The counter is only ever adjusted when a row
   * actually changed, so the two cannot drift apart.
   *
   * The caller must hold the campaign row lock, so the decrement is serialized with any
   * concurrent acquire.
   */
  async releaseTx(tx: any, leaseId: string, reason: SlotReleaseReason, now: Date): Promise<boolean> {
    const released = await tx.update(campaignCapacityLeases).set({
      releasedAt: now,
      releaseReason: reason,
      updatedAt: now,
    }).where(and(
      eq(campaignCapacityLeases.id, leaseId),
      isNull(campaignCapacityLeases.releasedAt),
    )).returning({ campaignId: campaignCapacityLeases.campaignId });

    if (!released.length) return false;

    await tx.update(campaigns)
      .set({ activeSlotCount: sql`${campaigns.activeSlotCount} - 1`, updatedAt: now })
      .where(eq(campaigns.id, released[0]!.campaignId));
    return true;
  }

  /**
   * Release whichever slot a Call is holding, found by the Call rather than by lease id.
   *
   * The reconciliation path knows a Call went terminal and nothing else. Looking the lease up
   * by `call_id` -- unique among active leases -- means reconciliation never has to carry a
   * lease id around, and a replayed terminal event releases nothing a second time.
   */
  async releaseForCallTx(tx: any, callId: string, reason: SlotReleaseReason, now: Date): Promise<boolean> {
    const [lease] = await tx.select({
      id: campaignCapacityLeases.id,
      campaignId: campaignCapacityLeases.campaignId,
    }).from(campaignCapacityLeases).where(and(
      eq(campaignCapacityLeases.callId, callId),
      isNull(campaignCapacityLeases.releasedAt),
    )).limit(1);
    if (!lease) return false;

    // Campaign first, then lease. Every path in this service takes the two locks in that order,
    // which is what stops a release and an acquire deadlocking against each other.
    await tx.select({ id: campaigns.id }).from(campaigns)
      .where(eq(campaigns.id, lease.campaignId)).limit(1).for("update");

    return this.releaseTx(tx, lease.id, reason, now);
  }

  /**
   * Reclaim slots whose holder died mid-pre-dial.
   *
   * Only UNBOUND leases are eligible, and the partial index makes that structural rather than
   * a matter of getting the WHERE clause right: a bound lease has no `expires_at` at all, so it
   * cannot match however this query is written. That is the property protecting a two-hour
   * phone call from having its slot taken away by a timer.
   *
   * The contact is not touched. It is still `contact.pending` -- claiming never changed its
   * status -- so releasing the lease is the whole repair, and the next tick simply picks it up
   * again. Whether a pre-dial decision from the dead worker is still outstanding is answered by
   * the contact's own recorded pre-dial evidence, not by this sweep.
   */
  async recoverExpired(options: { limit?: number } = {}): Promise<{ recovered: number }> {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
    return this.database.db.transaction(async (tx) => {
      // Selected inside the repairing transaction: SKIP LOCKED only distributes work while the
      // row locks stay owned, and selecting outside would release them immediately and make the
      // distribution guarantee illusory.
      const expired = await tx.select({
        id: campaignCapacityLeases.id,
        campaignId: campaignCapacityLeases.campaignId,
        contactId: campaignCapacityLeases.contactId,
      }).from(campaignCapacityLeases)
        .where(and(
          isNull(campaignCapacityLeases.releasedAt),
          isNull(campaignCapacityLeases.callId),
          sql`${campaignCapacityLeases.expiresAt} <= clock_timestamp()`,
        ))
        .orderBy(asc(campaignCapacityLeases.expiresAt), asc(campaignCapacityLeases.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      let recovered = 0;
      for (const lease of expired) {
        const now = await databaseAuthorityNow(tx);
        await tx.select({ id: campaigns.id }).from(campaigns)
          .where(eq(campaigns.id, lease.campaignId)).limit(1).for("update");
        if (await this.releaseTx(tx, lease.id, "lease_expired", now)) {
          recovered += 1;
          // Ids and a count only: a recovery log line must not become a place audience PII
          // ends up.
          this.logger.warn({
            event: "campaign_capacity_lease_recovered",
            component: "campaign_capacity",
            campaignId: lease.campaignId,
            contactId: lease.contactId,
          });
        }
      }
      return { recovered };
    });
  }

  /**
   * What a campaign's rows say its slot count should be.
   *
   * Diagnostics and tests, not a repair. If this ever disagrees with `active_slot_count` the
   * interesting question is which write went wrong, and silently correcting the counter would
   * destroy the evidence needed to answer it.
   */
  async observedSlotCount(campaignId: string): Promise<number> {
    const [row] = await this.database.db.select({ total: sql<number>`count(*)::int` })
      .from(campaignCapacityLeases)
      .where(and(
        eq(campaignCapacityLeases.campaignId, campaignId),
        isNull(campaignCapacityLeases.releasedAt),
      ));
    return row?.total ?? 0;
  }

  /**
   * Contacts eligible to dial, claimed in dial order.
   *
   * `FOR UPDATE SKIP LOCKED` over a partial index on pending contacts, so several workers
   * divide one campaign's audience without blocking each other and without any of them
   * scanning the global contact table.
   *
   * The anti-join against active leases is what stops a contact already being worked on from
   * being claimed twice. It reads the partial unique index, which holds at most
   * `maxConcurrency` live rows per campaign -- so it stays cheap whether the audience is ten
   * contacts or ten thousand.
   */
  async claimPendingContactsTx(
    tx: any,
    campaignId: string,
    limit: number,
  ): Promise<Array<{ id: string; position: number }>> {
    if (limit <= 0) return [];
    const rows = await tx.select({
      id: campaignContacts.id,
      position: campaignContacts.position,
    }).from(campaignContacts)
      .where(and(
        eq(campaignContacts.campaignId, campaignId),
        eq(campaignContacts.status, "contact.pending"),
        sql`NOT EXISTS (
          SELECT 1 FROM campaign_capacity_leases lease
          WHERE lease.contact_id = ${campaignContacts.id} AND lease.released_at IS NULL
        )`,
      ))
      .orderBy(asc(campaignContacts.position))
      .limit(limit)
      .for("update", { skipLocked: true });
    return rows;
  }
}
