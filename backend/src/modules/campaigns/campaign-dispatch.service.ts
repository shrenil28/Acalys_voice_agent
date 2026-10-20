import { Injectable, Logger } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { campaignCapacityLeases, campaignContacts, campaigns } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { CallService } from "../calls/call.service.js";
import type { CreateCallInput } from "../calls/call.schemas.js";
import { CampaignCapacityService, type CampaignSlot } from "./campaign-capacity.service.js";
import { CampaignPredialService, MAX_PREDIAL_ATTEMPTS } from "./campaign-predial.service.js";
import { buildCallInputOverrides } from "./campaign-variables.js";
import { CampaignService } from "./campaign.service.js";
import { insideCallTimeWindow } from "./campaign-call-time-window.js";
import type { CampaignContactStatus } from "./campaign.schemas.js";

type CampaignRow = typeof campaigns.$inferSelect;
type CampaignContactRow = typeof campaignContacts.$inferSelect;

/**
 * The seam this whole domain exists to protect: one eligible Campaign Contact becomes exactly
 * one ordinary Acalys Call.
 *
 * ## The shape of one contact's journey
 *
 *   1. CLAIM       lock the contact, re-verify the campaign, take a campaign slot   (tx)
 *   2. PRE-DIAL    commit the attempt identity, then a blocking HTTP question       (no tx)
 *   3. ADMIT       re-verify everything and create the Call                          (tx)
 *
 * Steps 1 and 3 are separate transactions because step 2 cannot be in one: a blocking request
 * to somebody else's server inside a database transaction holds locks for as long as they feel
 * like taking, and a campaign at concurrency 500 would hold 500 of them.
 *
 * Everything step 1 checked is therefore checked AGAIN in step 3, under a fresh lock. Not
 * defensively -- necessarily. The campaign can be cancelled, the window can expire and the
 * phone number can be deleted while the pre-dial request is in flight, and step 3 is the only
 * place those facts are still true at the moment the Call is created.
 *
 * ## Why there is no window
 *
 * Step 3 does ALL of this in one transaction: lock the contact, re-lock the campaign, verify
 * it is still in-progress and inside its window, verify the contact is still pending, bind the
 * held slot, create the Call through the SAME admission primitive `POST /call` uses, set
 * `call_id` and `contact.dispatched`, and emit the event.
 *
 * So there is no instant in which a Call exists whose contact does not know, and none in which
 * a contact claims `dispatched` with no Call. Either the transaction commits and both are true,
 * or it rolls back and neither is -- including the campaign slot, which was taken in a
 * transaction that also rolls back on the claim path, or is released explicitly here.
 *
 * ## Cancellation linearizes on the campaign row lock
 *
 * Cancel takes `FOR UPDATE` on the campaign; so does step 3. One of them goes second and sees
 * what the first committed. Either cancel wins and this contact never produces a Call, or the
 * Call commit wins and the contact has exactly one Call which is then allowed to finish.
 * There is no third outcome, and no amount of retrying produces one.
 */
@Injectable()
export class CampaignDispatchService {
  private readonly logger = new Logger(CampaignDispatchService.name);

  constructor(
    private readonly database: Database,
    private readonly capacity: CampaignCapacityService,
    private readonly predial: CampaignPredialService,
    private readonly calls: CallService,
    private readonly campaignService: CampaignService,
  ) {}

  /**
   * Work one campaign: claim what capacity allows, and take each claimed contact as far as it
   * can go.
   *
   * Returns counts rather than rows, because the caller is a worker tick and the only thing it
   * does with the answer is decide whether to come back sooner.
   */
  async dispatchCampaign(
    campaignId: string,
    workerId: string,
    options: {
      /**
       * Asked before each contact. Once it answers true, no contact that has not started is
       * started: each one's slot is RETURNED, so another worker can take the contact at once
       * instead of waiting out the lease. A contact already in progress finishes -- a pre-dial
       * server that has been asked gets its answer recorded, rather than asked again later.
       */
      shouldStop?: () => boolean;
    } = {},
  ): Promise<{
    claimed: number;
    dispatched: number;
    skipped: number;
    predialFailed: number;
    failed: number;
    returned: number;
  }> {
    const claims = await this.claimBatch(campaignId, workerId);
    const result = { claimed: claims.length, dispatched: 0, skipped: 0, predialFailed: 0, failed: 0, returned: 0 };

    for (const [index, claim] of claims.entries()) {
      if (options.shouldStop?.()) {
        for (const unstarted of claims.slice(index)) {
          await this.releaseSlot(unstarted.campaign, unstarted.slot, "worker_shutdown").catch(() => undefined);
          result.returned += 1;
        }
        break;
      }
      // One contact's failure must not abandon the rest of the batch, nor the campaigns after
      // this one in the tick. A campaign is up to ten thousand contacts; a single poisoned row
      // taking the other 9,999 down with it -- while holding their slots -- would turn a small
      // problem into a stalled campaign.
      let outcome: Awaited<ReturnType<CampaignDispatchService["progressClaim"]>>;
      try {
        outcome = await this.progressClaim(claim, workerId);
      } catch (error) {
        this.logger.error({
          event: "campaign_contact_progress_failed",
          component: "campaign_dispatch",
          campaignId,
          contactId: claim.contact.id,
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: sanitizeDiagnosticMessage(
            error instanceof Error ? error.message : error,
            { fallback: "contact progress failed", limit: 300 },
          ),
        });
        // The slot is returned rather than held until its lease expires: the contact stays
        // pending and a later tick retries it, which is the same outcome by a faster route.
        await this.releaseSlot(claim.campaign, claim.slot, "dispatch_failed").catch(() => undefined);
        result.failed += 1;
        continue;
      }
      if (outcome === "dispatched") result.dispatched += 1;
      else if (outcome === "skipped") result.skipped += 1;
      else if (outcome === "predial_failed") result.predialFailed += 1;
      else if (outcome === "failed") result.failed += 1;
    }
    return result;
  }

  /**
   * Take up to the campaign's remaining slots, in dial order.
   *
   * The campaign row is locked for the whole batch, so the remaining-slot count cannot change
   * underneath the loop and two workers cannot both claim the last slot. Held only for the
   * duration of the claim -- no external call happens inside it.
   */
  private async claimBatch(
    campaignId: string,
    workerId: string,
  ): Promise<Array<{ campaign: CampaignRow; contact: CampaignContactRow; slot: CampaignSlot }>> {
    return this.database.db.transaction(async (tx) => {
      const [campaign] = await tx.select().from(campaigns)
        .where(eq(campaigns.id, campaignId)).limit(1).for("update");
      if (!campaign || campaign.status !== "in-progress") return [];

      const now = await databaseAuthorityNow(tx);
      // The deadline is the database's, compared against the database's clock. A worker clock
      // that had drifted five minutes would otherwise keep dialing past a window the customer
      // set, or stop short of one they were still inside.
      if (campaign.dispatchDeadlineAt && campaign.dispatchDeadlineAt <= now) return [];
      // Outside its calling window the campaign claims nothing: contacts stay pending, use no
      // attempt, and are claimed on the first tick after the window opens.
      if (!insideCallTimeWindow(campaign.callTimeWindow, now)) return [];

      const available = campaign.maxConcurrency - campaign.activeSlotCount;
      if (available <= 0) return [];

      const contacts = await this.capacity.claimPendingContactsTx(tx, campaignId, available);
      const claims: Array<{ campaign: CampaignRow; contact: CampaignContactRow; slot: CampaignSlot }> = [];

      // Re-read as it goes, because each acquire increments the counter this loop is bounded by.
      let held = campaign.activeSlotCount;
      for (const candidate of contacts) {
        if (held >= campaign.maxConcurrency) break;
        const slot = await this.capacity.acquireTx(
          tx,
          { ...campaign, activeSlotCount: held },
          candidate.id,
          workerId,
          now,
        );
        if (!slot) break;
        held += 1;

        const [contact] = await tx.select().from(campaignContacts)
          .where(eq(campaignContacts.id, candidate.id)).limit(1);
        if (!contact) continue;
        claims.push({ campaign, contact, slot });
      }
      if (claims.length > 0) {
        this.logger.log({
          event: "campaign_contacts_claimed",
          component: "campaign_dispatch",
          campaignId,
          claimed: claims.length,
          workerId,
        });
      } else if (contacts.length > 0) {
        // Contacts were available and none could be taken: the campaign is at its limit. Worth
        // a signal, because "nothing is dialing" and "everything is dialing" look identical
        // from the outside otherwise.
        this.logger.log({
          event: "campaign_capacity_wait",
          component: "campaign_dispatch",
          campaignId,
          heldSlots: held,
          maxConcurrency: campaign.maxConcurrency,
        });
      }
      return claims;
    });
  }

  /**
   * Ask, then dial. Every exit releases the slot exactly once.
   */
  async progressClaim(
    claim: { campaign: CampaignRow; contact: CampaignContactRow; slot: CampaignSlot },
    workerId: string,
  ): Promise<"dispatched" | "skipped" | "predial_failed" | "failed" | "deferred"> {
    const { campaign, contact, slot } = claim;

    // A Campaign created before outbound dialing was refused must not retry a Call that can never
    // ring: the contact ends without a Call, with a reason the customer can read (production readiness R4).
    if (!this.calls.outboundPhoneAvailable()) {
      await this.terminalizeContact(campaign, contact, slot, "contact.skipped",
        "campaign.outbound-phone.unavailable", "outbound_phone_unavailable");
      return "skipped";
    }

    if (this.predial.isEnabled(campaign)) {
      const attempt = await this.predial.beginAttempt(campaign.orgId, contact.id);
      if (!attempt) {
        // The budget is spent. A question we may already have asked, whose answer we never
        // recorded, is exactly the ambiguity that must not become a phone call.
        await this.terminalizeContact(campaign, contact, slot, "contact.predial-failed",
          "campaign.predial.attempts-exhausted", "predial_failed");
        return "predial_failed";
      }

      const outcome = await this.predial.ask(campaign, contact, attempt.attemptId);
      await this.recordPredialOutcome(contact.id, outcome);

      if (outcome.decision === "ineligible") {
        await this.terminalizeContact(campaign, contact, slot, "contact.skipped",
          "campaign.predial.ineligible", "predial_ineligible");
        return "skipped";
      }
      if (outcome.decision === "failed") {
        // A retryable-looking failure still gets another attempt only while the budget allows;
        // the budget is what stops an outage becoming an unbounded retry loop against a
        // customer's server. Either way NO call is placed on an ambiguous answer.
        if (attempt.attempt < MAX_PREDIAL_ATTEMPTS && this.isRetryable(outcome.code)) {
          await this.releaseSlot(campaign, slot, "predial_failed");
          return "deferred";
        }
        await this.terminalizeContact(campaign, contact, slot, "contact.predial-failed",
          `campaign.predial.${outcome.code}`, "predial_failed");
        return "predial_failed";
      }
    }

    return this.admit(campaign, contact, slot, workerId);
  }

  /**
   * A failure that a second attempt could plausibly resolve.
   *
   * A refused destination or a malformed answer will be identical next time, so retrying only
   * multiplies requests against a server that has already given its answer. A timeout or a
   * transport error might not be.
   */
  private isRetryable(code: string): boolean {
    return code === "timeout" || code === "transport_error" || code === "dns_failure";
  }

  private async recordPredialOutcome(contactId: string, outcome: { decision: string; code?: string }): Promise<void> {
    await this.database.db.update(campaignContacts).set({
      predialDecision: outcome.decision as "eligible" | "ineligible" | "failed",
      predialFailureCode: outcome.code ?? null,
      predialDecidedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(campaignContacts.id, contactId));
  }

  /**
   * Create the Call. One transaction, and the only place a Campaign Contact ever gets one.
   */
  private async admit(
    campaign: CampaignRow,
    contact: CampaignContactRow,
    slot: CampaignSlot,
    workerId: string,
  ): Promise<"dispatched" | "failed" | "deferred"> {
    try {
      return await this.database.db.transaction(async (tx) => {
        // Contact first, then campaign. Cancel takes the campaign lock too, so whichever of the
        // two transactions goes second sees what the first committed.
        const [current] = await tx.select().from(campaignContacts)
          .where(eq(campaignContacts.id, contact.id)).limit(1).for("update");
        const [live] = await tx.select().from(campaigns)
          .where(eq(campaigns.id, campaign.id)).limit(1).for("update");
        const now = await databaseAuthorityNow(tx);

        if (!current || !live) return "failed";

        // Re-verified, not re-assumed. All three of these can have become false while the
        // pre-dial request was in flight, and this is the last moment they can be checked
        // before a real telephone rings.
        if (live.status !== "in-progress") {
          await this.capacity.releaseTx(tx, slot.leaseId, "campaign_cancelled", now);
          return "deferred";
        }
        if (live.dispatchDeadlineAt && live.dispatchDeadlineAt <= now) {
          await this.capacity.releaseTx(tx, slot.leaseId, "window_expired", now);
          return "deferred";
        }
        // The calling window can close while the pre-dial request is in flight. The contact
        // stays pending and is dialled when it reopens.
        if (!insideCallTimeWindow(live.callTimeWindow, now)) {
          await this.capacity.releaseTx(tx, slot.leaseId, "outside_call_time_window", now);
          return "deferred";
        }
        if (current.status !== "contact.pending") {
          await this.capacity.releaseTx(tx, slot.leaseId, "contact_not_eligible", now);
          return "deferred";
        }

        // Ordinary Call admission. The same function `POST /call` calls, with the same
        // arguments it would build -- there is no campaign-shaped Call path to drift from it.
        const admitted = await this.calls.admitTx(
          tx,
          live.orgId,
          {
            ...(live.targetKind === "squad"
              ? { squadId: live.squadId! }
              : { assistantId: live.assistantId! }),
            phoneNumberId: current.phoneNumberId,
            customer: {
              number: current.number,
              numberE164CheckEnabled: current.numberE164CheckEnabled,
              ...(current.name ? { name: current.name } : {}),
              ...(current.email ? { email: current.email } : {}),
              ...(current.externalId ? { externalId: current.externalId } : {}),
            },
            /**
             * Campaign-level overrides deep-merged with this contact's, then handed over as an
             * ordinary Call input. The existing variable system does the rest.
             *
             * The cast is narrow and deliberate: both sides came out of jsonb columns that
             * `assertSafeJsonObject` validated on the way in and that are immutable afterwards,
             * so they really are JSON -- the merge helper is simply generic over
             * `Record<string, unknown>` because it does not depend on the Call domain's types.
             * Everything else in this object is checked properly, which is the point of not
             * casting the whole argument.
             */
            assistantOverrides: buildCallInputOverrides({
              targetKind: live.targetKind,
              campaignAssistantOverrides: live.assistantOverrides ?? {},
              campaignSquadOverrides: live.squadOverrides ?? {},
              contactAssistantOverrides: current.assistantOverrides ?? {},
              contactSquadOverrides: current.squadOverrides ?? {},
              contactName: current.name,
            }) as CreateCallInput["assistantOverrides"],
          },
          { principal: this.workerPrincipal(live.orgId), requestId: undefined },
          now,
        );

        const call = admitted.rows[0];
        if (!call) throw new Error("Call admission returned no row.");

        await this.capacity.bindTx(tx, slot.leaseId, call.id, now);

        const [updated] = await tx.update(campaignContacts).set({
          status: "contact.dispatched" as const,
          callId: call.id,
          dispatchedAt: now,
          updatedAt: now,
        }).where(and(
          eq(campaignContacts.id, contact.id),
          // The exactly-once guard, restated in SQL. Even if two workers somehow both reached
          // here for one contact, only the first UPDATE matches and the second aborts the
          // transaction that created its Call.
          eq(campaignContacts.status, "contact.pending"),
        )).returning({ id: campaignContacts.id });

        if (!updated) throw new Error(`Campaign contact ${contact.id} was no longer pending at dispatch.`);

        await emitPlatformEvent(tx, {
          orgId: live.orgId,
          type: "campaign.contact.dispatched",
          aggregateId: contact.id,
          payload: { campaignId: live.id, contactId: contact.id, callId: call.id, position: current.position },
          createdAt: now,
        });
        await this.campaignService.enqueueServerMessageTx(tx, live, "contact.dispatched", contact.id, {
          campaignId: live.id,
          contactId: contact.id,
          callId: call.id,
          status: "contact.dispatched",
        }, now);

        this.logger.log({
          event: "campaign_contact_dispatched",
          component: "campaign_dispatch",
          campaignId: live.id,
          contactId: contact.id,
          callId: call.id,
          workerId,
        });
        return "dispatched";
      });
    } catch (error) {
      // The transaction rolled back, so the Call, the binding and the contact update are all
      // gone together -- there is nothing half-done to compensate for. The slot rolled back
      // too only if it was acquired in THIS transaction, which it was not, so it is released
      // here and the contact stays pending for a later attempt.
      this.logger.error({
        event: "campaign_dispatch_failed",
        component: "campaign_dispatch",
        campaignId: campaign.id,
        contactId: contact.id,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: sanitizeDiagnosticMessage(
          error instanceof Error ? error.message : error,
          { fallback: "dispatch failed", limit: 300 },
        ),
      });
      await this.releaseSlot(campaign, slot, "dispatch_failed");
      return "failed";
    }
  }

  /**
   * The identity a Campaign-created Call is attributed to.
   *
   * `api_key` with no allowlist, because the campaign's OWN creation already enforced the
   * creator's Assistant restrictions: a restricted key could not have created a campaign
   * targeting an Assistant outside its allowlist, so re-applying the restriction here would
   * re-check a decision that was already made -- against a key that may since have been
   * deleted, which would strand a running campaign.
   */
  private workerPrincipal(orgId: string): Principal {
    return {
      orgId,
      authType: "apiKey",
      actorId: "campaign-worker",
      scopes: ["call:write"],
    } as Principal;
  }

  /**
   * Move a contact to a terminal status that has NO Call, and release its slot.
   *
   * Used only by the pre-dial paths, which is why the database's
   * `campaign_contacts_no_call_when_skipped_chk` can insist these statuses never carry a
   * `call_id`: by construction, no Call has been created when this runs.
   */
  private async terminalizeContact(
    campaign: CampaignRow,
    contact: CampaignContactRow,
    slot: CampaignSlot,
    status: Extract<CampaignContactStatus, "contact.skipped" | "contact.predial-failed">,
    endedReason: string,
    releaseReason: "predial_ineligible" | "predial_failed" | "outbound_phone_unavailable",
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await tx.select({ id: campaigns.id }).from(campaigns)
        .where(eq(campaigns.id, campaign.id)).limit(1).for("update");
      const now = await databaseAuthorityNow(tx);

      const [updated] = await tx.update(campaignContacts).set({
        status,
        terminalAt: now,
        endedReason,
        updatedAt: now,
      }).where(and(
        eq(campaignContacts.id, contact.id),
        eq(campaignContacts.status, "contact.pending"),
      )).returning({ id: campaignContacts.id });

      await this.capacity.releaseTx(tx, slot.leaseId, releaseReason, now);
      if (!updated) return;

      await emitPlatformEvent(tx, {
        orgId: campaign.orgId,
        type: status === "contact.skipped" ? "campaign.contact.skipped" : "campaign.contact.predial_failed",
        aggregateId: contact.id,
        payload: { campaignId: campaign.id, contactId: contact.id, endedReason },
        createdAt: now,
      });
      await this.campaignService.enqueueServerMessageTx(
        tx,
        campaign,
        status === "contact.skipped" ? "contact.skipped" : "contact.predial-failed",
        contact.id,
        { campaignId: campaign.id, contactId: contact.id, status, endedReason },
        now,
      );
    });
  }

  private async releaseSlot(
    campaign: CampaignRow,
    slot: CampaignSlot,
    reason: "predial_failed" | "dispatch_failed" | "worker_shutdown",
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await tx.select({ id: campaigns.id }).from(campaigns)
        .where(eq(campaigns.id, campaign.id)).limit(1).for("update");
      const now = await databaseAuthorityNow(tx);
      await this.capacity.releaseTx(tx, slot.leaseId, reason, now);
    });
  }

  /**
   * Whether this campaign still has slots and pending contacts, without claiming anything.
   *
   * Used by the worker to decide whether a campaign is worth another pass this tick.
   */
  async hasDispatchableWork(campaignId: string): Promise<boolean> {
    const [row] = await this.database.db.select({
      pending: sql<number>`count(*) FILTER (WHERE ${campaignContacts.status} = 'contact.pending')::int`,
    }).from(campaignContacts).where(eq(campaignContacts.campaignId, campaignId));
    if (!row || row.pending === 0) return false;

    const [campaign] = await this.database.db.select({
      maxConcurrency: campaigns.maxConcurrency,
      activeSlotCount: campaigns.activeSlotCount,
    }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
    return Boolean(campaign && campaign.activeSlotCount < campaign.maxConcurrency);
  }

  /** Diagnostics for tests and operators: how many slots this campaign is actually holding. */
  async activeSlots(campaignId: string): Promise<number> {
    const [row] = await this.database.db.select({ total: sql<number>`count(*)::int` })
      .from(campaignCapacityLeases)
      .where(and(
        eq(campaignCapacityLeases.campaignId, campaignId),
        sql`${campaignCapacityLeases.releasedAt} IS NULL`,
      ));
    return row?.total ?? 0;
  }
}
