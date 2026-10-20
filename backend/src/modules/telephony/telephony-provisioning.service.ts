import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { livekitSipBindings, phoneNumbers } from "../../common/db/schema.js";
import { lockTextKeys, phoneNumberTelephonyOperationKey } from "../../common/db/advisory-lock.js";
import { ApiError } from "../../common/errors/api-error.js";
import { LiveKitProjectResolver } from "../runtime/livekit-project-resolver.service.js";
import { isIndianNumber, violatesIndiaMediaAnchoring } from "../runtime/livekit-project.js";
import { DurableJobService } from "../durable-jobs/durable-job.service.js";
import { CarrierNumberProvisioningService } from "./carrier-number-provisioning.service.js";
import { LiveKitSipBindingService } from "./livekit-sip-binding.service.js";
import { carrierTrustKey, LiveKitSipIpTrunkService, pbxTrustKey } from "./livekit-sip-ip-trunk.service.js";
import { telephonyProviderSpec } from "./providers/telephony-provider-specs.js";
import { TELEPHONY_NUMBER_PROVISION_JOB_KIND } from "./telephony-jobs.js";

export { TELEPHONY_NUMBER_PROVISION_JOB_KIND } from "./telephony-jobs.js";

export type NumberProvisionOutcome = {
  readonly phoneNumberId: string;
  readonly sip: "ready" | "degraded" | "failed" | "absent";
  readonly carrier: "ready" | "pending" | "requires_setup" | "failed" | "unavailable" | "absent";
  /** True only when BOTH halves are ready. Nothing else may be reported as telephony-ready. */
  readonly ready: boolean;
  readonly code?: string;
  /** Whether another attempt could change the answer. */
  readonly retryable: boolean;
};

/**
 * Making one phone number able to take a call, on both sides at once.
 *
 * Readiness is a conjunction, and that is the property this service exists to hold. LiveKit
 * being ready means a call that arrives will be routed; the carrier being ready means one
 * arrives at all. Either alone is a number that does not work, and reporting either alone as
 * ready is how a customer is told their line is live while it silently is not.
 *
 * Both halves are convergent and both are read back, so a partial success is visible as a
 * partial success rather than being smoothed into a boolean.
 */
@Injectable()
export class TelephonyProvisioningService {
  constructor(
    private readonly database: Database,
    private readonly jobs: DurableJobService,
    private readonly bindings: LiveKitSipBindingService,
    private readonly carriers: CarrierNumberProvisioningService,
    private readonly ipTrunks: LiveKitSipIpTrunkService,
    private readonly projects: LiveKitProjectResolver,
  ) {}

  /**
   * Ask for a number to be made telephony-ready, without doing it here.
   *
   * Enqueued rather than executed inline because provisioning is several provider round trips,
   * and the request that triggers it is a customer saving configuration. They should not wait
   * on LiveKit and Twilio to finish, and their save should not fail because one of them did.
   */
  async requestProvisioning(orgId: string, phoneNumberId: string): Promise<{ jobId: string }> {
    return this.jobs.enqueue(orgId, TELEPHONY_NUMBER_PROVISION_JOB_KIND, { phoneNumberId }, {
      maxAttempts: 8,
    });
  }

  /**
   * Converge one number: its project's SIP binding first, then the carrier's record.
   *
   * SIP first on purpose. Pointing a carrier at a deployment that cannot route the call yet
   * would make the number reachable and broken at the same time -- the caller connects to a
   * trunk that does not exist. Getting the order wrong turns a not-yet-provisioned number into
   * a failing one.
   */
  async provisionNumber(orgId: string, phoneNumberId: string): Promise<NumberProvisionOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [phoneNumberTelephonyOperationKey(orgId, phoneNumberId)]);
      return this.provisionNumberLocked(orgId, phoneNumberId);
    });
  }

  private async provisionNumberLocked(orgId: string, phoneNumberId: string): Promise<NumberProvisionOutcome> {
    const [row] = await this.database.db.select({
      id: phoneNumbers.id,
      provider: phoneNumbers.provider,
      accountId: phoneNumbers.telephonyProviderAccountId,
      number: phoneNumbers.number,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!row) {
      return { phoneNumberId, sip: "absent", carrier: "absent", ready: false, retryable: false };
    }

    // Indian PSTN media must be handled in India. Refused before anything is built or pointed at
    // Acalys: a number provisioned onto a project outside India would be answered, then refused by
    // the carrier mid-call. The number says what to do, and is re-checked on the next pass.
    const refusal = await this.indiaAnchoringRefusal(orgId, phoneNumberId, row.number);
    if (refusal) return refusal;

    let bindingId: string;
    try {
      const ensured = await this.bindings.ensureForOrganization(orgId);
      bindingId = ensured.bindingId;
      const mapped = await this.database.db.update(phoneNumbers).set({
        telephonySipBindingId: bindingId,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(phoneNumbers.orgId, orgId),
        eq(phoneNumbers.id, phoneNumberId),
        isNull(phoneNumbers.deletedAt),
      )).returning({ id: phoneNumbers.id });
      if (mapped.length === 0) {
        if (ensured.created) await this.bindings.releaseIfUnused(bindingId);
        return { phoneNumberId, sip: "absent", carrier: "absent", ready: false, retryable: false };
      }
    } catch (error) {
      const code = error instanceof ApiError ? error.code.toLowerCase() : "sip_binding_unavailable";
      // A project that cannot be resolved, is not served, or has no known SIP endpoint. None
      // of those is fixed by trying again in a minute; they are fixed by an operator.
      return { phoneNumberId, sip: "failed", carrier: "absent", ready: false, code, retryable: false };
    }

    const applied = await this.bindings.apply(bindingId);
    if (applied.kind !== "ready") {
      return {
        phoneNumberId,
        sip: applied.kind === "absent" ? "absent" : applied.kind,
        carrier: "absent",
        ready: false,
        code: applied.kind === "failed"
          ? applied.code
          : applied.kind === "degraded" ? `sip_drift:${applied.mismatches[0]}` : "sip_binding_absent",
        // Drift and provider faults are worth another pass; an adopted-but-wrong shape is
        // repaired by the next one.
        retryable: applied.kind !== "absent",
      };
    }

    // A carrier that cannot present the binding's digest credential (Vobiz, Exotel) reaches the
    // rooms through a trunk that trusts its published addresses; a customer's PBX, through one
    // that trusts the addresses and digest its account declares. That trunk is part of the SIP
    // half: built and read back before anything is pointed at Acalys.
    const spec = telephonyProviderSpec(row.provider);
    const trustKey = spec?.routedByCustomer
      ? (row.accountId ? pbxTrustKey(row.accountId) : null)
      : spec?.inboundSignalling ? carrierTrustKey(row.provider) : null;
    if (spec?.routedByCustomer && !trustKey) {
      return { phoneNumberId, sip: "failed", carrier: "absent", ready: false, code: "pbx_account_required", retryable: false };
    }
    if (trustKey) {
      const { ipTrunkId } = await this.ipTrunks.ensure(bindingId, trustKey);
      const trusted = await this.ipTrunks.apply(ipTrunkId);
      if (trusted.kind !== "ready") {
        return {
          phoneNumberId,
          sip: trusted.kind === "degraded" ? "degraded" : "failed",
          carrier: "absent",
          ready: false,
          code: `sip_ip_trunk_${trusted.kind}${"code" in trusted ? `:${trusted.code}` : ""}`,
          retryable: trusted.kind === "degraded" || trusted.kind === "failed",
        };
      }
    }

    const carrier = await this.carriers.provision(orgId, phoneNumberId);
    return {
      phoneNumberId,
      sip: "ready",
      carrier: carrier.kind,
      ready: carrier.kind === "ready",
      ...(carrier.kind === "requires_setup" || carrier.kind === "failed" || carrier.kind === "pending"
        ? { code: carrier.code } : {}),
      // `requires_setup` needs a person, `failed` needs Acalys to change something; neither is
      // helped by a retry. An unreachable carrier is, and so is a carrier path still being built.
      retryable: carrier.kind === "unavailable" || carrier.kind === "pending",
    };
  }

  private async indiaAnchoringRefusal(orgId: string, phoneNumberId: string, number: string | null): Promise<NumberProvisionOutcome | null> {
    if (!isIndianNumber(number)) return null;
    let region;
    try {
      region = (await this.projects.forOrganization(orgId)).mediaRegion;
    } catch {
      // A project that cannot be resolved is the SIP half's own failure, reported by it.
      return null;
    }
    if (!violatesIndiaMediaAnchoring([number], region)) return null;
    await this.database.db.update(phoneNumbers).set({
      carrierProvisioningStatus: "requires_setup",
      carrierObservedRevision: null,
      carrierFailureCode: "media_region_not_india",
      carrierReconciledAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, phoneNumberId), isNull(phoneNumbers.deletedAt)));
    return { phoneNumberId, sip: "absent", carrier: "absent", ready: false, code: "media_region_not_india", retryable: false };
  }

  /**
   * Bindings due for a drift check, claimed so two replicas never take the same one.
   *
   * A claim rather than an advisory lock: the sweep spans provider calls, and a session-scoped
   * lock held across them is a lock held by whichever pooled connection happened to run the
   * statement. Stamping `last_reconciled_at` inside `FOR UPDATE SKIP LOCKED` distributes the
   * work with no shared state and no lock to leak.
   */
  async claimBindingsForReconciliation(limit: number, staleAfterMs: number): Promise<string[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE livekit_sip_bindings
         SET last_reconciled_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM livekit_sip_bindings
          WHERE (retired_at IS NULL OR status = 'delete_pending')
            AND (last_reconciled_at IS NULL
                 OR last_reconciled_at < clock_timestamp() - make_interval(secs => ${staleAfterMs / 1000}))
          ORDER BY last_reconciled_at ASC NULLS FIRST
          LIMIT ${Math.max(1, Math.min(100, limit))}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id
    `);
    return (rows as unknown as Array<{ id: string }>).map((row) => row.id);
  }

  /** Re-apply a live binding, or finish a retired binding's durable provider teardown. */
  async reconcileBinding(bindingId: string): Promise<void> {
    const [row] = await this.database.db.select({
      status: livekitSipBindings.status,
    }).from(livekitSipBindings).where(eq(livekitSipBindings.id, bindingId)).limit(1);
    if (!row) return;
    if (row.status === "delete_pending") {
      await this.bindings.releaseIfUnused(bindingId);
      return;
    }
    await this.bindings.apply(bindingId);
  }

}
