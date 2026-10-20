import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { env } from "../../config/env.js";
import { DurableJobService, type DurableJobClaim } from "../durable-jobs/durable-job.service.js";
import { InboundCallbackService } from "../calls/inbound/inbound-callback.service.js";
import { InboundRuntimeBridgeService } from "../calls/inbound/inbound-runtime-bridge.service.js";
import { CarrierEventLedgerService } from "../calls/inbound/carrier-event-ledger.service.js";
import { CarrierWebhookNonceService } from "../calls/inbound/carrier-webhook-nonce.service.js";
import { CarrierCallFactsService } from "./carrier-call-facts.service.js";
import {
  TELEPHONY_NUMBER_PROVISION_JOB_KIND, TelephonyProvisioningService,
} from "./telephony-provisioning.service.js";
import {
  TELEPHONY_NUMBER_DEPROVISION_JOB_KIND,
  TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND,
  TELEPHONY_OUTBOUND_TRUNK_DEPROVISION_JOB_KIND,
  TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND,
  TELEPHONY_CARRIER_APPLICATION_APPLY_JOB_KIND,
  TELEPHONY_CARRIER_APPLICATION_DEPROVISION_JOB_KIND,
} from "./telephony-jobs.js";
import { CarrierApplicationService } from "./carrier-application/carrier-application.service.js";
import { TelnyxCallControlService } from "./telnyx-call-control.service.js";
import { LiveKitSipIpTrunkService } from "./livekit-sip-ip-trunk.service.js";
import { ApiError } from "../../common/errors/api-error.js";
import { OutboundTrunkBindingService } from "./outbound/outbound-trunk-binding.service.js";
import { TelephonyDeprovisioningService } from "./telephony-deprovisioning.service.js";
import { PhoneNumberLifecycleRelayService } from "./phone-number-lifecycle-relay.service.js";
import { Database } from "../../common/db/database.js";
import { LiveKitProjectResolver } from "../runtime/livekit-project-resolver.service.js";
import { CallTransferService } from "./transfer/call-transfer.service.js";
import { purgeSmsBodies } from "../messaging/sms-retention.js";
import { SmsDeliveryService } from "../messaging/sms-delivery.service.js";
import { collectSmsPrices } from "../messaging/sms-pricing.js";
import { reconcileSmsStatuses } from "../messaging/sms-status-reconciliation.js";
import { SmsProviderRegistry } from "../messaging/sms-provider-registry.js";
import { UsMessagingReconciliationService } from "../messaging/compliance/us/us-reconciliation.service.js";
import { MessagingProviderBindingService } from "../messaging/messaging-provider-binding.service.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { callTransfers, inboundCallAdmissions, phoneNumbers, runtimeSessions } from "../../common/db/schema.js";

/**
 * The process that keeps telephony configuration true.
 *
 * Three responsibilities, all of them things that must survive a restart and none of which may
 * happen on the ringing path:
 *
 * 1. Provisioning a number, as a durable job, so a customer's save does not wait on two
 *    providers and does not fail when one of them is slow.
 * 2. Re-observing SIP bindings, so remote drift -- a trunk edited in LiveKit's console, a
 *    dispatch rule deleted -- is discovered by us rather than by a caller.
 * 3. Settling admissions the carrier never came back about, and calls that were answered and
 *    then never bridged.
 * 4. Purging carrier ledger events and callback nonces past their retention.
 * 5. Reading ended phone Calls' carrier records: final duration, answered-by and price.
 * 6. Relaying phone-number lifecycle transitions into the outbox and the audit log.
 *
 * ## Why none of this is a `setInterval` in the API
 *
 * A timer in the API process runs on every replica at once and disappears when one restarts.
 * The provisioning work rides the durable job engine, which leases and dead-letters. The two
 * sweeps CLAIM their work in SQL -- `FOR UPDATE SKIP LOCKED` for bindings, a state-scoped
 * update for admissions -- so running this on ten replicas does each piece of work once.
 */
@Injectable()
export class TelephonyMaintenanceConsumer implements OnModuleDestroy {
  private readonly logger = new Logger(TelephonyMaintenanceConsumer.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  /** Ticks that threw since the last one that completed; what readiness reads (production readiness R8). */
  private consecutiveFailures = 0;
  /**
   * The transfer path the no-worker fallback uses. Its own instance, not the runtime's: this
   * process does not load the runtime module, and the service is stateless over the database and
   * the LiveKit project resolver this module already provides. Replaceable in tests.
   */
  fallbackTransfers: CallTransferService;
  constructor(
    private readonly jobs: DurableJobService,
    private readonly provisioning: TelephonyProvisioningService,
    private readonly deprovisioning: TelephonyDeprovisioningService,
    private readonly callbacks: InboundCallbackService,
    private readonly bridge: InboundRuntimeBridgeService,
    private readonly outbound: OutboundTrunkBindingService,
    private readonly carrierEvents: CarrierEventLedgerService,
    private readonly carrierNonces: CarrierWebhookNonceService,
    private readonly carrierFacts: CarrierCallFactsService,
    private readonly applications: CarrierApplicationService,
    private readonly telnyx: TelnyxCallControlService,
    private readonly ipTrunks: LiveKitSipIpTrunkService,
    private readonly lifecycle: PhoneNumberLifecycleRelayService,
    private readonly database: Database,
    projects: LiveKitProjectResolver,
    private readonly carrierCredentials: TelephonyCarrierCredentialResolver,
    /** SMS providers, for each message's price lookup through its own adapter. */
    private readonly smsProviders: SmsProviderRegistry,
    /** US messaging registrations, kept in step with the provider (SMS phase 3A). */
    private readonly usRegistrations: UsMessagingReconciliationService,
    /** Messaging bindings and each sender's inbound route (SMS phase 3B). */
    private readonly messagingRoutes: MessagingProviderBindingService,
    /** Delivery reports, applied the same way the webhook routes apply them (SMS phase 4B). */
    private readonly smsDelivery: SmsDeliveryService,
  ) {
    this.fallbackTransfers = new CallTransferService(database, projects);
  }

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    this.stopped = false;
    this.consecutiveFailures = 0;
    this.scheduleNext(workerId, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Whether this worker can do its job now: not stopped, and recent ticks not all failing. */
  healthSnapshot(): { stopped: boolean; consecutiveFailures: number } {
    return { stopped: this.stopped, consecutiveFailures: this.consecutiveFailures };
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    // Self-scheduling, so a slow provider round trip cannot make two ticks overlap on one
    // instance. Deliberately not unref'd: this timer is what keeps the worker process alive.
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .then(() => { this.consecutiveFailures = 0; })
        .catch((error) => {
          this.consecutiveFailures += 1;
          this.logger.error({
          event: "telephony_worker_tick_failed",
          component: "telephony_maintenance_consumer",
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: sanitizeDiagnosticMessage(
            error instanceof Error ? error.message : error,
            { fallback: "worker tick failed", limit: 300 },
          ),
          consecutiveFailures: this.consecutiveFailures,
          });
        })
        .finally(() => this.scheduleNext(workerId, env().TELEPHONY_WORKER_POLL_INTERVAL_MS));
    }, delayMs);
  }

  async runOnce(workerId: string): Promise<void> {
    const config = env();
    await this.jobs.recoverExpired({ limit: 50 });
    await this.consumeProvisioning(workerId);
    await this.consumeDeprovisioning(workerId);
    await this.reconcileBindings(config.TELEPHONY_SIP_RECONCILE_INTERVAL_MS);
    await this.consumeOutboundTrunk(workerId, TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND);
    await this.consumeOutboundTrunk(workerId, TELEPHONY_OUTBOUND_TRUNK_DEPROVISION_JOB_KIND);
    await this.consumeOutboundTrunkEnsure(workerId);
    await this.reconcileOutboundTrunks(config.TELEPHONY_SIP_RECONCILE_INTERVAL_MS);
    await this.consumeCarrierApplication(workerId, TELEPHONY_CARRIER_APPLICATION_APPLY_JOB_KIND);
    await this.consumeCarrierApplication(workerId, TELEPHONY_CARRIER_APPLICATION_DEPROVISION_JOB_KIND);
    await this.reconcileCarrierApplications(config.TELEPHONY_SIP_RECONCILE_INTERVAL_MS);
    await this.telnyx.resendPendingAnswers();
    await this.reconcileIpTrunks(config.TELEPHONY_SIP_RECONCILE_INTERVAL_MS);
    await this.settleUnanswered(config.TELEPHONY_ANSWER_SETTLE_TIMEOUT_SECONDS);
    await this.fallbackWorkerless(config.TELEPHONY_FALLBACK_NO_WORKER_SECONDS);
    await this.settleUnbridged(config.TELEPHONY_BRIDGE_SETTLE_TIMEOUT_SECONDS);
    await this.purgeCarrierEvents();
    await this.collectCarrierFacts();
    await this.relayLifecycle();
    await this.purgeSmsBodies(config.SMS_BODY_RETENTION_DAYS);
    await this.priceSms();
    await this.reconcileSmsStatuses();
    await this.reconcileUsRegistrations();
    await this.convergeMessagingRoutes();
  }

  /** Messaging bindings and senders' inbound routes that are unconfirmed or due a read-back. */
  private async convergeMessagingRoutes(): Promise<void> {
    const swept = await this.messagingRoutes.sweep();
    if (swept.bindings + swept.endpoints + swept.failed > 0) {
      this.logger.log({ event: "messaging_routes_converged", component: "telephony_maintenance_consumer", ...swept });
    }
  }

  /** Due US registrations and lost registration operations, a bounded batch per tick. */
  private async reconcileUsRegistrations(): Promise<void> {
    const swept = await this.usRegistrations.sweep();
    if (swept.registrations + swept.operations + swept.failed > 0) {
      this.logger.log({ event: "us_registrations_reconciled", component: "telephony_maintenance_consumer", ...swept });
    }
  }

  /** Overdue delivery reports, from the provider's own record of each text (SMS phase 4B). */
  private async reconcileSmsStatuses(): Promise<void> {
    const swept = await reconcileSmsStatuses(this.database.db, this.carrierCredentials, this.smsProviders, this.smsDelivery);
    if (swept.checked > 0) {
      this.logger.log({ event: "sms_statuses_reconciled", component: "telephony_maintenance_consumer", ...swept });
    }
  }

  /** What settled texts cost, from Twilio's own record. */
  private async priceSms(): Promise<void> {
    const swept = await collectSmsPrices(this.database.db, this.carrierCredentials, this.smsProviders);
    if (swept.priced + swept.unavailable > 0) {
      this.logger.log({ event: "sms_prices_collected", component: "telephony_maintenance_consumer", ...swept });
    }
  }

  /** SMS bodies past retention are cleared; the rows (state, numbers, codes) stay. */
  private async purgeSmsBodies(retentionDays: number): Promise<void> {
    const purged = await purgeSmsBodies(this.database.db, retentionDays);
    if (purged > 0) {
      this.logger.log({ event: "sms_bodies_purged", component: "telephony_maintenance_consumer", purged });
    }
  }

  /** Drains every pending transition, a bounded batch at a time, so a burst never lags a tick behind. */
  private async relayLifecycle(): Promise<void> {
    let relayed = 0;
    for (let batch = 0; batch < 10; batch += 1) {
      const count = await this.lifecycle.relay(200);
      relayed += count;
      if (count < 200) break;
    }
    if (relayed > 0) {
      this.logger.log({ event: "phone_number_lifecycle_relayed", component: "telephony_maintenance_consumer", relayed });
    }
  }

  private async collectCarrierFacts(): Promise<void> {
    const swept = await this.carrierFacts.sweep(50);
    if (swept.seeded + swept.looked > 0) {
      this.logger.log({ event: "carrier_call_facts_swept", component: "telephony_maintenance_consumer", ...swept });
    }
  }

  /** A bounded batch per tick; `SKIP LOCKED` keeps replicas from deleting the same rows. */
  private async purgeCarrierEvents(): Promise<void> {
    const purged = await this.carrierEvents.purgeExpired(1_000);
    if (purged > 0) {
      this.logger.log({ event: "carrier_events_purged", component: "telephony_maintenance_consumer", purged });
    }
    const nonces = await this.carrierNonces.purgeExpired(1_000);
    if (nonces > 0) {
      this.logger.log({ event: "carrier_nonces_purged", component: "telephony_maintenance_consumer", purged: nonces });
    }
  }

  private async consumeProvisioning(workerId: string): Promise<void> {
    const claim = await this.jobs.claimNext(TELEPHONY_NUMBER_PROVISION_JOB_KIND, workerId, {
      // Long enough for two provider round trips and their retries; the lease is what returns
      // the job if this worker dies mid-provision.
      leaseMs: 120_000,
    });
    if (!claim) return;
    try {
      await this.runProvisioning(claim);
    } catch (error) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: true,
      }).catch(() => {});
    }
  }

  private async runProvisioning(claim: DurableJobClaim): Promise<void> {
    const phoneNumberId = typeof claim.payload.phoneNumberId === "string"
      ? claim.payload.phoneNumberId
      : null;
    if (!phoneNumberId) {
      // A malformed payload cannot become well-formed on retry.
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "invalid_payload",
        message: "Telephony provisioning payload has no phoneNumberId.",
        retryable: false,
      });
      return;
    }

    const outcome = await this.provisioning.provisionNumber(claim.orgId, phoneNumberId);
    if (outcome.ready) {
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, {
        sip: outcome.sip, carrier: outcome.carrier,
      });
      return;
    }
    /**
     * A number that is not ready is a FAILED job, not a quiet success.
     *
     * The alternative -- succeeding and leaving the state on the row -- makes the queue look
     * healthy while numbers sit unprovisioned. Reporting failure gives the state a bounded
     * retry and, when it cannot be reached, a dead-letter row an operator can find. The
     * outcome decides retryability: a credential without permission is not retried, because
     * the next identical attempt is refused identically.
     */
    await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
      code: outcome.code ?? `telephony_not_ready:${outcome.sip}:${outcome.carrier}`,
      message: `sip=${outcome.sip} carrier=${outcome.carrier}`,
      retryable: outcome.retryable,
    });
  }

  private async consumeDeprovisioning(workerId: string): Promise<void> {
    const claim = await this.jobs.claimNext(TELEPHONY_NUMBER_DEPROVISION_JOB_KIND, workerId, {
      leaseMs: 120_000,
    });
    if (!claim) return;
    try {
      await this.runDeprovisioning(claim);
    } catch (error) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: true,
      }).catch(() => {});
    }
  }

  private async runDeprovisioning(claim: DurableJobClaim): Promise<void> {
    const phoneNumberId = typeof claim.payload.phoneNumberId === "string"
      ? claim.payload.phoneNumberId
      : null;
    if (!phoneNumberId) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "invalid_payload",
        message: "Telephony deprovisioning payload has no phoneNumberId.",
        retryable: false,
      });
      return;
    }
    const outcome = await this.deprovisioning.deprovisionNumber(claim.orgId, phoneNumberId);
    if (outcome.kind === "complete") {
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, { sip: outcome.sip });
      return;
    }
    await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
      code: outcome.code,
      message: outcome.code,
      retryable: outcome.kind === "retry",
    });
  }

  /**
   * Apply and deprovision jobs share one handler: the binding's own state decides which pass
   * runs, so a deprovision requested after an apply was queued is never undone by it.
   */
  private async consumeOutboundTrunk(workerId: string, kind: string): Promise<void> {
    const claim = await this.jobs.claimNext(kind, workerId, { leaseMs: 180_000 });
    if (!claim) return;
    try {
      const bindingId = typeof claim.payload.bindingId === "string" ? claim.payload.bindingId : null;
      if (!bindingId) {
        await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: "invalid_payload", message: "Outbound trunk job payload has no bindingId.", retryable: false,
        });
        return;
      }
      const outcome = await this.outbound.apply(bindingId);
      if (outcome.kind === "failed") {
        await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: outcome.code, message: outcome.code, retryable: outcome.retryable,
        });
        return;
      }
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, {
        outcome: outcome.kind,
        ...(outcome.kind === "degraded" ? { code: outcome.code } : {}),
      });
    } catch (error) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: true,
      }).catch(() => {});
    }
  }

  /** A Call needed an outbound path that did not exist yet; create it, then apply it. */
  private async consumeOutboundTrunkEnsure(workerId: string): Promise<void> {
    const claim = await this.jobs.claimNext(TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND, workerId, { leaseMs: 60_000 });
    if (!claim) return;
    try {
      const accountId = typeof claim.payload.accountId === "string" ? claim.payload.accountId : null;
      if (!accountId) {
        await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: "invalid_payload", message: "Outbound trunk ensure payload has no accountId.", retryable: false,
        });
        return;
      }
      const { bindingId } = await this.outbound.ensureForAccount(claim.orgId, accountId);
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, { bindingId });
    } catch (error) {
      // A refusal (no caller number, provider unavailable, account gone) will not change on retry.
      const refusal = error instanceof ApiError && !error.retryable && error.statusCode < 500;
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: error instanceof ApiError ? error.code.toLowerCase() : "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: !refusal,
      }).catch(() => {});
    }
  }

  private async reconcileOutboundTrunks(staleAfterMs: number): Promise<void> {
    const bindingIds = await this.outbound.claimForReconciliation(5, staleAfterMs);
    for (const bindingId of bindingIds) {
      await this.outbound.apply(bindingId).catch((error) => this.logger.warn({
        event: "outbound_trunk_reconcile_failed",
        component: "telephony_maintenance_consumer",
        bindingId,
        errorName: error instanceof Error ? error.name : typeof error,
      }));
    }
  }

  /** Apply and deprovision share one handler: the row's own state decides which pass runs. */
  private async consumeCarrierApplication(workerId: string, kind: string): Promise<void> {
    const claim = await this.jobs.claimNext(kind, workerId, { leaseMs: 120_000 });
    if (!claim) return;
    try {
      const applicationId = typeof claim.payload.applicationId === "string" ? claim.payload.applicationId : null;
      if (!applicationId) {
        await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: "invalid_payload", message: "Carrier application job payload has no applicationId.", retryable: false,
        });
        return;
      }
      const outcome = await this.applications.apply(applicationId);
      if (outcome.kind === "failed") {
        await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: outcome.code, message: outcome.code, retryable: outcome.retryable,
        });
        return;
      }
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, {
        outcome: outcome.kind,
        ...(outcome.kind === "degraded" ? { code: outcome.code } : {}),
      });
    } catch (error) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: true,
      }).catch(() => {});
    }
  }

  /** Address-trusted LiveKit trunks drift like any other remote object; one failure never stops the rest. */
  private async reconcileIpTrunks(staleAfterMs: number): Promise<void> {
    for (const ipTrunkId of await this.ipTrunks.claimForReconciliation(5, staleAfterMs)) {
      await this.ipTrunks.apply(ipTrunkId).catch((error) => this.logger.warn({
        event: "ip_trunk_reconcile_failed",
        component: "telephony_maintenance_consumer",
        ipTrunkId,
        errorName: error instanceof Error ? error.name : typeof error,
      }));
    }
  }

  private async reconcileCarrierApplications(staleAfterMs: number): Promise<void> {
    const applicationIds = await this.applications.claimForReconciliation(5, staleAfterMs);
    for (const applicationId of applicationIds) {
      await this.applications.apply(applicationId).catch((error) => this.logger.warn({
        event: "carrier_application_reconcile_failed",
        component: "telephony_maintenance_consumer",
        applicationId,
        errorName: error instanceof Error ? error.name : typeof error,
      }));
    }
  }

  private async reconcileBindings(staleAfterMs: number): Promise<void> {
    const bindingIds = await this.provisioning.claimBindingsForReconciliation(5, staleAfterMs);
    for (const bindingId of bindingIds) {
      // One binding's failure must not stop the others: they are different projects, and a
      // customer's unreachable project is not a reason to stop observing everyone else's.
      await this.provisioning.reconcileBinding(bindingId).catch((error) => this.logger.warn({
        event: "sip_binding_reconcile_failed",
        component: "telephony_maintenance_consumer",
        bindingId,
        errorName: error instanceof Error ? error.name : typeof error,
      }));
    }
  }

  /**
   * Answered callers with no runtime worker in the room after `waitSeconds`, on a number with a
   * fallback: hand them to it rather than leave them in silence until the bridge settle timeout
   * (T7 slice 2b). Each is decided under the session's lock with `requireNoWorker`, so a worker
   * that attached a moment ago wins and is left to carry the call. A caller the carrier took is
   * then settled as never carried, which ends the Call and releases the room.
   */
  private async fallbackWorkerless(waitSeconds: number): Promise<void> {
    const candidates = await this.database.db.select({
      orgId: inboundCallAdmissions.orgId,
      callId: inboundCallAdmissions.callId,
    }).from(inboundCallAdmissions)
      .innerJoin(runtimeSessions, and(
        eq(runtimeSessions.orgId, inboundCallAdmissions.orgId),
        eq(runtimeSessions.callId, inboundCallAdmissions.callId),
      ))
      .innerJoin(phoneNumbers, and(
        eq(phoneNumbers.orgId, inboundCallAdmissions.orgId),
        eq(phoneNumbers.id, inboundCallAdmissions.phoneNumberId),
      ))
      .leftJoin(callTransfers, and(
        eq(callTransfers.callId, inboundCallAdmissions.callId),
        eq(callTransfers.source, "number_fallback"),
      ))
      .where(and(
        eq(inboundCallAdmissions.state, "answered"),
        sql`${inboundCallAdmissions.answeredAt} < clock_timestamp() - make_interval(secs => ${waitSeconds})`,
        eq(runtimeSessions.state, "provisioning"),
        sql`${phoneNumbers.fallbackDestination} <> ''`,
        isNull(phoneNumbers.deletedAt),
        isNull(callTransfers.id),
      ))
      .orderBy(asc(inboundCallAdmissions.answeredAt))
      .limit(20);

    let referred = 0;
    for (const candidate of candidates) {
      if (!candidate.orgId || !candidate.callId) continue;
      const outcome = await this.fallbackTransfers.transferToNumberFallback({
        orgId: candidate.orgId, callId: candidate.callId, requireNoWorker: true,
      }).catch(() => null);
      if (!outcome || outcome.kind === "skipped") continue;
      // Taken or not, nothing will carry this caller now: end the Call and release the room.
      await this.bridge.markProvisioningFailed(
        candidate.orgId,
        candidate.callId,
        outcome.kind === "referred" ? "no_worker_fallback_transferred" : "no_worker_fallback_failed",
        outcome.kind === "referred"
          ? "No runtime worker arrived; the caller was transferred to the number's fallback."
          : "No runtime worker arrived, and the number's fallback could not take the caller.",
      ).catch(() => undefined);
      if (outcome.kind === "referred") referred += 1;
    }
    if (candidates.length > 0) {
      this.logger.log({
        event: "inbound_no_worker_fallback",
        component: "telephony_maintenance_consumer",
        considered: candidates.length,
        referred,
      });
    }
  }

  /**
   * Calls the carrier connected and nothing ever carried.
   *
   * A worker that dies between being dispatched and reporting leaves a row nothing else will
   * move, and left alone it is indistinguishable from a call still being brought up -- which
   * is precisely the failure an operator most needs to be able to see.
   */
  private async settleUnbridged(timeoutSeconds: number): Promise<void> {
    const olderThan = new Date(Date.now() - (timeoutSeconds * 1_000));
    const settled = await this.bridge.expireUnbridged(olderThan, 100);
    if (settled > 0) {
      this.logger.log({
        event: "inbound_bridges_expired",
        component: "telephony_maintenance_consumer",
        settled,
      });
    }
  }

  private async settleUnanswered(timeoutSeconds: number): Promise<void> {
    const olderThan = new Date(Date.now() - (timeoutSeconds * 1_000));
    const settled = await this.callbacks.expireUnsettled(olderThan, 100);
    if (settled > 0) {
      this.logger.log({
        event: "inbound_admissions_expired",
        component: "telephony_maintenance_consumer",
        settled,
      });
    }
  }
}
