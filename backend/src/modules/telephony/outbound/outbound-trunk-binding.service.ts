import { createHash } from "node:crypto";
import { AsteriskCredentialValidationAdapter } from "../providers/asterisk/asterisk-credential-validation.adapter.js";
import type { AsteriskCredentials } from "../providers/asterisk/asterisk-credentials.js";
import { vonageTrunkTarget } from "../providers/vonage/vonage-credentials.js";
import type { CarrierCredentialVerificationOutcome } from "../providers/credential-probe.js";
import { Injectable } from "@nestjs/common";
import { and, asc, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { EncryptionService } from "../../../common/crypto/encryption.service.js";
import { lockTextKeys, outboundTrunkBindingOperationKey } from "../../../common/db/advisory-lock.js";
import { Database } from "../../../common/db/database.js";
import { isPostgresConstraint } from "../../../common/db/postgres-error.js";
import {
  phoneNumbers,
  telephonyOutboundTrunkBindings,
  telephonyProviderAccounts,
} from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { newId } from "../../../common/security/ids.js";
import { LiveKitProjectResolver } from "../../runtime/livekit-project-resolver.service.js";
import { decryptTelephonyProviderAccount } from "../../telephony-provider-accounts/telephony-provider-account-store.js";
import { LiveKitSipAdminFactory, type SipBindingProjectIdentity } from "../livekit-sip-admin.factory.js";
import {
  carrierSipTerminationFactory,
  plivoTerminationFactory,
  telnyxTerminationFactory,
  vobizTerminationFactory,
  exotelTerminationFactory,
  cloudonixTerminationFactory,
} from "../providers/telephony-provider-adapters.js";
import { CarrierApplicationService } from "../carrier-application/carrier-application.service.js";
import { asteriskCredentials, exotelCredentials, vonageCredentials } from "../providers/telephony-provider-specs.js";
import { readOutboundCallingPolicy } from "./outbound-calling-policy.js";
import { telephonySupports, type TelephonyProviderCredentials } from "../providers/telephony-provider-specs.js";
import {
  TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND,
  TELEPHONY_OUTBOUND_TRUNK_DEPROVISION_JOB_KIND,
} from "../telephony-jobs.js";
import { outboundTrunkSecretAad } from "./outbound-trunk-aad.js";
import { enqueueOutboundTrunkJob } from "./outbound-trunk-jobs.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
  type CarrierSipTerminationPort,
  type LiveKitOutboundTrunkPort,
  type PlivoTerminationPort,
  type TelnyxTerminationPort,
  type VobizTerminationPort,
  type ExotelTerminationPort,
  type CloudonixTerminationPort,
} from "./outbound-trunk.port.js";
import {
  carrierTerminationDomain,
  CLOUDONIX_TERMINATION_MARKER,
  desiredOutboundTrunkSpec,
  livekitOutboundTrunkName,
  livekitTrunkMismatches,
  newOutboundSipPassword,
  outboundCredentialUsernamePrefix,
  outboundTrunkMismatches,
  ownedTelnyxConnectionGeneration,
  telnyxCredentialConnectionName,
  telnyxTerminationMismatches,
  outboundTrunkSpecRevision,
  ownedCredentialGeneration,
  type OutboundTrunkDesiredSpec,
  type OutboundTrunkObservation,
} from "./outbound-trunk-spec.js";

type Row = typeof telephonyOutboundTrunkBindings.$inferSelect;
type Insert = typeof telephonyOutboundTrunkBindings.$inferInsert;
/** Column changes, where a timestamp may be the database's own clock. */
type Changes = { [Column in keyof Insert]?: Insert[Column] | SQL };

export type OutboundTrunkOutcome =
  | { readonly kind: "ready"; readonly bindingId: string }
  | { readonly kind: "degraded"; readonly bindingId: string; readonly code: string }
  | { readonly kind: "deleted"; readonly bindingId: string }
  | { readonly kind: "failed"; readonly bindingId: string; readonly code: string; readonly retryable: boolean }
  | { readonly kind: "absent" };

export type CarrierTerminationFactory = (input: {
  provider: string;
  credentials: TelephonyProviderCredentials;
}) => CarrierSipTerminationPort;

export type LiveKitOutboundFactory = (identity: SipBindingProjectIdentity) => Promise<LiveKitOutboundTrunkPort>;

/** Raised inside a pass to stop it with a recorded, classified outcome. */
class PassFailure extends Error {
  constructor(public readonly code: string, public readonly retryable: boolean) {
    super(code);
  }
}

/**
 * Converges outbound trunk bindings: carrier termination in the tenant's carrier account and an
 * outbound trunk in the LiveKit project, sharing one Acalys-generated SIP credential.
 *
 * ## Provider-safe by construction
 *
 * Neither provider offers idempotency keys, so no write is ever retried blindly. Every pass
 * observes both sides first and CREATES only what it has just seen to be absent; a create whose
 * response was lost (timeout, crash, 5xx after commit) is therefore found by the next pass
 * through its ownership claim and adopted, never duplicated. Failures are classified once:
 * unavailability is retried by the durable job with backoff, while refusals and ambiguity
 * (two objects claiming one binding) stop and wait for a person.
 *
 * ## Rotation without a dial-time gap
 *
 * A new generation's credential is ADDED to the carrier list beside the current one, LiveKit is
 * moved onto it, and only then are older generations removed. At no point does LiveKit hold a
 * credential the carrier has already forgotten.
 */
@Injectable()
export class OutboundTrunkBindingService {
  /** Replaceable in tests, like the inbound carrier seam. */
  carriers: CarrierTerminationFactory = ({ provider, credentials }) => {
    const factory = carrierSipTerminationFactory(provider);
    if (!factory) throw new PassFailure("carrier_termination_adapter_unavailable", false);
    return factory(credentials);
  };

  livekit: LiveKitOutboundFactory = (identity) => this.admins.outboundForBinding(identity);

  /** The Plivo carrier half. Replaceable in tests. */
  plivoCarriers: (credentials: TelephonyProviderCredentials) => PlivoTerminationPort = (credentials) =>
    plivoTerminationFactory()(credentials);

  /** The Vobiz carrier half. Replaceable in tests. */
  vobizCarriers: (credentials: TelephonyProviderCredentials) => VobizTerminationPort = (credentials) =>
    vobizTerminationFactory()(credentials);

  /** The Exotel carrier half. Replaceable in tests. */
  exotelCarriers: (credentials: TelephonyProviderCredentials) => ExotelTerminationPort = (credentials) =>
    exotelTerminationFactory()(credentials);

  /** The Cloudonix carrier half (the domain's alias). Replaceable in tests. */
  cloudonixCarriers: (credentials: TelephonyProviderCredentials) => CloudonixTerminationPort = (credentials) =>
    cloudonixTerminationFactory()(credentials);

  /** Whether a PBX host resolves only to public addresses. Replaceable in tests. */
  pbxHostCheck: (credentials: AsteriskCredentials) => Promise<CarrierCredentialVerificationOutcome> = (credentials) =>
    new AsteriskCredentialValidationAdapter(credentials).verify();

  /** The Telnyx carrier half. Replaceable in tests. */
  telnyxCarriers: (credentials: TelephonyProviderCredentials) => TelnyxTerminationPort = (credentials) => {
    const factory = telnyxTerminationFactory();
    return factory(credentials);
  };

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly projects: LiveKitProjectResolver,
    private readonly admins: LiveKitSipAdminFactory,
    private readonly applications: CarrierApplicationService,
  ) {}

  /**
   * The binding an account's outbound calls should use in the organization's current LiveKit
   * project, created locally (with its first apply job) if absent. Nothing here reaches a
   * provider. A binding left behind on a project the organization no longer uses is asked to
   * deprovision.
   */
  async ensureForAccount(orgId: string, accountId: string): Promise<{ bindingId: string; created: boolean }> {
    const [account] = await this.database.db.select({
      id: telephonyProviderAccounts.id,
      providerKey: telephonyProviderAccounts.providerKey,
    }).from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.id, accountId),
      eq(telephonyProviderAccounts.orgId, orgId),
      isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1);
    if (!account) throw new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "Telephony provider account not found.");
    if (!telephonySupports(account.providerKey, "sipTermination")) {
      throw new ApiError(
        409,
        "TELEPHONY_OUTBOUND_TRUNK_UNAVAILABLE",
        "This deployment cannot provision outbound SIP termination for that telephony provider.",
      );
    }
    if ((await this.callerNumbers(orgId, accountId)).length === 0) {
      throw new ApiError(
        409,
        "TELEPHONY_OUTBOUND_TRUNK_NO_CALLER_NUMBER",
        "The carrier account has no active phone number to place outbound calls from.",
      );
    }

    const project = await this.projects.forOrganization(orgId);
    const identity = {
      projectSource: project.source,
      projectCredentialId: project.source === "organization" ? project.credentialId ?? null : null,
      projectServerUrl: project.url,
    };
    const existing = await this.liveBindings(accountId);
    const current = existing.find((row) => row.projectSource === identity.projectSource
      && row.projectCredentialId === identity.projectCredentialId
      && row.projectServerUrl === identity.projectServerUrl);
    for (const stale of existing.filter((row) => row !== current)) {
      await this.requestDeprovision(stale.id);
    }
    if (current) return { bindingId: current.id, created: false };

    const id = newId("telephonyOutboundTrunkBinding");
    const sealed = this.encryption.encrypt(newOutboundSipPassword(account.providerKey), outboundTrunkSecretAad(orgId, id));
    const revision = outboundTrunkSpecRevision(await this.specFor({
      id, orgId, providerKey: account.providerKey, secretGeneration: 1,
    }, await this.callerNumbers(orgId, accountId)));
    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(telephonyOutboundTrunkBindings).values({
          id,
          orgId,
          providerKey: account.providerKey,
          telephonyProviderAccountId: accountId,
          ...identity,
          carrierDomainName: carrierTerminationDomain(id, account.providerKey),
          sipPasswordCiphertext: sealed.ciphertext,
          sipPasswordIv: sealed.iv,
          sipPasswordTag: sealed.tag,
          sipPasswordKeyVersion: sealed.keyVersion,
          desiredRevision: revision,
        });
        await enqueueOutboundTrunkJob(tx, orgId, id, TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND);
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "telephony_outbound_trunk_bindings_live_uidx")) {
        const winner = (await this.liveBindings(accountId)).find((row) =>
          row.projectServerUrl === identity.projectServerUrl && row.projectSource === identity.projectSource
          && row.projectCredentialId === identity.projectCredentialId);
        if (winner) return { bindingId: winner.id, created: false };
      }
      throw error;
    }
    return { bindingId: id, created: true };
  }

  /** Converge one binding, or finish its teardown when deprovisioning was requested. */
  async apply(bindingId: string): Promise<OutboundTrunkOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [outboundTrunkBindingOperationKey(bindingId)]);
      const row = await this.read(bindingId);
      if (!row || row.deletedAt) return { kind: "absent" as const };
      if (row.providerKey === "telnyx") {
        return row.deprovisionRequestedAt ? this.deprovisionTelnyxLocked(row) : this.applyTelnyxLocked(row);
      }
      if (row.providerKey === "vobiz") {
        return row.deprovisionRequestedAt ? this.deprovisionVobizLocked(row) : this.applyVobizLocked(row);
      }
      if (row.providerKey === "asterisk") {
        return row.deprovisionRequestedAt ? this.deprovisionCloudonixLocked(row) : this.applyPbxLocked(row);
      }
      if (row.providerKey === "vonage") {
        return row.deprovisionRequestedAt ? this.deprovisionCloudonixLocked(row) : this.applyVonageLocked(row);
      }
      if (row.providerKey === "cloudonix") {
        return row.deprovisionRequestedAt ? this.deprovisionCloudonixLocked(row) : this.applyCloudonixLocked(row);
      }
      if (row.providerKey === "exotel") {
        return row.deprovisionRequestedAt ? this.deprovisionExotelLocked(row) : this.applyExotelLocked(row);
      }
      if (row.providerKey === "plivo") {
        return row.deprovisionRequestedAt ? this.deprovisionPlivoLocked(row) : this.applyPlivoLocked(row);
      }
      return row.deprovisionRequestedAt ? this.deprovisionLocked(row) : this.applyLocked(row);
    });
  }

  /**
   * Start a new credential generation. Local only: the next apply adds the new credential to
   * the carrier, moves LiveKit onto it, and retires the old one, in that order.
   */
  async rotateSecret(bindingId: string): Promise<{ secretGeneration: number }> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [outboundTrunkBindingOperationKey(bindingId)]);
      const [row] = await tx.select().from(telephonyOutboundTrunkBindings)
        .where(eq(telephonyOutboundTrunkBindings.id, bindingId)).limit(1).for("update");
      if (!row || row.deletedAt || row.deprovisionRequestedAt) {
        throw new ApiError(409, "TELEPHONY_OUTBOUND_TRUNK_NOT_ACTIVE", "The outbound trunk binding is not active.");
      }
      const generation = row.secretGeneration + 1;
      const sealed = this.encryption.encrypt(newOutboundSipPassword(row.providerKey), outboundTrunkSecretAad(row.orgId, row.id));
      const revision = outboundTrunkSpecRevision(await this.specFor(
        { ...row, secretGeneration: generation },
        await this.callerNumbers(row.orgId, row.telephonyProviderAccountId),
      ));
      await tx.update(telephonyOutboundTrunkBindings).set({
        secretGeneration: generation,
        sipPasswordCiphertext: sealed.ciphertext,
        sipPasswordIv: sealed.iv,
        sipPasswordTag: sealed.tag,
        sipPasswordKeyVersion: sealed.keyVersion,
        desiredRevision: revision,
        // No longer ready: neither provider has accepted this generation yet.
        status: "provisioning",
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyOutboundTrunkBindings.id, row.id));
      await enqueueOutboundTrunkJob(tx, row.orgId, row.id, TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND);
      return { secretGeneration: generation };
    });
  }

  /** Irreversibly ask for teardown. Idempotent; the worker performs it. */
  async requestDeprovision(bindingId: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(telephonyOutboundTrunkBindings)
        .where(eq(telephonyOutboundTrunkBindings.id, bindingId)).limit(1).for("update");
      if (!row || row.deletedAt || row.deprovisionRequestedAt) return;
      await tx.update(telephonyOutboundTrunkBindings).set({
        deprovisionRequestedAt: sql`clock_timestamp()`,
        status: "deprovisioning",
        failureCode: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyOutboundTrunkBindings.id, row.id));
      await enqueueOutboundTrunkJob(tx, row.orgId, row.id, TELEPHONY_OUTBOUND_TRUNK_DEPROVISION_JOB_KIND);
    });
  }

  /** Claim live bindings whose last pass is older than the window, for the periodic sweep. */
  async claimForReconciliation(limit: number, staleAfterMs: number): Promise<string[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE telephony_outbound_trunk_bindings
         SET last_reconciled_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM telephony_outbound_trunk_bindings
          WHERE deleted_at IS NULL
            -- Failed bindings included: a refusal a customer has since fixed must heal on its own.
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

  // ---------------------------------------------------------------------------------------------

  private async applyLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        // Nothing left to present as caller ID: the path has no reason to exist.
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionLocked(refreshed) : { kind: "absent" };
      }
      const spec = desiredOutboundTrunkSpec({
        bindingId: row.id,
        provider: row.providerKey,
        callerNumbers,
        secretGeneration: row.secretGeneration,
      });
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, {
          desiredRevision: revision,
          ...(row.status === "ready" ? { status: "provisioning" as const } : {}),
        });
      }

      const { carrier, livekit } = await this.ports(row);
      const password = this.decryptPassword(row);
      let observation = await this.observe(carrier, livekit, spec, row.id);
      const mismatches = outboundTrunkMismatches(spec, observation, row.id);
      if (mismatches.length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.carrierSecretGeneration === row.secretGeneration
        && row.livekitSecretGeneration === row.secretGeneration) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      // -- Carrier half: trunk, credential list, current credential, association. ------------
      // Twilio trunks always carry a transfer mode; only carriers without one leave it null.
      const transferMode = spec.carrier.transferMode ?? "enable-all";
      if (!observation.carrier.trunk) {
        const { sid } = await carrier.createTrunk({
          friendlyName: spec.carrier.trunkFriendlyName,
          domainName: spec.carrier.domainName,
          transferMode,
        });
        await this.update(row.id, { carrierTrunkSid: sid });
      }
      if (!observation.carrier.credentialList) {
        const { sid } = await carrier.createCredentialList(spec.carrier.credentialListFriendlyName);
        await this.update(row.id, { carrierCredentialListSid: sid });
      }
      observation = await this.observe(carrier, livekit, spec, row.id);
      const trunk = observation.carrier.trunk;
      const list = observation.carrier.credentialList;
      if (!trunk || !list) throw new PassFailure("carrier_objects_not_observable", true);
      if (!list.usernames.includes(spec.carrier.credentialUsername)) {
        await carrier.addCredential(list.sid, spec.carrier.credentialUsername, password);
      }
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);
      if (!trunk.credentialListSids.includes(list.sid)) await carrier.attachCredentialList(trunk.sid, list.sid);
      // A trunk made before transfers existed (or edited in the console) is brought back to it.
      if (trunk.transferMode !== transferMode) await carrier.setTrunkTransferMode(trunk.sid, transferMode);
      await this.update(row.id, { carrierTrunkSid: trunk.sid, carrierCredentialListSid: list.sid });

      // -- LiveKit half, only once the carrier accepts the credential it will present. ---------
      if (!observation.livekit.trunk) {
        const { id } = await livekit.create(spec, password);
        await this.update(row.id, { livekitTrunkId: id });
      } else if (row.livekitSecretGeneration !== row.secretGeneration
        || outboundTrunkMismatches(spec, observation, row.id).some((code) => code.startsWith("livekit_"))) {
        await livekit.update(observation.livekit.trunk.id, spec, password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      // -- Retire superseded credentials now that LiveKit no longer presents them. -------------
      for (const username of list.usernames) {
        const generation = ownedCredentialGeneration(username, row.id);
        if (generation !== null && generation < row.secretGeneration) {
          await carrier.removeCredential(list.sid, username);
        }
      }

      observation = await this.observe(carrier, livekit, spec, row.id);
      const remaining = outboundTrunkMismatches(spec, observation, row.id);
      if (remaining.length > 0) {
        const code = `drift:${remaining[0]}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        carrierTrunkSid: observation.carrier.trunk!.sid,
        carrierCredentialListSid: observation.carrier.credentialList!.sid,
        livekitTrunkId: observation.livekit.trunk!.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Remove both halves, then erase the credential. LiveKit first, so nothing is still dialing
   * through a carrier trunk that is about to disappear; each removal is confirmed by observing
   * absence rather than trusting a delete's response.
   */
  private async deprovisionLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const { carrier, livekit } = await this.ports(row);
      const names = {
        trunkFriendlyName: desiredOutboundTrunkSpec({
          bindingId: row.id, provider: row.providerKey, callerNumbers: [], secretGeneration: row.secretGeneration,
        }).carrier.trunkFriendlyName,
        credentialListFriendlyName: desiredOutboundTrunkSpec({
          bindingId: row.id, provider: row.providerKey, callerNumbers: [], secretGeneration: row.secretGeneration,
        }).carrier.credentialListFriendlyName,
      };
      const livekitTrunk = await livekit.observe(row.id);
      if (livekitTrunk) await this.absentIsDone(() => livekit.delete(livekitTrunk.id));
      const carrierState = await carrier.observe(names);
      if (carrierState.trunk) await carrier.deleteTrunk(carrierState.trunk.sid);
      if (carrierState.credentialList) await carrier.deleteCredentialList(carrierState.credentialList.sid);

      const [livekitAfter, carrierAfter] = await Promise.all([livekit.observe(row.id), carrier.observe(names)]);
      if (livekitAfter || carrierAfter.trunk || carrierAfter.credentialList) {
        throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      }
      await this.update(row.id, {
        status: "deleted",
        deletedAt: sql`clock_timestamp()`,
        failureCode: null,
        sipPasswordCiphertext: null,
        sipPasswordIv: null,
        sipPasswordTag: null,
        sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * The spec a binding should converge on. For a carrier that enforces its own destination list
   * (Telnyx), the organization's allowed calling codes are part of it, so a policy change is a
   * spec change and re-applies the binding.
   */
  private async specFor(
    row: Pick<Row, "id" | "orgId" | "providerKey" | "secretGeneration">,
    callerNumbers: readonly string[],
  ): Promise<OutboundTrunkDesiredSpec> {
    const allowedCountryCodes = row.providerKey === "telnyx"
      ? (await readOutboundCallingPolicy(this.database.db, row.orgId))?.allowedCountryCodes ?? ["1"]
      : undefined;
    return desiredOutboundTrunkSpec({
      bindingId: row.id,
      provider: row.providerKey,
      callerNumbers,
      secretGeneration: row.secretGeneration,
      ...(allowedCountryCodes ? { allowedCountryCodes } : {}),
    });
  }

  /**
   * Converge a Telnyx binding: the outbound voice profile, the current generation's credential
   * connection, the LiveKit trunk, then retire older generations -- in that order, so LiveKit
   * never presents a credential Telnyx has already forgotten.
   *
   * Every pass observes first and creates only what it has just seen to be absent; a create whose
   * response was lost is found by its owned name on the next pass. Telnyx never returns a
   * password, so a connection is re-given the current password whenever the carrier has not yet
   * been credited with this generation.
   */
  private async applyTelnyxLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionTelnyxLocked(refreshed) : { kind: "absent" };
      }
      const spec = await this.specFor(row, callerNumbers);
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, {
          desiredRevision: revision,
          ...(row.status === "ready" ? { status: "provisioning" as const } : {}),
        });
      }
      const { telnyx, livekit } = await this.telnyxPorts(row);
      const password = this.decryptPassword(row);
      const prefix = `acalys-outbound-auth:${row.id}:g`;
      const currentName = telnyxCredentialConnectionName(row.id, row.secretGeneration);
      const observe = async () => ({
        profile: await telnyx.findProfile(spec.carrier.trunkFriendlyName),
        credentials: await telnyx.listCredentials(prefix),
        livekit: await livekit.observe(row.id),
      });
      const drift = (state: Awaited<ReturnType<typeof observe>>) => [
        ...telnyxTerminationMismatches(spec, row.id, row.secretGeneration, state.profile, state.credentials),
        ...livekitTrunkMismatches(spec, state.livekit, row.id),
      ];

      let state = await observe();
      if (drift(state).length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.carrierSecretGeneration === row.secretGeneration
        && row.livekitSecretGeneration === row.secretGeneration
        && !state.credentials.some((entry) => this.olderGeneration(entry.name, row))) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      // -- Carrier half: profile, then the current generation's connection attached to it. ----
      const destinations = spec.carrier.destinations ?? [];
      let profileId = state.profile?.id ?? null;
      if (!profileId) {
        profileId = (await telnyx.createProfile({ name: spec.carrier.trunkFriendlyName, destinations })).id;
        await this.update(row.id, { carrierTrunkSid: profileId });
      } else if (!state.profile!.enabled || telnyxTerminationMismatches(spec, row.id, row.secretGeneration, state.profile, [])
        .some((code) => code === "carrier_destinations" || code === "carrier_profile_disabled")) {
        await telnyx.updateProfile(profileId, { destinations });
      }
      const current = state.credentials.find((entry) => entry.name === currentName);
      let connectionId: string;
      if (!current) {
        connectionId = (await telnyx.createCredential({
          name: currentName, userName: spec.carrier.credentialUsername, password, profileId,
        })).id;
        await this.update(row.id, { carrierCredentialListSid: connectionId });
      } else {
        connectionId = current.id;
        if (current.userName !== spec.carrier.credentialUsername) throw new PassFailure("carrier_credential_username_taken", false);
        if (current.profileId !== profileId || !current.active || current.sipUriCalling !== "disabled"
          || row.carrierSecretGeneration !== row.secretGeneration) {
          await telnyx.repairCredential(connectionId, { profileId, password });
        }
      }
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);

      // -- LiveKit half, only once Telnyx accepts the credential it will present. -------------
      if (!state.livekit) {
        const { id } = await livekit.create(spec, password);
        await this.update(row.id, { livekitTrunkId: id });
      } else if (row.livekitSecretGeneration !== row.secretGeneration
        || livekitTrunkMismatches(spec, state.livekit, row.id).length > 0) {
        await livekit.update(state.livekit.id, spec, password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      // -- Retire older generations now that LiveKit no longer presents them. -----------------
      for (const entry of state.credentials) {
        if (this.olderGeneration(entry.name, row)) await this.absentIsDone(() => telnyx.deleteCredential(entry.id));
      }

      state = await observe();
      const remaining = drift(state);
      if (remaining.length > 0 || !state.profile || !state.livekit) {
        const code = `drift:${remaining[0] ?? "carrier_profile_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        carrierTrunkSid: state.profile.id,
        carrierCredentialListSid: state.credentials.find((entry) => entry.name === currentName)!.id,
        livekitTrunkId: state.livekit.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /** LiveKit first, then every owned connection, then the profile; each confirmed absent. */
  private async deprovisionTelnyxLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const { telnyx, livekit } = await this.telnyxPorts(row);
      const prefix = `acalys-outbound-auth:${row.id}:g`;
      const profileName = desiredOutboundTrunkSpec({
        bindingId: row.id, provider: row.providerKey, callerNumbers: [], secretGeneration: row.secretGeneration,
      }).carrier.trunkFriendlyName;
      const livekitTrunk = await livekit.observe(row.id);
      if (livekitTrunk) await this.absentIsDone(() => livekit.delete(livekitTrunk.id));
      for (const entry of await telnyx.listCredentials(prefix)) {
        await this.absentIsDone(() => telnyx.deleteCredential(entry.id));
      }
      const profile = await telnyx.findProfile(profileName);
      if (profile) await this.absentIsDone(() => telnyx.deleteProfile(profile.id));

      if (await livekit.observe(row.id) || (await telnyx.listCredentials(prefix)).length > 0 || await telnyx.findProfile(profileName)) {
        throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      }
      await this.update(row.id, {
        status: "deleted",
        deletedAt: sql`clock_timestamp()`,
        failureCode: null,
        sipPasswordCiphertext: null,
        sipPasswordIv: null,
        sipPasswordTag: null,
        sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Converge a Plivo binding: the current generation's credential, its trunk, LiveKit on that
   * trunk's domain, then retire older generations' trunks and credentials -- in that order, so
   * LiveKit never dials a trunk or presents a credential Plivo has already forgotten.
   */
  private async applyPlivoLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionPlivoLocked(refreshed) : { kind: "absent" };
      }
      const spec = await this.specFor(row, callerNumbers);
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const plivo = this.plivoCarriers(await this.accountCredentials(row));
      const livekit = await this.livekitPort(row);
      const password = this.decryptPassword(row);
      const names = plivoNames(row.id);
      const currentName = names.generation(row.secretGeneration);
      const observe = async () => ({
        trunks: await plivo.listTrunks(names.trunkPrefix),
        credentials: await plivo.listCredentials(names.credentialPrefix),
        livekit: await livekit.observe(row.id),
      });
      /** The spec with the current generation's trunk domain as LiveKit's address. */
      const resolved = (domain: string): OutboundTrunkDesiredSpec => ({ ...spec, livekit: { ...spec.livekit, address: domain } });
      const drift = (state: Awaited<ReturnType<typeof observe>>): string[] => {
        const credential = state.credentials.find((entry) => entry.name === currentName.credential);
        const trunk = state.trunks.find((entry) => entry.name === currentName.trunk);
        const problems: string[] = [];
        if (!credential) problems.push("carrier_credential_absent");
        else if (credential.username !== spec.carrier.credentialUsername) problems.push("carrier_credential_username");
        if (!trunk) problems.push("carrier_trunk_absent");
        else {
          if (!trunk.enabled) problems.push("carrier_trunk_disabled");
          if (trunk.direction !== "outbound") problems.push("carrier_trunk_direction");
          if (!credential || trunk.credentialId !== credential.id) problems.push("carrier_credential_list_detached");
        }
        return [...problems, ...livekitTrunkMismatches(resolved(trunk?.domain ?? ""), state.livekit, row.id)];
      };

      let state = await observe();
      const older = (name: string, prefix: string) => {
        const generation = /:g([1-9][0-9]{0,8})$/.exec(name)?.[1];
        return name.startsWith(prefix) && generation !== undefined && Number(generation) < row.secretGeneration;
      };
      if (drift(state).length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.carrierSecretGeneration === row.secretGeneration && row.livekitSecretGeneration === row.secretGeneration
        && !state.trunks.some((entry) => older(entry.name, names.trunkPrefix))
        && !state.credentials.some((entry) => older(entry.name, names.credentialPrefix))) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      // -- Carrier half: the credential, then the trunk that authenticates with it. -----------
      let credential = state.credentials.find((entry) => entry.name === currentName.credential);
      if (!credential) {
        const { id } = await plivo.createCredential({ name: currentName.credential, username: spec.carrier.credentialUsername, password });
        credential = { id, name: currentName.credential, username: spec.carrier.credentialUsername };
        await this.update(row.id, { carrierCredentialListSid: id });
      } else {
        if (credential.username !== spec.carrier.credentialUsername) throw new PassFailure("carrier_credential_username_taken", false);
        if (row.carrierSecretGeneration !== row.secretGeneration) await plivo.setCredentialPassword(credential.id, password);
      }
      let trunk = state.trunks.find((entry) => entry.name === currentName.trunk);
      if (!trunk) {
        const { id } = await plivo.createTrunk({ name: currentName.trunk, credentialId: credential.id });
        await this.update(row.id, { carrierTrunkSid: id });
      } else if (!trunk.enabled || trunk.direction !== "outbound" || trunk.credentialId !== credential.id) {
        await plivo.repairTrunk(trunk.id, { credentialId: credential.id });
      }
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);
      state = await observe();
      trunk = state.trunks.find((entry) => entry.name === currentName.trunk);
      if (!trunk) throw new PassFailure("carrier_objects_not_observable", true);

      // -- LiveKit onto the current trunk's domain and credential. -----------------------------
      const target = resolved(trunk.domain);
      if (!state.livekit) {
        const { id } = await livekit.create(target, password);
        await this.update(row.id, { livekitTrunkId: id });
      } else if (row.livekitSecretGeneration !== row.secretGeneration || livekitTrunkMismatches(target, state.livekit, row.id).length > 0) {
        await livekit.update(state.livekit.id, target, password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      // -- Retire older generations: trunks first, then the credentials they used. ------------
      for (const entry of state.trunks) {
        if (older(entry.name, names.trunkPrefix)) await this.absentIsDone(() => plivo.deleteTrunk(entry.id));
      }
      for (const entry of state.credentials) {
        if (older(entry.name, names.credentialPrefix)) await this.absentIsDone(() => plivo.deleteCredential(entry.id));
      }

      state = await observe();
      const remaining = drift(state);
      const current = state.trunks.find((entry) => entry.name === currentName.trunk);
      const currentCredential = state.credentials.find((entry) => entry.name === currentName.credential);
      if (remaining.length > 0 || !current || !currentCredential || !state.livekit) {
        const code = `drift:${remaining[0] ?? "carrier_trunk_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        carrierTrunkSid: current.id,
        carrierCredentialListSid: currentCredential.id,
        livekitTrunkId: state.livekit.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /** LiveKit first, then every owned trunk, then every owned credential; each confirmed absent. */
  private async deprovisionPlivoLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const plivo = this.plivoCarriers(await this.accountCredentials(row));
      const livekit = await this.livekitPort(row);
      const names = plivoNames(row.id);
      const livekitTrunk = await livekit.observe(row.id);
      if (livekitTrunk) await this.absentIsDone(() => livekit.delete(livekitTrunk.id));
      for (const entry of await plivo.listTrunks(names.trunkPrefix)) await this.absentIsDone(() => plivo.deleteTrunk(entry.id));
      for (const entry of await plivo.listCredentials(names.credentialPrefix)) {
        await this.absentIsDone(() => plivo.deleteCredential(entry.id));
      }
      if (await livekit.observe(row.id) || (await plivo.listTrunks(names.trunkPrefix)).length > 0
        || (await plivo.listCredentials(names.credentialPrefix)).length > 0) {
        throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      }
      await this.update(row.id, {
        status: "deleted", deletedAt: sql`clock_timestamp()`, failureCode: null,
        sipPasswordCiphertext: null, sipPasswordIv: null, sipPasswordTag: null, sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Converge a Vobiz binding: the current generation's credential, the binding's one trunk,
   * LiveKit on that trunk's domain with the current credential, then retire older credentials --
   * in that order, so LiveKit never presents a credential Vobiz has already forgotten.
   *
   * Vobiz credentials are account-scoped, so a rotation is only a new credential beside the old;
   * the trunk (and the address LiveKit dials) stays.
   */
  private async applyVobizLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionVobizLocked(refreshed) : { kind: "absent" };
      }
      const spec = await this.specFor(row, callerNumbers);
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const vobiz = this.vobizCarriers(await this.accountCredentials(row));
      const livekit = await this.livekitPort(row);
      const password = this.decryptPassword(row);
      const trunkName = livekitOutboundTrunkName(row.id);
      const usernamePrefix = outboundCredentialUsernamePrefix(row.id, "vobiz");
      const generationOf = (username: string) => ownedCredentialGeneration(username, row.id, "vobiz");
      const observe = async () => ({
        trunk: await vobiz.findTrunk(trunkName),
        credentials: (await vobiz.listCredentials(usernamePrefix)).filter((entry) => generationOf(entry.username) !== null),
        livekit: await livekit.observe(row.id),
      });
      const resolved = (domain: string): OutboundTrunkDesiredSpec => ({ ...spec, livekit: { ...spec.livekit, address: domain } });
      const drift = (state: Awaited<ReturnType<typeof observe>>): string[] => {
        const credential = state.credentials.find((entry) => entry.username === spec.carrier.credentialUsername);
        const problems: string[] = [];
        if (!credential) problems.push("carrier_credential_absent");
        else if (!credential.enabled) problems.push("carrier_credential_disabled");
        if (!state.trunk) problems.push("carrier_trunk_absent");
        else if (!state.trunk.enabled) problems.push("carrier_trunk_disabled");
        return [...problems, ...livekitTrunkMismatches(resolved(state.trunk?.domain ?? ""), state.livekit, row.id)];
      };
      const older = (username: string) => (generationOf(username) ?? Number.MAX_SAFE_INTEGER) < row.secretGeneration;

      let state = await observe();
      if (drift(state).length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.carrierSecretGeneration === row.secretGeneration && row.livekitSecretGeneration === row.secretGeneration
        && !state.credentials.some((entry) => older(entry.username))) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      // -- Carrier half: the credential LiveKit will present, then the trunk it dials. ---------
      const credential = state.credentials.find((entry) => entry.username === spec.carrier.credentialUsername);
      if (!credential) {
        const { id } = await vobiz.createCredential({ username: spec.carrier.credentialUsername, password });
        await this.update(row.id, { carrierCredentialListSid: id });
      } else if (row.carrierSecretGeneration !== row.secretGeneration || !credential.enabled) {
        // Adopted after a lost response, or disabled by someone: Vobiz never returns a password.
        await vobiz.setCredentialPassword(credential.id, password);
      }
      if (!state.trunk) {
        const { id } = await vobiz.createTrunk({ name: trunkName });
        await this.update(row.id, { carrierTrunkSid: id });
      } else if (!state.trunk.enabled) {
        await vobiz.repairTrunk(state.trunk.id, { name: trunkName });
      }
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);
      state = await observe();
      if (!state.trunk) throw new PassFailure("carrier_objects_not_observable", true);

      // -- LiveKit onto the trunk's domain and the current credential. -------------------------
      const target = resolved(state.trunk.domain);
      if (!state.livekit) {
        const { id } = await livekit.create(target, password);
        await this.update(row.id, { livekitTrunkId: id });
      } else if (row.livekitSecretGeneration !== row.secretGeneration || livekitTrunkMismatches(target, state.livekit, row.id).length > 0) {
        await livekit.update(state.livekit.id, target, password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      // -- Retire older generations' credentials, now that nothing presents them. -------------
      for (const entry of state.credentials) {
        if (older(entry.username)) await this.absentIsDone(() => vobiz.deleteCredential(entry.id));
      }

      state = await observe();
      const remaining = drift(state);
      const currentCredential = state.credentials.find((entry) => entry.username === spec.carrier.credentialUsername);
      if (remaining.length > 0 || !state.trunk || !currentCredential || !state.livekit) {
        const code = `drift:${remaining[0] ?? "carrier_trunk_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        carrierTrunkSid: state.trunk.id,
        carrierCredentialListSid: currentCredential.id,
        livekitTrunkId: state.livekit.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /** LiveKit first, then every owned credential, then the trunk; each confirmed absent. */
  private async deprovisionVobizLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const vobiz = this.vobizCarriers(await this.accountCredentials(row));
      const livekit = await this.livekitPort(row);
      const trunkName = livekitOutboundTrunkName(row.id);
      const owned = async () => (await vobiz.listCredentials(outboundCredentialUsernamePrefix(row.id, "vobiz")))
        .filter((entry) => ownedCredentialGeneration(entry.username, row.id, "vobiz") !== null);
      const livekitTrunk = await livekit.observe(row.id);
      if (livekitTrunk) await this.absentIsDone(() => livekit.delete(livekitTrunk.id));
      for (const entry of await owned()) await this.absentIsDone(() => vobiz.deleteCredential(entry.id));
      const trunk = await vobiz.findTrunk(trunkName);
      if (trunk) await this.absentIsDone(() => vobiz.deleteTrunk(trunk.id));
      if (await livekit.observe(row.id) || (await owned()).length > 0 || await vobiz.findTrunk(trunkName)) {
        throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      }
      await this.update(row.id, {
        status: "deleted", deletedAt: sql`clock_timestamp()`, failureCode: null,
        sipPasswordCiphertext: null, sipPasswordIv: null, sipPasswordTag: null, sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Converge an Exotel binding: the current generation's credential on the account's owned trunk,
   * LiveKit on Exotel's digest edge with it, then retire older generations' credentials -- in
   * that order, so LiveKit never presents a credential Exotel has already forgotten.
   *
   * The trunk is the account's carrier application, converged (and its ExoPhones mapped to it)
   * by number provisioning; this pass waits for it rather than creating one. Exotel documents
   * outbound edges in India only, so an account in another cluster is refused, not guessed at.
   */
  private async applyExotelLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionExotelLocked(refreshed) : { kind: "absent" };
      }
      const credentials = await this.accountCredentials(row);
      if (exotelCredentials(credentials).region !== "mumbai") throw new PassFailure("exotel_outbound_region_unsupported", false);
      const trunkSid = await this.applications.readyRemoteApplicationId(row.telephonyProviderAccountId);
      if (!trunkSid) throw new PassFailure("carrier_application_not_ready", true);

      const spec = await this.specFor(row, callerNumbers);
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const exotel = this.exotelCarriers(credentials);
      const livekit = await this.livekitPort(row);
      const password = this.decryptPassword(row);
      const usernamePrefix = outboundCredentialUsernamePrefix(row.id, "exotel");
      const generationOf = (username: string) => ownedCredentialGeneration(username, row.id, "exotel");
      const observe = async () => ({
        credentials: (await exotel.listCredentials(trunkSid, usernamePrefix)).filter((entry) => generationOf(entry.username) !== null),
        livekit: await livekit.observe(row.id),
      });
      const drift = (state: Awaited<ReturnType<typeof observe>>): string[] => [
        ...(state.credentials.some((entry) => entry.username === spec.carrier.credentialUsername) ? [] : ["carrier_credential_absent"]),
        ...livekitTrunkMismatches(spec, state.livekit, row.id),
      ];
      const older = (username: string) => (generationOf(username) ?? Number.MAX_SAFE_INTEGER) < row.secretGeneration;

      let state = await observe();
      if (drift(state).length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.carrierTrunkSid === trunkSid
        && row.carrierSecretGeneration === row.secretGeneration && row.livekitSecretGeneration === row.secretGeneration
        && !state.credentials.some((entry) => older(entry.username))) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      // -- Carrier half: the credential LiveKit will present, on the account's trunk. ----------
      const credential = state.credentials.find((entry) => entry.username === spec.carrier.credentialUsername);
      if (!credential) {
        const { id } = await exotel.createCredential(trunkSid, {
          username: spec.carrier.credentialUsername,
          password,
          friendlyName: `acalys-outbound-g${row.secretGeneration}`,
        });
        await this.update(row.id, { carrierTrunkSid: trunkSid, carrierCredentialListSid: id });
      } else if (row.carrierSecretGeneration !== row.secretGeneration || row.carrierTrunkSid !== trunkSid) {
        // Adopted after a lost response, or on a trunk this binding has not credited: Exotel never
        // returns a password, so the credential is re-given the current one.
        await exotel.setCredentialPassword(trunkSid, credential.id, password);
      }
      await this.update(row.id, { carrierTrunkSid: trunkSid });
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);

      // -- LiveKit onto Exotel's digest edge and the current credential. -----------------------
      if (!state.livekit) {
        const { id } = await livekit.create(spec, password);
        await this.update(row.id, { livekitTrunkId: id });
      } else if (row.livekitSecretGeneration !== row.secretGeneration || livekitTrunkMismatches(spec, state.livekit, row.id).length > 0) {
        await livekit.update(state.livekit.id, spec, password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      // -- Retire older generations' credentials, now that nothing presents them. -------------
      for (const entry of state.credentials) {
        if (older(entry.username)) await this.absentIsDone(() => exotel.deleteCredential(trunkSid, entry.id));
      }

      state = await observe();
      const remaining = drift(state);
      const current = state.credentials.find((entry) => entry.username === spec.carrier.credentialUsername);
      if (remaining.length > 0 || !current || !state.livekit) {
        const code = `drift:${remaining[0] ?? "carrier_credential_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        carrierTrunkSid: trunkSid,
        carrierCredentialListSid: current.id,
        livekitTrunkId: state.livekit.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * LiveKit first, then every owned credential on the trunk; each confirmed absent. The trunk is
   * the account's application and outlives the binding -- its inbound numbers still use it.
   */
  private async deprovisionExotelLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const livekit = await this.livekitPort(row);
      const livekitTrunk = await livekit.observe(row.id);
      if (livekitTrunk) await this.absentIsDone(() => livekit.delete(livekitTrunk.id));

      const trunkSid = await this.applications.remoteApplicationId(row.telephonyProviderAccountId) ?? row.carrierTrunkSid;
      if (trunkSid) {
        const exotel = this.exotelCarriers(await this.accountCredentials(row));
        const owned = async () => {
          try {
            return (await exotel.listCredentials(trunkSid, outboundCredentialUsernamePrefix(row.id, "exotel")))
              .filter((entry) => ownedCredentialGeneration(entry.username, row.id, "exotel") !== null);
          } catch (error) {
            // The trunk itself is gone, and its credentials with it.
            if (error instanceof OutboundTrunkObjectGoneError) return [];
            throw error;
          }
        };
        for (const entry of await owned()) await this.absentIsDone(() => exotel.deleteCredential(trunkSid, entry.id));
        if ((await owned()).length > 0) throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      }
      if (await livekit.observe(row.id)) throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      await this.update(row.id, {
        status: "deleted", deletedAt: sql`clock_timestamp()`, failureCode: null,
        sipPasswordCiphertext: null, sipPasswordIv: null, sipPasswordTag: null, sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Converge a Cloudonix binding: LiveKit dialling the domain's auto alias, as Vapi and Retell
   * reach Cloudonix, with no digest credential (the owner's decision, 2026-09-29).
   *
   * Nothing is created at Cloudonix. The alias is read on every pass and handed only to LiveKit:
   * it admits calls on the customer's domain by itself, so it is never stored, returned or
   * logged by Acalys. Whether the domain allows these calls ("Allow border-to-border calls" and
   * "Redirect unknown destination to border") is set in Cloudonix's cockpit and cannot be read
   * through its API, so it is the customer's step and a certification check.
   */
  private async applyCloudonixLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionCloudonixLocked(refreshed) : { kind: "absent" };
      }
      const spec = await this.specFor(row, callerNumbers);
      const revision = outboundTrunkSpecRevision(spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const alias = await this.cloudonixCarriers(await this.accountCredentials(row)).inboundAlias();
      if (!alias) throw new PassFailure("cloudonix_inbound_alias_absent", false);
      const target: OutboundTrunkDesiredSpec = { ...spec, livekit: { ...spec.livekit, address: `${alias}.${CLOUDONIX_TERMINATION_MARKER}` } };
      const livekit = await this.livekitPort(row);

      let observed = await livekit.observe(row.id);
      if (observed && livekitTrunkMismatches(target, observed, row.id).length === 0 && row.status === "ready"
        && row.observedRevision === revision && row.livekitSecretGeneration === row.secretGeneration) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });
      // Nothing at Cloudonix to credit; recorded so the binding reads as converged on both sides.
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);
      if (!observed) {
        const { id } = await livekit.create(target, "");
        await this.update(row.id, { livekitTrunkId: id });
      } else if (livekitTrunkMismatches(target, observed, row.id).length > 0 || row.livekitSecretGeneration !== row.secretGeneration) {
        await livekit.update(observed.id, target, "");
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      observed = await livekit.observe(row.id);
      const remaining = livekitTrunkMismatches(target, observed, row.id);
      if (!observed || remaining.length > 0) {
        const code = `drift:${remaining[0] ?? "livekit_trunk_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        livekitTrunkId: observed.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * Converge a binding to a customer's own PBX: LiveKit dialling the connection's host, port and
   * transport with the digest the PBX expects. Nothing is created at the PBX.
   *
   * The host is re-resolved on every pass and must still resolve only to public addresses: the
   * customer controls its DNS, and a name that has turned inward since it was validated must not
   * leave Acalys' media plane dialling it.
   */
  private applyPbxLocked(row: Row): Promise<OutboundTrunkOutcome> {
    return this.applyCustomerTrunkLocked(row, "pbx-outbound.v1", async () => {
      const connection = asteriskCredentials(await this.accountCredentials(row));
      const host = await this.pbxHostCheck(connection);
      if (host.outcome === "rejected") throw new PassFailure("pbx_host_not_public", false);
      if (host.outcome === "inconclusive") throw new PassFailure("pbx_host_unresolvable", true);
      return {
        address: `${connection.host}:${connection.port}`,
        transport: connection.transport,
        username: connection.outboundUsername,
        password: connection.outboundPassword,
      };
    });
  }

  /**
   * Converge a binding to the customer's own Vonage SIP trunk: LiveKit dialling
   * `<domain>.sip-<region>.vonage.com` with the trunk's digest. Vonage creates trunks only in its
   * dashboard, so nothing is created at Vonage; an account without a declared trunk cannot place
   * calls and says so. The host is a fixed suffix around a validated domain and region, so no
   * credential can point LiveKit at anything but a Vonage endpoint.
   */
  private applyVonageLocked(row: Row): Promise<OutboundTrunkOutcome> {
    return this.applyCustomerTrunkLocked(row, "vonage-outbound.v1", async () => {
      const trunk = vonageCredentials(await this.accountCredentials(row)).sipTrunk;
      if (!trunk) throw new PassFailure("vonage_sip_trunk_required", false);
      return { ...vonageTrunkTarget(trunk), username: trunk.username, password: trunk.password };
    });
  }

  /**
   * The pass for a carrier whose outbound side is a trunk the customer owns and declared on the
   * account (a PBX, a Vonage SIP trunk): only LiveKit's trunk is converged, at the address,
   * transport and digest the account names.
   *
   * The account's secret version is folded into the revision, because a rotated password is
   * invisible to a readback and must still be written.
   */
  private async applyCustomerTrunkLocked(
    row: Row,
    revisionTag: string,
    resolve: () => Promise<{ address: string; transport: OutboundTrunkDesiredSpec["livekit"]["transport"]; username: string; password: string }>,
  ): Promise<OutboundTrunkOutcome> {
    try {
      const callerNumbers = await this.callerNumbers(row.orgId, row.telephonyProviderAccountId);
      if (callerNumbers.length === 0) {
        await this.requestDeprovision(row.id);
        const refreshed = await this.read(row.id);
        return refreshed ? this.deprovisionCloudonixLocked(refreshed) : { kind: "absent" };
      }
      const connection = await resolve();
      const [account] = await this.database.db.select({ secretVersion: telephonyProviderAccounts.secretVersion })
        .from(telephonyProviderAccounts).where(eq(telephonyProviderAccounts.id, row.telephonyProviderAccountId)).limit(1);
      if (!account) throw new PassFailure("carrier_account_unavailable", false);

      const spec = await this.specFor(row, callerNumbers);
      const revision = createHash("sha256")
        .update(JSON.stringify([revisionTag, outboundTrunkSpecRevision(spec), account.secretVersion]), "utf8").digest("hex");
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const target: OutboundTrunkDesiredSpec = {
        ...spec,
        livekit: {
          ...spec.livekit,
          address: connection.address,
          transport: connection.transport,
          authUsername: connection.username,
        },
      };
      const livekit = await this.livekitPort(row);

      let observed = await livekit.observe(row.id);
      if (observed && livekitTrunkMismatches(target, observed, row.id).length === 0 && row.status === "ready"
        && row.observedRevision === revision && row.livekitSecretGeneration === row.secretGeneration) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", bindingId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });
      await this.recordGeneration(row.id, "carrierSecretGeneration", row.secretGeneration);
      if (!observed) {
        const { id } = await livekit.create(target, connection.password);
        await this.update(row.id, { livekitTrunkId: id });
      } else {
        // Written whenever this revision is not the one LiveKit holds: the password cannot be seen.
        await livekit.update(observed.id, target, connection.password);
      }
      await this.recordGeneration(row.id, "livekitSecretGeneration", row.secretGeneration);

      observed = await livekit.observe(row.id);
      const remaining = livekitTrunkMismatches(target, observed, row.id);
      if (!observed || remaining.length > 0) {
        const code = `drift:${remaining[0] ?? "livekit_trunk_absent"}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", bindingId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        livekitTrunkId: observed.id,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /** Only LiveKit's trunk exists to remove; nothing at Cloudonix (or a customer's PBX or Vonage trunk) was created. */
  private async deprovisionCloudonixLocked(row: Row): Promise<OutboundTrunkOutcome> {
    try {
      const livekit = await this.livekitPort(row);
      const trunk = await livekit.observe(row.id);
      if (trunk) await this.absentIsDone(() => livekit.delete(trunk.id));
      if (await livekit.observe(row.id)) throw new PassFailure("outbound_trunk_teardown_incomplete", true);
      await this.update(row.id, {
        status: "deleted", deletedAt: sql`clock_timestamp()`, failureCode: null,
        sipPasswordCiphertext: null, sipPasswordIv: null, sipPasswordTag: null, sipPasswordKeyVersion: null,
      });
      return { kind: "deleted", bindingId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  private olderGeneration(name: string, row: Row): boolean {
    const generation = ownedTelnyxConnectionGeneration(name, row.id);
    return generation !== null && generation < row.secretGeneration;
  }

  private async telnyxPorts(row: Row): Promise<{ telnyx: TelnyxTerminationPort; livekit: LiveKitOutboundTrunkPort }> {
    const credentials = await this.accountCredentials(row);
    return { telnyx: this.telnyxCarriers(credentials), livekit: await this.livekitPort(row) };
  }

  private async observe(
    carrier: CarrierSipTerminationPort,
    livekit: LiveKitOutboundTrunkPort,
    spec: OutboundTrunkDesiredSpec,
    bindingId: string,
  ): Promise<OutboundTrunkObservation> {
    const [carrierState, livekitTrunk] = await Promise.all([
      carrier.observe({
        trunkFriendlyName: spec.carrier.trunkFriendlyName,
        credentialListFriendlyName: spec.carrier.credentialListFriendlyName,
      }),
      livekit.observe(bindingId),
    ]);
    return { carrier: carrierState, livekit: { trunk: livekitTrunk } };
  }

  private async ports(row: Row): Promise<{ carrier: CarrierSipTerminationPort; livekit: LiveKitOutboundTrunkPort }> {
    const credentials = await this.accountCredentials(row);
    const carrier = this.carriers({ provider: row.providerKey, credentials });
    return { carrier, livekit: await this.livekitPort(row) };
  }

  private async accountCredentials(row: Row): Promise<TelephonyProviderCredentials> {
    const [account] = await this.database.db.select().from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.id, row.telephonyProviderAccountId),
      eq(telephonyProviderAccounts.orgId, row.orgId),
      eq(telephonyProviderAccounts.providerKey, row.providerKey),
      isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1);
    if (!account) throw new PassFailure("carrier_account_unavailable", false);
    try {
      return decryptTelephonyProviderAccount(this.encryption, account);
    } catch {
      throw new PassFailure("carrier_credentials_undecryptable", false);
    }
  }

  private async livekitPort(row: Row): Promise<LiveKitOutboundTrunkPort> {
    try {
      return await this.livekit({
        orgId: row.orgId,
        projectSource: row.projectSource,
        projectCredentialId: row.projectCredentialId,
        projectServerUrl: row.projectServerUrl,
      });
    } catch (error) {
      throw new PassFailure(error instanceof ApiError ? error.code.toLowerCase().slice(0, 64) : "livekit_project_unavailable", false);
    }
  }

  private decryptPassword(row: Row): string {
    if (!row.sipPasswordCiphertext || !row.sipPasswordIv || !row.sipPasswordTag || row.sipPasswordKeyVersion === null) {
      throw new PassFailure("outbound_trunk_credential_missing", false);
    }
    try {
      return this.encryption.decrypt({
        ciphertext: row.sipPasswordCiphertext,
        iv: row.sipPasswordIv,
        tag: row.sipPasswordTag,
        keyVersion: row.sipPasswordKeyVersion,
      }, outboundTrunkSecretAad(row.orgId, row.id));
    } catch {
      throw new PassFailure("outbound_trunk_credential_undecryptable", false);
    }
  }

  /** Active numbers registered on the account: the caller IDs this trunk may present. */
  private async callerNumbers(orgId: string, accountId: string): Promise<string[]> {
    const rows = await this.database.db.select({ number: phoneNumbers.number }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.telephonyProviderAccountId, accountId),
      isNull(phoneNumbers.deletedAt),
    )).orderBy(asc(phoneNumbers.number));
    return rows.map((entry) => entry.number).filter((number): number is string => typeof number === "string");
  }

  private async liveBindings(accountId: string): Promise<Row[]> {
    return this.database.db.select().from(telephonyOutboundTrunkBindings).where(and(
      eq(telephonyOutboundTrunkBindings.telephonyProviderAccountId, accountId),
      isNull(telephonyOutboundTrunkBindings.deletedAt),
      isNull(telephonyOutboundTrunkBindings.deprovisionRequestedAt),
    ));
  }

  private async read(bindingId: string): Promise<Row | undefined> {
    const [row] = await this.database.db.select().from(telephonyOutboundTrunkBindings)
      .where(eq(telephonyOutboundTrunkBindings.id, bindingId)).limit(1);
    return row;
  }

  private async update(bindingId: string, values: Changes): Promise<void> {
    await this.database.db.update(telephonyOutboundTrunkBindings)
      .set({ ...values, updatedAt: sql`clock_timestamp()` })
      .where(eq(telephonyOutboundTrunkBindings.id, bindingId));
  }

  /**
   * Record that a provider accepted THIS generation, guarded so a rotation that began while the
   * pass was in flight is never credited with a credential it did not send.
   */
  private async recordGeneration(
    bindingId: string,
    column: "carrierSecretGeneration" | "livekitSecretGeneration",
    generation: number,
  ): Promise<void> {
    await this.database.db.update(telephonyOutboundTrunkBindings)
      .set({ [column]: generation, updatedAt: sql`clock_timestamp()` })
      .where(and(
        eq(telephonyOutboundTrunkBindings.id, bindingId),
        eq(telephonyOutboundTrunkBindings.secretGeneration, generation),
        ne(telephonyOutboundTrunkBindings.status, "deleted"),
      ));
  }

  private async absentIsDone(operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private async fail(bindingId: string, error: unknown): Promise<OutboundTrunkOutcome> {
    const { code, retryable } = classify(error);
    await this.update(bindingId, {
      // A deprovisioning binding keeps saying so; only its failure code records the setback.
      ...(await this.isDeprovisioning(bindingId) ? {} : { status: "failed" as const }),
      failureCode: code,
      lastReconciledAt: sql`clock_timestamp()`,
    });
    return { kind: "failed", bindingId, code, retryable };
  }

  private async isDeprovisioning(bindingId: string): Promise<boolean> {
    return (await this.read(bindingId))?.deprovisionRequestedAt != null;
  }
}

function classify(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof PassFailure) return { code: error.code, retryable: error.retryable };
  if (error instanceof OutboundTrunkUnavailableError) return { code: `${error.side}_unavailable`, retryable: true };
  if (error instanceof OutboundTrunkRefusedError) return { code: error.code, retryable: false };
  if (error instanceof OutboundTrunkAmbiguityError) return { code: "outbound_trunk_ambiguous", retryable: false };
  // An object vanished mid-pass: the world changed under us; the next pass re-observes.
  if (error instanceof OutboundTrunkObjectGoneError) return { code: "outbound_trunk_state_changed", retryable: true };
  return { code: "outbound_trunk_reconcile_failed", retryable: true };
}

/** Names a Plivo binding's objects carry: the ownership claim, one pair per generation. */
function plivoNames(bindingId: string) {
  const trunkPrefix = `acalys-outbound-${bindingId}-trunk:g`;
  const credentialPrefix = `acalys-outbound-${bindingId}-auth:g`;
  return {
    trunkPrefix,
    credentialPrefix,
    generation: (generation: number) => ({ trunk: `${trunkPrefix}${generation}`, credential: `${credentialPrefix}${generation}` }),
  };
}
