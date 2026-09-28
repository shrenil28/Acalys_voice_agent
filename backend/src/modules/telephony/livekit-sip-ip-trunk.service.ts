import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { livekitSipIpTrunkOperationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { livekitSipBindings, livekitSipIpTrunks } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { LiveKitSipAdminFactory } from "./livekit-sip-admin.factory.js";
import { SipAdminAmbiguityError, type LiveKitSipAdminPort } from "./livekit-sip-admin.port.js";
import type { LiveKitSipRoomPort } from "./livekit-sip-room.port.js";
import {
  desiredIpTrunkSpec,
  sipObservationMismatches,
  sipSpecRevision,
  type LiveKitSipDesiredSpec,
  type SipAdmissionMode,
} from "./livekit-sip-spec.js";
import { telephonyProviderSpec } from "./providers/telephony-provider-specs.js";

type Row = typeof livekitSipIpTrunks.$inferSelect;
type Insert = typeof livekitSipIpTrunks.$inferInsert;
type Changes = { [Column in keyof Insert]?: Insert[Column] | SQL };

export type IpTrunkOutcome =
  | { readonly kind: "ready"; readonly ipTrunkId: string }
  | { readonly kind: "degraded"; readonly ipTrunkId: string; readonly code: string }
  | { readonly kind: "failed"; readonly ipTrunkId: string; readonly code: string }
  | { readonly kind: "retired"; readonly ipTrunkId: string }
  | { readonly kind: "absent" };

export type TrunkFirstTrunkContext = {
  readonly ipTrunkId: string;
  readonly sipBindingId: string;
  readonly trustKey: string;
  readonly ready: boolean;
  readonly remoteTrunkId: string | null;
  readonly remoteDispatchRuleId: string | null;
  /** Resolved on use: resolving the project can fail, and that is a deferral, not a refusal. */
  readonly rooms: () => Promise<LiveKitSipRoomPort>;
};

/** The trust key for a carrier's published signalling ranges. */
export function carrierTrustKey(provider: string): string {
  return `carrier:${provider}`;
}

/** The addresses a trust key names, or null when nothing publishes them. */
export function trustedAddresses(trustKey: string): readonly string[] | null {
  const carrier = /^carrier:([a-z][a-z0-9-]{0,31})$/.exec(trustKey)?.[1];
  const addresses = carrier ? telephonyProviderSpec(carrier)?.inboundSignalling?.addresses : undefined;
  return addresses && addresses.length > 0 ? addresses : null;
}

/** How calls under a trust key are admitted; see `SipAdmissionMode`. */
export function trustedAdmission(trustKey: string): SipAdmissionMode {
  const carrier = /^carrier:([a-z][a-z0-9-]{0,31})$/.exec(trustKey)?.[1];
  return (carrier ? telephonyProviderSpec(carrier)?.inboundSignalling?.admission : undefined) ?? "room_token";
}

/**
 * Converges LiveKit inbound trunks that trust a carrier by source address.
 *
 * Kept apart from the binding's own digest trunk so that nothing here can make a Twilio, Telnyx
 * or Plivo call unanswerable. Every pass observes first and writes nothing when converged; a
 * create whose response was lost is found by its ownership claim (the row's id) and adopted;
 * two owned objects are ambiguity, never a guess. `ready` is written only after reading back.
 */
@Injectable()
export class LiveKitSipIpTrunkService {
  constructor(
    private readonly database: Database,
    private readonly admins: LiveKitSipAdminFactory,
  ) {}

  /** The live address trunk for a binding and trust key, recorded locally if absent. */
  async ensure(sipBindingId: string, trustKey: string): Promise<{ ipTrunkId: string; created: boolean }> {
    const existing = await this.live(sipBindingId, trustKey);
    if (existing) return { ipTrunkId: existing.id, created: false };
    const id = newId("livekitSipIpTrunk");
    try {
      await this.database.db.insert(livekitSipIpTrunks).values({
        id, sipBindingId, trustKey, desiredRevision: sipSpecRevision(this.spec(id, trustKey)),
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "livekit_sip_ip_trunks_live_uidx")) {
        const winner = await this.live(sipBindingId, trustKey);
        if (winner) return { ipTrunkId: winner.id, created: false };
      }
      throw error;
    }
    return { ipTrunkId: id, created: true };
  }

  /** Whether calls from the trusted addresses can reach this binding's rooms right now. Local only. */
  async isReady(sipBindingId: string, trustKey: string): Promise<boolean> {
    const row = await this.live(sipBindingId, trustKey);
    if (!row || row.status !== "ready") return false;
    const expected = trustedAddresses(trustKey) ? sipSpecRevision(this.spec(row.id, trustKey)) : null;
    return expected !== null && row.observedRevision === expected;
  }

  /**
   * What trunk-first admission needs about one address trunk: whether it is ready now, the remote
   * trunk and rule a SIP participant must name to have come through it, and a room client for
   * its binding's exact project. Null when the row is missing or retired.
   */
  async trunkFirstContext(ipTrunkId: string): Promise<TrunkFirstTrunkContext | null> {
    const row = await this.read(ipTrunkId);
    if (!row || row.retiredAt) return null;
    const [binding] = await this.database.db.select().from(livekitSipBindings)
      .where(eq(livekitSipBindings.id, row.sipBindingId)).limit(1);
    if (!binding) return null;
    return {
      ipTrunkId: row.id,
      sipBindingId: row.sipBindingId,
      trustKey: row.trustKey,
      ready: await this.isReady(row.sipBindingId, row.trustKey),
      remoteTrunkId: row.remoteTrunkId,
      remoteDispatchRuleId: row.remoteDispatchRuleId,
      rooms: () => this.admins.roomsForBinding(binding),
    };
  }

  async apply(ipTrunkId: string): Promise<IpTrunkOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [livekitSipIpTrunkOperationKey(ipTrunkId)]);
      const row = await this.read(ipTrunkId);
      if (!row || row.retiredAt) return { kind: "absent" as const };
      return this.applyLocked(row);
    });
  }

  /** Remove the trunk and its rule, confirmed absent, then mark the row retired. */
  async retire(ipTrunkId: string): Promise<IpTrunkOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [livekitSipIpTrunkOperationKey(ipTrunkId)]);
      const row = await this.read(ipTrunkId);
      if (!row || row.retiredAt) return { kind: "absent" as const };
      try {
        const admin = await this.admin(row);
        const observation = await admin.observe(row.id);
        if (observation.dispatchRule) await admin.deleteDispatchRule(observation.dispatchRule.id);
        if (observation.trunk) await admin.deleteInboundTrunk(observation.trunk.id);
        const after = await admin.observe(row.id);
        if (after.trunk || after.dispatchRule) return this.fail(row.id, "ip_trunk_teardown_incomplete");
        await this.update(row.id, { status: "retired", retiredAt: sql`clock_timestamp()`, failureCode: null });
        return { kind: "retired" as const, ipTrunkId: row.id };
      } catch (error) {
        return this.fail(row.id, error instanceof SipAdminAmbiguityError ? "ip_trunk_ambiguous" : "ip_trunk_unavailable");
      }
    });
  }

  async claimForReconciliation(limit: number, staleAfterMs: number): Promise<string[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE livekit_sip_ip_trunks SET last_reconciled_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM livekit_sip_ip_trunks
          WHERE retired_at IS NULL
            AND (last_reconciled_at IS NULL
                 OR last_reconciled_at < clock_timestamp() - make_interval(secs => ${staleAfterMs / 1000}))
          ORDER BY last_reconciled_at ASC NULLS FIRST
          LIMIT ${Math.max(1, Math.min(100, limit))}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id`);
    return (rows as unknown as Array<{ id: string }>).map((row) => row.id);
  }

  private async applyLocked(row: Row): Promise<IpTrunkOutcome> {
    if (!trustedAddresses(row.trustKey)) return this.fail(row.id, "ip_trunk_trust_unknown");
    const spec = this.spec(row.id, row.trustKey);
    const revision = sipSpecRevision(spec);
    if (revision !== row.desiredRevision) await this.update(row.id, { desiredRevision: revision });
    try {
      const admin = await this.admin(row);
      let observation = await admin.observe(row.id);
      let mismatches = sipObservationMismatches(spec, observation, row.id);
      if (mismatches.length === 0 && row.status === "ready" && row.observedRevision === revision) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", ipTrunkId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      if (!observation.trunk) {
        const { trunkId } = await admin.createInboundTrunk(spec, "");
        await this.update(row.id, { remoteTrunkId: trunkId });
        observation = await admin.observe(row.id);
      }
      const trunk = observation.trunk;
      if (!trunk) return this.fail(row.id, "ip_trunk_not_observable");
      if (mismatches.some((code) => code.startsWith("trunk_") && code !== "trunk_absent")) {
        await admin.updateInboundTrunk(trunk.id, spec, "");
      }
      mismatches = sipObservationMismatches(spec, await admin.observe(row.id), row.id);
      if (mismatches.some((code) => code.startsWith("rule_"))) {
        // A rule on the wrong shape or scope is replaced, never patched into a guess.
        const current = (await admin.observe(row.id)).dispatchRule;
        if (current) await admin.deleteDispatchRule(current.id);
        const { dispatchRuleId } = await admin.createDispatchRule(spec, trunk.id);
        await this.update(row.id, { remoteDispatchRuleId: dispatchRuleId });
      }

      observation = await admin.observe(row.id);
      mismatches = sipObservationMismatches(spec, observation, row.id);
      if (mismatches.length > 0) {
        const code = `drift:${mismatches[0]}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", ipTrunkId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        remoteTrunkId: observation.trunk!.id,
        remoteDispatchRuleId: observation.dispatchRule!.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", ipTrunkId: row.id };
    } catch (error) {
      return this.fail(row.id, error instanceof SipAdminAmbiguityError ? "ip_trunk_ambiguous" : "ip_trunk_unavailable");
    }
  }

  private spec(ipTrunkId: string, trustKey: string): LiveKitSipDesiredSpec {
    const config = env();
    return desiredIpTrunkSpec({
      ipTrunkId,
      allowedAddresses: trustedAddresses(trustKey) ?? [],
      agentName: config.RUNTIME_AGENT_NAME,
      agentDeployment: config.RUNTIME_AGENT_DEPLOYMENT,
      admission: trustedAdmission(trustKey),
    });
  }

  private async admin(row: Row): Promise<LiveKitSipAdminPort> {
    const [binding] = await this.database.db.select().from(livekitSipBindings)
      .where(eq(livekitSipBindings.id, row.sipBindingId)).limit(1);
    if (!binding) throw new Error("The SIP binding behind this address trunk is gone.");
    return this.admins.forBinding(binding);
  }

  private async live(sipBindingId: string, trustKey: string): Promise<Row | undefined> {
    const [row] = await this.database.db.select().from(livekitSipIpTrunks).where(and(
      eq(livekitSipIpTrunks.sipBindingId, sipBindingId),
      eq(livekitSipIpTrunks.trustKey, trustKey),
      isNull(livekitSipIpTrunks.retiredAt),
    )).limit(1);
    return row;
  }

  private async read(ipTrunkId: string): Promise<Row | undefined> {
    const [row] = await this.database.db.select().from(livekitSipIpTrunks).where(eq(livekitSipIpTrunks.id, ipTrunkId)).limit(1);
    return row;
  }

  private async update(ipTrunkId: string, values: Changes): Promise<void> {
    await this.database.db.update(livekitSipIpTrunks).set({ ...values, updatedAt: sql`clock_timestamp()` })
      .where(eq(livekitSipIpTrunks.id, ipTrunkId));
  }

  private async fail(ipTrunkId: string, code: string): Promise<IpTrunkOutcome> {
    await this.update(ipTrunkId, { status: "failed", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
    return { kind: "failed", ipTrunkId, code };
  }
}
