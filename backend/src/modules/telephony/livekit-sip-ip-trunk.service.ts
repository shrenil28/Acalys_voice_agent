import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { livekitSipIpTrunkOperationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { livekitSipBindings, livekitSipIpTrunks, telephonyProviderAccounts } from "../../common/db/schema.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { decryptTelephonyProviderAccount } from "../telephony-provider-accounts/telephony-provider-account-store.js";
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
import { asteriskCredentials, telephonyProviderSpec } from "./providers/telephony-provider-specs.js";

type Row = typeof livekitSipIpTrunks.$inferSelect;
type Trust = {
  readonly provider: string;
  readonly accountId: string | null;
  readonly addresses: readonly string[];
  readonly admission: SipAdmissionMode;
  readonly authUsername: string;
  /** Never persisted or logged; reaches only LiveKit. */
  readonly authPassword: string;
  readonly secretGeneration: number;
};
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
  /** The provider whose calls this trunk carries: a carrier, or `asterisk` for a customer's PBX. */
  readonly provider: string;
  /** For a customer's PBX: the one account whose registrations its calls may reach. */
  readonly accountId: string | null;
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

/** The trust key for a customer's own PBX: its declared addresses and digest, from the account. */
export function pbxTrustKey(accountId: string): string {
  return `pbx:${accountId}`;
}

/** The account a PBX trust key names, or null for any other key. */
export function pbxTrustAccountId(trustKey: string): string | null {
  return /^pbx:([a-z0-9_]{1,64})$/.exec(trustKey)?.[1] ?? null;
}

/** How calls under a trust key are admitted; see `SipAdmissionMode`. */
export function trustedAdmission(trustKey: string): SipAdmissionMode {
  // A PBX sends every call to one place, like Exotel: admitted from what LiveKit placed.
  if (pbxTrustAccountId(trustKey)) return "trunk_first";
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
    private readonly encryption: EncryptionService,
  ) {}

  /** The live address trunk for a binding and trust key, recorded locally if absent. */
  async ensure(sipBindingId: string, trustKey: string): Promise<{ ipTrunkId: string; created: boolean }> {
    const existing = await this.live(sipBindingId, trustKey);
    if (existing) return { ipTrunkId: existing.id, created: false };
    const id = newId("livekitSipIpTrunk");
    const trust = await this.trust(trustKey);
    try {
      await this.database.db.insert(livekitSipIpTrunks).values({
        id, sipBindingId, trustKey, desiredRevision: trust ? sipSpecRevision(this.spec(id, trust)) : "unresolved",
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
    const trust = await this.trust(trustKey);
    return trust !== null && row.observedRevision === sipSpecRevision(this.spec(row.id, trust));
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
    const trust = await this.trust(row.trustKey);
    if (!trust) return null;
    return {
      provider: trust.provider,
      accountId: trust.accountId,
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
    const trust = await this.trust(row.trustKey);
    if (!trust) return this.fail(row.id, "ip_trunk_trust_unknown");
    const spec = this.spec(row.id, trust);
    const revision = sipSpecRevision(spec);
    // A new revision is no longer ready -- the evidence rule requires `observed = desired` -- until
    // this pass writes it and reads it back. Moving the status with it keeps the row truthful.
    if (revision !== row.desiredRevision) {
      await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
    }
    try {
      const admin = await this.admin(row);
      let observation = await admin.observe(row.id);
      let mismatches = sipObservationMismatches(spec, observation, row.id);
      if (mismatches.length === 0 && row.status === "ready" && row.observedRevision === revision) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", ipTrunkId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      let created = false;
      if (!observation.trunk) {
        const { trunkId } = await admin.createInboundTrunk(spec, trust.authPassword);
        await this.update(row.id, { remoteTrunkId: trunkId });
        observation = await admin.observe(row.id);
        created = true;
      }
      const trunk = observation.trunk;
      if (!trunk) return this.fail(row.id, "ip_trunk_not_observable");
      // A PBX trunk's password cannot be read back, so a revision LiveKit has not been observed to
      // hold -- a rotated password, above all -- is written whether or not a field looks wrong.
      if (!created && (mismatches.some((code) => code.startsWith("trunk_") && code !== "trunk_absent")
        || row.observedRevision !== revision)) {
        await admin.updateInboundTrunk(trunk.id, spec, trust.authPassword);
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

  private spec(ipTrunkId: string, trust: Trust): LiveKitSipDesiredSpec {
    const config = env();
    return desiredIpTrunkSpec({
      ipTrunkId,
      allowedAddresses: trust.addresses,
      agentName: config.RUNTIME_AGENT_NAME,
      agentDeployment: config.RUNTIME_AGENT_DEPLOYMENT,
      admission: trust.admission,
      authUsername: trust.authUsername,
      secretGeneration: trust.secretGeneration,
    });
  }

  /**
   * Whom a trust key trusts, and how.
   *
   * A carrier key: its published addresses, by address alone. A PBX key: the account's declared
   * addresses AND its inbound digest, decrypted here and handed only to LiveKit; its secret
   * version stands in for the password in the revision. An account that is gone, deleted, of
   * another provider or undecryptable trusts nobody.
   */
  private async trust(trustKey: string): Promise<Trust | null> {
    const accountId = pbxTrustAccountId(trustKey);
    if (accountId) {
      const [account] = await this.database.db.select().from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.id, accountId),
        eq(telephonyProviderAccounts.providerKey, "asterisk"),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1);
      if (!account) return null;
      let credentials;
      try {
        credentials = asteriskCredentials(decryptTelephonyProviderAccount(this.encryption, account));
      } catch {
        return null;
      }
      return {
        provider: "asterisk",
        accountId,
        addresses: credentials.signallingAddresses,
        admission: "trunk_first",
        authUsername: credentials.inboundUsername,
        authPassword: credentials.inboundPassword,
        secretGeneration: account.secretVersion,
      };
    }
    const carrier = /^carrier:([a-z][a-z0-9-]{0,31})$/.exec(trustKey)?.[1];
    const addresses = trustedAddresses(trustKey);
    if (!carrier || !addresses) return null;
    return {
      provider: carrier, accountId: null, addresses, admission: trustedAdmission(trustKey),
      authUsername: "", authPassword: "", secretGeneration: 1,
    };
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
