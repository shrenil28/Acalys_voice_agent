import { Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { calls, campaignCapacityLeases, campaignContacts, campaigns, campaignStateTransitions } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { CampaignCapacityService } from "./campaign-capacity.service.js";
import { CampaignService } from "./campaign.service.js";
import { CAMPAIGN_CAPACITY_HORIZON_MS } from "./campaign.schemas.js";

type CampaignRow = typeof campaigns.$inferSelect;

/**
 * The clock-driven half of the Campaign domain: starting, expiring, reconciling and finishing.
 *
 * Every decision here is made against `clock_timestamp()` inside the deciding transaction.
 * Never a worker clock, never a browser clock, never a fixed offset. A worker whose clock had
 * drifted five minutes would otherwise start campaigns early, keep dialing past a window a
 * customer set, or declare a campaign finished while a call was still connected -- and the
 * worker that did it would be the one least able to notice.
 */
@Injectable()
export class CampaignLifecycleService {
  private readonly logger = new Logger(CampaignLifecycleService.name);

  constructor(
    private readonly database: Database,
    private readonly capacity: CampaignCapacityService,
    private readonly campaignService: CampaignService,
  ) {}

  /**
   * Start scheduled campaigns whose earliest instant has arrived.
   *
   * `FOR UPDATE SKIP LOCKED` over the partial index on scheduled campaigns, so several workers
   * divide the batch and none of them scans campaigns that finished last month.
   *
   * The dispatch deadline is computed HERE, from the start instant the database just supplied,
   * and stored. From then on eligibility is one indexed comparison rather than an expression
   * over three nullable columns evaluated for every candidate contact.
   */
  async activateDueCampaigns(limit = 50): Promise<{ activated: number }> {
    return this.database.db.transaction(async (tx) => {
      const due = await tx.select().from(campaigns)
        .where(and(
          eq(campaigns.status, "scheduled"),
          sql`${campaigns.scheduleEarliestAt} IS NOT NULL`,
          sql`${campaigns.scheduleEarliestAt} <= clock_timestamp()`,
        ))
        .orderBy(asc(campaigns.scheduleEarliestAt), asc(campaigns.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      let activated = 0;
      for (const campaign of due) {
        const now = await databaseAuthorityNow(tx);

        // A campaign whose whole window is already behind it never becomes in-progress. It
        // would start and immediately expire, emitting a start nobody could act on.
        if (campaign.scheduleLatestAt && campaign.scheduleLatestAt <= now) {
          await this.endExpiredBeforeStartTx(tx, campaign, now);
          continue;
        }

        const horizon = new Date(now.getTime() + CAMPAIGN_CAPACITY_HORIZON_MS);
        const deadline = campaign.scheduleLatestAt && campaign.scheduleLatestAt < horizon
          ? campaign.scheduleLatestAt
          : horizon;

        const [updated] = await tx.update(campaigns).set({
          status: "in-progress",
          startedAt: now,
          dispatchDeadlineAt: deadline,
          updatedAt: now,
        }).where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "scheduled"))).returning();
        if (!updated) continue;

        await this.recordTransitionTx(tx, campaign, "scheduled", "in-progress", "campaign.started", now, {});
        await emitPlatformEvent(tx, {
          orgId: campaign.orgId,
          type: "campaign.started",
          aggregateId: campaign.id,
          payload: { campaignId: campaign.id, scheduled: true },
          createdAt: now,
        });
        await this.campaignService.enqueueServerMessageTx(tx, updated, "campaign.started", null, {
          campaignId: campaign.id,
          status: "in-progress",
        }, now);
        activated += 1;
      }
      return { activated };
    });
  }

  /**
   * A scheduled campaign whose window closed before it ever ran.
   *
   * Ended rather than cancelled: nobody cancelled it, the time simply passed. Its contacts are
   * failed with a reason that says so, which is what makes the counters add up -- an audience
   * whose contacts stayed `pending` forever would leave the campaign permanently unfinished.
   */
  private async endExpiredBeforeStartTx(tx: any, campaign: CampaignRow, now: Date): Promise<void> {
    await tx.update(campaigns).set({
      status: "ended",
      endedReason: "campaign.ended.success",
      startedAt: campaign.startedAt ?? now,
      endedAt: now,
      updatedAt: now,
    }).where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "scheduled")));

    await this.failPendingContactsTx(tx, campaign, "campaign.window-expired", now);
    await this.recordTransitionTx(tx, campaign, "scheduled", "ended", "campaign.window_expired", now, {});
    await emitPlatformEvent(tx, {
      orgId: campaign.orgId,
      type: "campaign.ended",
      aggregateId: campaign.id,
      payload: { campaignId: campaign.id, endedReason: "campaign.ended.success", windowExpired: true },
      createdAt: now,
    });
  }

  /**
   * Close the dispatch window on running campaigns that have passed their deadline.
   *
   * Past the deadline no new Call may be created. Contacts still waiting for capacity are
   * failed -- they never got a Call and now never will -- while contacts already `dispatched`
   * are left completely alone: their Calls are live, and reconciliation will bring them home.
   */
  async expireDispatchWindows(limit = 50): Promise<{ expired: number }> {
    return this.database.db.transaction(async (tx) => {
      const expired = await tx.select().from(campaigns)
        .where(and(
          eq(campaigns.status, "in-progress"),
          sql`${campaigns.dispatchDeadlineAt} IS NOT NULL`,
          sql`${campaigns.dispatchDeadlineAt} <= clock_timestamp()`,
          sql`EXISTS (
            SELECT 1 FROM campaign_contacts contact
            WHERE contact.campaign_id = ${campaigns.id} AND contact.status = 'contact.pending'
          )`,
        ))
        .orderBy(asc(campaigns.dispatchDeadlineAt), asc(campaigns.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      let count = 0;
      for (const campaign of expired) {
        const now = await databaseAuthorityNow(tx);
        const failed = await this.failPendingContactsTx(tx, campaign, "campaign.window-expired", now);
        if (failed > 0) {
          count += 1;
          this.logger.log({
            event: "campaign_window_expired",
            component: "campaign_lifecycle",
            campaignId: campaign.id,
            failedContacts: failed,
          });
        }
      }
      return { expired: count };
    });
  }

  /**
   * Terminalize every still-pending contact.
   *
   * `status = 'contact.pending'` in the WHERE clause is doing real work: a contact that was
   * claimed and dispatched between the campaign being selected and this statement running must
   * not be walked over. The database's monotonicity trigger would refuse it anyway, so this
   * predicate is what turns a would-be error into the correct no-op.
   */
  private async failPendingContactsTx(
    tx: any,
    campaign: CampaignRow,
    endedReason: string,
    now: Date,
  ): Promise<number> {
    const failed = await tx.update(campaignContacts).set({
      status: "contact.failed" as const,
      terminalAt: now,
      endedReason,
      updatedAt: now,
    }).where(and(
      eq(campaignContacts.campaignId, campaign.id),
      eq(campaignContacts.status, "contact.pending"),
    )).returning({ id: campaignContacts.id });

    for (const contact of failed) {
      await emitPlatformEvent(tx, {
        orgId: campaign.orgId,
        type: "campaign.contact.failed",
        aggregateId: contact.id,
        payload: { campaignId: campaign.id, contactId: contact.id, endedReason },
        createdAt: now,
      });
      await this.campaignService.enqueueServerMessageTx(tx, campaign, "contact.failed", contact.id, {
        campaignId: campaign.id,
        contactId: contact.id,
        status: "contact.failed",
        endedReason,
      }, now);
    }
    return failed.length;
  }

  /**
   * Project finished Calls back onto their contacts.
   *
   * The Call is authoritative for its own outcome; this only reads that outcome and records
   * what it means for the campaign. The Call state machine is not duplicated, not wrapped and
   * not second-guessed.
   *
   * Driven from the campaign's own ACTIVE LEASES rather than from a scan of Calls: the leases
   * are exactly the set of Calls a campaign is still waiting on, bounded by total campaign
   * concurrency rather than by how many calls the platform has ever placed. It is also
   * naturally idempotent -- a released lease is not selected again, so a replayed terminal
   * event finds nothing to do.
   */
  async reconcileTerminalCalls(limit = 200): Promise<{ reconciled: number }> {
    const outstanding = await this.database.db.select({
      leaseId: campaignCapacityLeases.id,
      campaignId: campaignCapacityLeases.campaignId,
      contactId: campaignCapacityLeases.contactId,
      callId: campaignCapacityLeases.callId,
      callStatus: calls.status,
      callEndedReason: calls.endedReason,
      callStartedAt: calls.startedAt,
      // The Call's own append-only history. Reaching `ringing` or beyond means it got to the
      // network, whatever it did afterwards and whatever its ended reason ends up being called.
      callReachedNetwork: sql<boolean>`EXISTS (
        SELECT 1 FROM call_state_transitions transition
        WHERE transition.call_id = ${calls.id}
          AND transition.to_status IN ('ringing', 'in-progress', 'forwarding')
      )`,
    }).from(campaignCapacityLeases)
      .innerJoin(calls, eq(calls.id, campaignCapacityLeases.callId))
      .where(and(
        isNull(campaignCapacityLeases.releasedAt),
        sql`${campaignCapacityLeases.callId} IS NOT NULL`,
        eq(calls.status, "ended"),
      ))
      .limit(limit);

    let reconciled = 0;
    for (const row of outstanding) {
      if (await this.reconcileOne(row)) reconciled += 1;
    }
    return { reconciled };
  }

  private async reconcileOne(row: {
    leaseId: string;
    campaignId: string;
    contactId: string;
    callId: string | null;
    callEndedReason: string | null;
    callStartedAt: Date | null;
    callReachedNetwork: boolean;
  }): Promise<boolean> {
    return this.database.db.transaction(async (tx) => {
      /**
       * Contact first, then campaign -- the same order `CampaignDispatchService.admit` takes.
       *
       * Both rows are locked before any decision either way, so the order makes no semantic
       * difference. It makes a deadlock difference: two paths that take the same pair in
       * opposite orders can form an ABBA cycle, and this is the only path that held the
       * campaign while reaching for a contact.
       *
       * As the code stands the cycle is unreachable -- reconciliation only ever selects a
       * contact that is already `contact.dispatched` behind a bound lease, and dispatch only
       * ever locks one that is still `contact.pending`, so the two can never want the same
       * row. That is a real argument, but it rests on an invariant nothing states out loud,
       * and the first path that reconciles anything about a pending contact would turn it
       * into an intermittent 40P01 under exactly the load that matters. Matching the order
       * costs nothing and removes the class.
       */
      const [contact] = await tx.select().from(campaignContacts)
        .where(eq(campaignContacts.id, row.contactId)).limit(1).for("update");
      const [campaign] = await tx.select().from(campaigns)
        .where(eq(campaigns.id, row.campaignId)).limit(1).for("update");
      if (!campaign || !contact) return false;

      const now = await databaseAuthorityNow(tx);
      // Release first and unconditionally: whatever the contact's state, this Call is over and
      // its slot must come back. The conditional UPDATE inside makes a second pass a no-op.
      const released = await this.capacity.releaseTx(tx, row.leaseId, "call_terminal", now);

      // Already terminal -- a previous pass got here, or two workers raced. Releasing was still
      // correct; changing the outcome would not be.
      if (contact.status !== "contact.dispatched") return released;

      const status = this.contactOutcomeFor({
        reachedNetwork: row.callReachedNetwork,
        startedAt: row.callStartedAt,
      });
      await tx.update(campaignContacts).set({
        status,
        terminalAt: now,
        endedReason: row.callEndedReason ?? "unknown",
        updatedAt: now,
      }).where(and(
        eq(campaignContacts.id, row.contactId),
        eq(campaignContacts.status, "contact.dispatched"),
      ));

      await emitPlatformEvent(tx, {
        orgId: campaign.orgId,
        type: status === "contact.completed" ? "campaign.contact.completed" : "campaign.contact.failed",
        aggregateId: row.contactId,
        payload: {
          campaignId: campaign.id,
          contactId: row.contactId,
          callId: row.callId,
          endedReason: row.callEndedReason ?? "unknown",
        },
        createdAt: now,
      });
      await this.campaignService.enqueueServerMessageTx(
        tx,
        campaign,
        status === "contact.completed" ? "contact.completed" : "contact.failed",
        row.contactId,
        {
          campaignId: campaign.id,
          contactId: row.contactId,
          callId: row.callId,
          status,
          endedReason: row.callEndedReason ?? "unknown",
        },
        now,
      );
      return true;
    });
  }

  /**
   * Did this Call actually reach the network?
   *
   * That is the entire question, and it is deliberately not "was the outcome good". A call
   * that rang out, hit an answering machine, was declined, or was hung up after two seconds
   * WAS placed -- the campaign did its job, and the customer's own analytics decide what the
   * result was worth. Only a Call that never reached the network is a campaign-side failure.
   *
   * Voicemail is therefore `completed`, and separately does not count as `connected` in
   * `callMetrics`. Those two are different questions, and conflating them would either inflate
   * every pickup rate on the platform or under-report every campaign's reach.
   *
   * ## Why this stopped reading the ended reason
   *
   * It used to answer by searching the ended reason for markers like `provider` or `transport`.
   * An ended reason is prose: the platform renames them freely because they are descriptions,
   * not identifiers. A reason renamed to mention "provider" would silently start failing
   * contacts on live campaigns, and a genuine transport failure renamed to something else would
   * silently start passing -- with no test anywhere failing either way. It was also plainly
   * wrong on wording alone: a customer whose ended reason merely CONTAINED "error" was recorded
   * as never dialed.
   *
   * The Call's own state machine already knows the answer and records it in append-only
   * history. A Call that ever reached `ringing`, `in-progress` or `forwarding` got to the
   * network; a Call that answered has `started_at`. Neither can be changed by renaming a
   * description, and neither duplicates the Call state machine -- this reads it.
   */
  contactOutcomeFor(evidence: {
    /** Whether the Call ever reached `ringing` or beyond, from its own transition history. */
    reachedNetwork: boolean;
    /** When something answered. Proof of reaching the network on its own. */
    startedAt: Date | null;
  }): "contact.completed" | "contact.failed" {
    return evidence.reachedNetwork || evidence.startedAt !== null
      ? "contact.completed"
      : "contact.failed";
  }

  /**
   * Finish campaigns that have nothing left to do.
   *
   * BOTH conditions are required, and the second is the one that is easy to forget: every
   * contact terminal, AND no Campaign-owned Call still holding a slot. A campaign whose
   * contacts all read terminal but whose last lease has not been released is a campaign whose
   * reconciliation has not finished, and declaring it ended would emit a completion that
   * arrives before the last contact outcome.
   */
  async finalizeCompletedCampaigns(limit = 50): Promise<{ finalized: number }> {
    return this.database.db.transaction(async (tx) => {
      const candidates = await tx.select().from(campaigns)
        .where(and(
          eq(campaigns.status, "in-progress"),
          eq(campaigns.activeSlotCount, 0),
          sql`NOT EXISTS (
            SELECT 1 FROM campaign_contacts contact
            WHERE contact.campaign_id = ${campaigns.id}
              AND contact.status IN ('contact.pending', 'contact.dispatched')
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM campaign_capacity_leases lease
            WHERE lease.campaign_id = ${campaigns.id} AND lease.released_at IS NULL
          )`,
        ))
        .orderBy(asc(campaigns.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      let finalized = 0;
      for (const campaign of candidates) {
        const now = await databaseAuthorityNow(tx);
        const [updated] = await tx.update(campaigns).set({
          status: "ended",
          endedReason: "campaign.ended.success",
          endedAt: now,
          updatedAt: now,
        }).where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "in-progress"))).returning();
        // Lost the race to another finalizer. Its transition is the real one.
        if (!updated) continue;

        await this.recordTransitionTx(tx, campaign, "in-progress", "ended", "campaign.ended", now, {});
        await emitPlatformEvent(tx, {
          orgId: campaign.orgId,
          type: "campaign.ended",
          aggregateId: campaign.id,
          payload: { campaignId: campaign.id, endedReason: "campaign.ended.success" },
          createdAt: now,
        });
        await this.campaignService.enqueueServerMessageTx(tx, updated, "campaign.ended", null, {
          campaignId: campaign.id,
          status: "ended",
          endedReason: "campaign.ended.success",
        }, now);
        finalized += 1;
      }
      return { finalized };
    });
  }

  /** In-progress campaigns worth a dispatch pass, most-recently-started first. */
  /**
   * Take the next runnable campaigns, in rotation.
   *
   * Ordered by `last_serviced_at` rather than `started_at`, and the take is what STAMPS it. The
   * previous ordering was stable, which meant the per-tick bound decided not how many campaigns
   * ran but WHICH ones ever did: with more runnable campaigns than the bound, the same oldest N
   * were chosen on every tick and the rest waited for one of them to stop being runnable. A
   * ten-thousand-contact campaign does not stop being runnable for a long time, so a large
   * campaign went instead of the others rather than merely before them.
   *
   * Stamping happens BEFORE any work, so a campaign that throws, finds nothing to claim, or is
   * poisoned by a slow pre-dial server still yields its turn. That is what keeps one bad
   * campaign from holding the front of the queue.
   *
   * `SKIP LOCKED` keeps two workers ticking at the same moment from contending on the same rows
   * here. It does not stop them working the same campaign -- the row lock lives only for this
   * statement, and concurrent workers sharing a campaign's contacts is the intended design.
   */
  async runnableCampaignIds(limit = 100): Promise<string[]> {
    const rows = await this.database.db.execute<{ id: string }>(sql`
      UPDATE ${campaigns} SET last_serviced_at = clock_timestamp()
      WHERE ${campaigns.id} IN (
        SELECT candidate.id FROM ${campaigns} AS candidate
        WHERE candidate.status = 'in-progress'
          AND candidate.active_slot_count < candidate.max_concurrency
          AND (candidate.dispatch_deadline_at IS NULL OR candidate.dispatch_deadline_at > clock_timestamp())
          AND EXISTS (
            SELECT 1 FROM campaign_contacts contact
            WHERE contact.campaign_id = candidate.id AND contact.status = 'contact.pending'
          )
        ORDER BY candidate.last_serviced_at ASC NULLS FIRST, candidate.started_at ASC, candidate.id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING ${campaigns.id}
    `);
    // Rotation decides who is taken; the tick still works them oldest-first so a campaign's own
    // contacts keep their dial order relative to other campaigns started before it.
    return [...rows].map((row) => row.id).sort();
  }

  private async recordTransitionTx(
    tx: any,
    campaign: CampaignRow,
    from: CampaignRow["status"],
    to: CampaignRow["status"],
    reason: string,
    now: Date,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const [{ nextSequence = 2 } = { nextSequence: 2 }] = await tx.select({
      nextSequence: sql<number>`coalesce(max(${campaignStateTransitions.sequence}), 0)::int + 1`,
    }).from(campaignStateTransitions).where(eq(campaignStateTransitions.campaignId, campaign.id));

    await tx.insert(campaignStateTransitions).values({
      id: newId("campaignTransition"),
      orgId: campaign.orgId,
      campaignId: campaign.id,
      sequence: nextSequence,
      fromStatus: from,
      toStatus: to,
      reason,
      // The worker is the actor. Not a user: nobody pressed anything, a clock passed a mark.
      actorType: "system",
      actorId: null,
      metadata,
      createdAt: now,
    });
  }

  /** Test and operator diagnostics: contacts still holding the campaign open. */
  async outstandingContactCount(campaignId: string): Promise<number> {
    const [row] = await this.database.db.select({ total: sql<number>`count(*)::int` })
      .from(campaignContacts)
      .where(and(
        eq(campaignContacts.campaignId, campaignId),
        inArray(campaignContacts.status, ["contact.pending", "contact.dispatched"]),
      ));
    return row?.total ?? 0;
  }
}
