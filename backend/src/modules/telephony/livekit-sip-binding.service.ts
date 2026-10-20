import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { UnknownKeyVersionError } from "../../common/crypto/encryption-keyring.js";
import { Database } from "../../common/db/database.js";
import { livekitSipBindingOperationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { livekitSipBindings, phoneNumbers } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { randomToken } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { LiveKitProjectResolver } from "../runtime/livekit-project-resolver.service.js";
import { livekitSipBindingSecretAad } from "./livekit-sip-binding-aad.js";
import { LiveKitSipAdminFactory } from "./livekit-sip-admin.factory.js";
import { SipAdminAmbiguityError, type LiveKitSipAdminPort } from "./livekit-sip-admin.port.js";
import {
  parseSipAllowedAddresses, parseSipEndpointHosts, resolveSipEndpointHost,
} from "./livekit-sip-endpoint.js";
import {
  desiredSipSpec, sipBindingUsername, sipObservationMismatches, sipSpecRevision,
  type LiveKitSipDesiredSpec, type SipObservationMismatch,
} from "./livekit-sip-spec.js";

export type SipBindingRow = typeof livekitSipBindings.$inferSelect;

/** The caller's open transaction, so a lock taken here lasts as long as their decision. */
type BindingTransaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * A binding an inbound call may actually be carried by.
 *
 * Every field here is read from PostgreSQL. Nothing on the ringing path asks LiveKit whether a
 * trunk exists, because a caller is waiting: the reconciler's job is to make the local answer
 * true, and the local answer's job is to be instant.
 */
export type ReadySipBinding = {
  readonly id: string;
  readonly projectSource: "platform" | "organization";
  readonly projectCredentialId: string | null;
  readonly projectServerUrl: string;
  readonly sipEndpointHost: string;
  readonly sipUsername: string;
  readonly sipPassword: string;
  readonly remoteInboundTrunkId: string;
  readonly remoteDispatchRuleId: string;
};

export type SipBindingApplyOutcome =
  | { readonly kind: "ready"; readonly bindingId: string }
  | { readonly kind: "degraded"; readonly bindingId: string; readonly mismatches: readonly SipObservationMismatch[] }
  | { readonly kind: "failed"; readonly bindingId: string; readonly code: string }
  | { readonly kind: "absent" };

export type SipBindingReleaseOutcome =
  | { readonly kind: "released"; readonly bindingId: string }
  | { readonly kind: "retained"; readonly bindingId: string; readonly references: number; readonly liveCalls: number }
  | { readonly kind: "failed"; readonly bindingId: string; readonly code: string; readonly retryable: boolean }
  | { readonly kind: "absent" };

/**
 * The long-lived LiveKit SIP configuration for one project, kept true.
 *
 * ## Desired, then observed -- never "we called create and it returned 200"
 *
 * Provisioning is two network writes with no transaction around them and a local write that
 * can be lost between them. A design that recorded success from a call's return value would
 * mark a binding ready whose dispatch rule creation failed, and the first caller would be told
 * to connect to a trunk that routes nowhere.
 *
 * So an apply pass always ends by READING BACK. `observed_revision` is written only when the
 * remote objects were seen to match the desired shape, and the database refuses `ready` unless
 * it equals `desired_revision` -- so the readiness answer cannot outrun the evidence for it.
 *
 * ## Adoption, not creation, is the default
 *
 * Every remote object carries Acalys ownership metadata naming this binding. A pass that finds
 * one adopts it. That is what makes a crash between `createSipInboundTrunk` and the local
 * write recoverable: the retry finds its own trunk instead of creating a second, which the
 * project would reject and which would break every inbound call if it did not.
 */
@Injectable()
export class LiveKitSipBindingService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly projects: LiveKitProjectResolver,
    private readonly admins: LiveKitSipAdminFactory,
  ) {}

  /**
   * The binding an organization's NEW calls should be carried by, creating the row if needed.
   *
   * Local only, and deliberately: it resolves the organization's project, writes what Acalys
   * intends, and leaves reaching LiveKit to `apply`. Nothing here can be slow enough to matter
   * to a caller because nothing here talks to a provider.
   */
  async ensureForOrganization(orgId: string): Promise<{ bindingId: string; created: boolean }> {
    const project = await this.projects.forOrganization(orgId);
    const config = env();
    const endpoint = resolveSipEndpointHost(project.url, parseSipEndpointHosts(config.LIVEKIT_SIP_ENDPOINT_HOSTS));
    if (endpoint.kind === "unknown") {
      // Refused rather than guessed. A hostname invented for a carrier is a call that rings
      // into nothing, and nothing in the system would say why.
      throw new ApiError(
        503,
        "LIVEKIT_SIP_ENDPOINT_UNKNOWN",
        "This deployment does not know the SIP endpoint for that LiveKit project.",
        { projectServerUrl: project.url },
      );
    }

    const credentialId = project.source === "organization" ? project.credentialId ?? null : null;
    /**
     * Adopted by SERVER, not by credential.
     *
     * A LiveKit project has one trunk namespace and may have several API keys, so an
     * organization that brings its own credential for a server another organization already
     * provisioned joins that trunk rather than creating a second one -- LiveKit refuses the
     * second wildcard trunk, and if it did not, every inbound call in the project would fail.
     */
    const existing = await this.liveBindingFor(project.url);
    if (existing) {
      if (await this.administrable(existing)) return { bindingId: existing.id, created: false };
      /**
       * The credential that administers this binding is gone, revoked or undecryptable.
       *
       * Retired rather than repaired in place. Calls already carried by it must keep resolving
       * the binding they froze, and a row whose administering credential silently changed
       * would make "which account created this trunk" unanswerable after the fact. Retiring
       * frees the unique index so the organization asking now can provision the project with
       * a credential that works.
       */
      await this.retire(existing.id);
    }

    const id = newId("livekitSipBinding");
    const sealed = this.encryption.encrypt(randomToken(32), livekitSipBindingSecretAad(id));
    const spec = this.specFor({
      id,
      secretGeneration: 1,
    });
    try {
      await this.database.db.insert(livekitSipBindings).values({
        id,
        // The organization whose credential administers the binding, not an exclusive owner.
        // NULL for the deployment's project, which backs every organization that brought none.
        orgId: project.source === "organization" ? orgId : null,
        projectSource: project.source,
        projectCredentialId: credentialId,
        projectServerUrl: project.url,
        sipEndpointHost: endpoint.host,
        sipUsername: sipBindingUsername(id),
        sipPasswordCiphertext: sealed.ciphertext,
        sipPasswordIv: sealed.iv,
        sipPasswordTag: sealed.tag,
        sipPasswordKeyVersion: sealed.keyVersion,
        secretGeneration: 1,
        desiredRevision: sipSpecRevision(spec),
        status: "pending",
      });
    } catch (error) {
      // Two processes provisioning one project at the same moment. The partial unique index
      // picked a winner; the loser adopts it rather than retrying, because a second live
      // binding for one project is exactly the duplicate wildcard trunk LiveKit refuses.
      if (isPostgresConstraint(error, "23505", ["livekit_sip_bindings_live_project_uidx"])) {
        const winner = await this.liveBindingFor(project.url);
        if (winner) return { bindingId: winner.id, created: false };
      }
      throw error;
    }
    return { bindingId: id, created: true };
  }

  /**
   * Converge one binding onto its desired shape, and record what was OBSERVED.
   *
   * Safe to run concurrently with itself. Two passes both adopt what exists, at most one wins
   * each create, and the loser re-observes and adopts the winner's object -- which is a
   * stronger property than a lease, because a lease can expire while a network call is still
   * in flight and hand a second pass the same crash window.
   */
  async apply(bindingId: string): Promise<SipBindingApplyOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [livekitSipBindingOperationKey(bindingId)]);
      return this.applyLocked(bindingId);
    });
  }

  private async applyLocked(bindingId: string): Promise<SipBindingApplyOutcome> {
    const row = await this.readBinding(bindingId);
    if (!row || row.retiredAt) return { kind: "absent" };

    const spec = this.specFor(row);
    const revision = sipSpecRevision(spec);

    let admin: LiveKitSipAdminPort;
    let password: string;
    try {
      admin = await this.admins.forBinding(row);
      password = this.decryptPassword(row);
    } catch (error) {
      return this.recordFailure(row.id, failureCodeFor(error));
    }

    try {
      /**
       * OBSERVE FIRST, and stand the binding down only if something has to change.
       *
       * The reconciler re-observes every binding on a timer, and the overwhelming majority of
       * those passes find nothing wrong. An earlier version of this method marked the binding
       * `provisioning` before looking -- which, because `isReady()` reads that column, meant
       * every routine sweep refused inbound calls with 503 for the duration of two LiveKit
       * round trips. A healthy deployment would have dropped calls on a schedule.
       *
       * So the read comes first and costs nothing, and `markProvisioning` guards only the work
       * that genuinely makes the trunk or rule unusable while it runs.
       */
      let observation = await admin.observe(bindingId);
      let mismatches = sipObservationMismatches(spec, observation, bindingId);

      if (mismatches.length === 0 && row.status === "ready" && row.observedRevision === revision
        && row.remoteSecretGeneration === row.secretGeneration) {
        // Converged, and it was already recorded as converged. Nothing to write but the fact
        // that it was checked.
        await this.recordObserved(row.id);
        return { kind: "ready", bindingId: row.id };
      }

      await this.markProvisioning(row.id, revision);

      if (!observation.trunk) {
        const trunkId = await this.createTrunk(admin, spec, password, bindingId);
        await this.recordRemote(row.id, { remoteInboundTrunkId: trunkId });
        // The create applied this secret, so that IS the write evidence. Recording it here
        // rather than issuing a redundant update keeps first provisioning to one round trip.
        await this.recordRemoteSecretGeneration(row.id, row.secretGeneration);
        observation = await admin.observe(bindingId);
      }
      if (!observation.trunk) {
        // Created, and still not visible. Reporting ready would be a claim with nothing behind
        // it, so this is a failure the reconciler retries rather than a state to settle in.
        return this.recordFailure(row.id, "sip_trunk_not_observable");
      }

      /**
       * Make the provider hold the credential this binding says it should, BEFORE anything
       * declares the binding answerable.
       *
       * LiveKit does not return an inbound trunk's password, so this is the only evidence
       * available that a rotated secret actually landed. Applying it before the dispatch rule
       * and the readback means a pass that fails here cannot go on to record `ready`.
       */
      await this.applySecret(admin, row, spec, observation.trunk.id, password);

      if (!observation.dispatchRule) {
        const ruleId = await this.createRule(admin, spec, observation.trunk.id, bindingId);
        await this.recordRemote(row.id, { remoteDispatchRuleId: ruleId });
        observation = await admin.observe(bindingId);
      }

      mismatches = sipObservationMismatches(spec, observation, bindingId);
      if (mismatches.length > 0) {
        await this.repair(admin, spec, password, observation, mismatches, bindingId);
        observation = await admin.observe(bindingId);
        mismatches = sipObservationMismatches(spec, observation, bindingId);
      }

      if (mismatches.length > 0) {
        await this.recordDegraded(row.id, mismatches);
        return { kind: "degraded", bindingId: row.id, mismatches };
      }

      await this.recordReady(row.id, revision, {
        remoteInboundTrunkId: observation.trunk!.id,
        remoteDispatchRuleId: observation.dispatchRule!.id,
      });
      return { kind: "ready", bindingId: row.id };
    } catch (error) {
      return this.recordFailure(row.id, failureCodeFor(error));
    }
  }

  /**
   * Write evidence that the provider accepted exactly this generation.
   *
   * Guarded on the generation still being the one that was applied, so a rotation that started
   * while this pass was in flight cannot be credited with a secret it never sent.
   */
  private async recordRemoteSecretGeneration(bindingId: string, generation: number): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      remoteSecretGeneration: generation,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(livekitSipBindings.id, bindingId),
      eq(livekitSipBindings.secretGeneration, generation),
    ));
  }

  /** Record that a converged binding was checked, without touching what it says. */
  private async recordObserved(bindingId: string): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      lastReconciledAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
  }

  /**
   * The binding a NEW call may be admitted against.
   *
   * Deliberately a different question from `usableForFrozenCall` below, and the two must never
   * be answered by one method. This one asks "where should the next call go", so it consults
   * the organization's CURRENT project and refuses a binding that has been retired. The other
   * asks "can the call that already chose this binding still be carried", where the current
   * project is irrelevant and retirement is not a reason to refuse.
   *
   * Everything it needs is proven locally: the row is ready -- which the database refuses
   * without both remote ids, a matching observation, and a credential LiveKit has accepted --
   * the project still resolves to the SAME account the binding names and is still served, and
   * the SIP credential still decrypts. Any one failing is `null`, never a fallback.
   */
  async eligibleBindingForNewCall(orgId: string): Promise<ReadySipBinding | null> {
    let project;
    try {
      project = await this.projects.forOrganization(orgId);
    } catch {
      // Unserved, incomplete or undecryptable project. There is no binding to offer, and
      // offering the platform one would move an organization's media without telling anyone.
      return null;
    }
    const row = await this.liveBindingFor(project.url);
    if (!row || row.status !== "ready") return null;
    if (!row.remoteInboundTrunkId || !row.remoteDispatchRuleId) return null;

    let password: string;
    try {
      password = this.decryptPassword(row);
    } catch {
      return null;
    }
    return {
      id: row.id,
      projectSource: row.projectSource,
      projectCredentialId: row.projectCredentialId,
      projectServerUrl: row.projectServerUrl,
      sipEndpointHost: row.sipEndpointHost,
      sipUsername: row.sipUsername,
      sipPassword: password,
      remoteInboundTrunkId: row.remoteInboundTrunkId,
      remoteDispatchRuleId: row.remoteDispatchRuleId,
    };
  }

  /**
   * The exact binding a call already froze -- if it can still carry one.
   *
   * Never resolved through the organization's current project. A call admitted against one
   * binding keeps it for its whole life, so a customer who changes their LiveKit project
   * between two webhook deliveries does not move a ringing call onto a trunk it never dialled.
   *
   * ## Health is checked, and retirement is not
   *
   * Retirement means "no NEW call may choose this"; it says nothing about whether the calls
   * that already did can still be carried, so it is not a reason to refuse here.
   *
   * Health is. An earlier version returned any binding whose remote ids were still recorded,
   * which meant a call could be answered into a trunk observed to be broken -- and, because
   * the controller's readiness gate had passed against whatever project the organization had
   * moved to since, nothing upstream would have noticed. `status = 'ready'` is the database's
   * own statement that both remote objects match what was wanted and that LiveKit has accepted
   * the current credential. Anything else fails closed, with no fallback to another project.
   */
  async usableForFrozenCall(bindingId: string): Promise<ReadySipBinding | null> {
    const row = await this.readBinding(bindingId);
    if (!row || row.status !== "ready") return null;
    if (!row.remoteInboundTrunkId || !row.remoteDispatchRuleId) return null;
    // The account must still resolve, and to the same project the binding names. A revoked or
    // unserved credential is a binding that cannot carry a call, however healthy the row looks.
    try {
      await this.projects.forFrozenProject(row.orgId ?? "", {
        serverUrl: row.projectServerUrl,
        source: row.projectSource,
        credentialId: row.projectCredentialId,
      });
    } catch {
      return null;
    }
    let password: string;
    try {
      password = this.decryptPassword(row);
    } catch {
      return null;
    }
    return {
      id: row.id,
      projectSource: row.projectSource,
      projectCredentialId: row.projectCredentialId,
      projectServerUrl: row.projectServerUrl,
      sipEndpointHost: row.sipEndpointHost,
      sipUsername: row.sipUsername,
      sipPassword: password,
      remoteInboundTrunkId: row.remoteInboundTrunkId,
      remoteDispatchRuleId: row.remoteDispatchRuleId,
    };
  }

  /**
   * Why nothing here retires a binding when an organization changes project.
   *
   * It would be wrong to. Bindings are keyed by LiveKit SERVER, so the binding an organization
   * is moving away from may still be the one carrying another organization's calls on the same
   * project -- retiring it on one tenant's configuration change would take the other tenant's
   * trunk down. And it is not needed for correctness: a binding stops being chosen the moment
   * the organization's project resolves elsewhere, because selection reads the project first
   * and looks the binding up by its URL.
   *
   * A call that froze the old binding keeps resolving it by id through `frozenBinding`, which
   * is exactly the guarantee retirement was supposed to provide.
   *
   * What is left open, deliberately and recorded as a gate rather than guessed at, is
   * collecting a binding for a project NO organization uses any more. Answering "can any call
   * still require this" needs a scan this slice does not own, and an idle binding costs one
   * row and one reconciliation pass.
   *
   * The one case that does retire is in `ensureForOrganization`: a binding whose administering
   * credential has become unusable is stood down so the project can be provisioned again by a
   * credential that works.
   */

  /**
   * Hold this binding for the duration of an admission, and confirm it can still carry a call.
   *
   * `FOR SHARE` rather than `FOR UPDATE`: concurrent admissions are not in conflict with one
   * another and must not queue behind each other on a busy number. It conflicts with exactly
   * one thing -- the exclusive lock `rotateSecret` takes -- which is what makes the two
   * orderings the only ones possible, and both of them safe.
   *
   * Every readiness condition is re-checked here rather than trusted from the caller's earlier
   * read. That read happened in a different transaction; this one is where the answer has to
   * still be true when the admission commits.
   */
  async lockForAdmissionTx(tx: BindingTransaction, bindingId: string): Promise<boolean> {
    const [row] = await tx.select().from(livekitSipBindings)
      .where(eq(livekitSipBindings.id, bindingId)).limit(1).for("share");
    if (!row) return false;
    return row.retiredAt === null
      && row.status === "ready"
      && row.remoteInboundTrunkId !== null
      && row.remoteDispatchRuleId !== null
      && row.observedRevision !== null
      && row.observedRevision === row.desiredRevision
      // The provider must already hold the credential this call is about to be answered with.
      && row.remoteSecretGeneration === row.secretGeneration;
  }

  /**
   * Rotate this binding's SIP credential, once nothing can still present the old one.
   *
   * ## Why rotation has to be fenced
   *
   * One wildcard trunk means one credential, and an answering document already emitted carries
   * it. Changing what LiveKit expects while a call may still send or replay its INVITE would
   * invalidate a credential the carrier is about to use, and the caller would simply never
   * connect -- with nothing on either side reporting a failure.
   *
   * `active` is drained too. A SIP dialog can be re-challenged on an in-dialog request, and
   * there is no provider evidence here that LiveKit never does; until there is, the
   * conservative answer is the production-safe one.
   *
   * ## The new secret is persisted BEFORE it is applied
   *
   * `secret_generation` advances locally and `remote_secret_generation` does not, which makes
   * the binding unanswerable until the provider accepts it -- the database refuses `ready`
   * while they differ. A lost or ambiguous `UpdateSIPInboundTrunk` response therefore retries
   * the SAME secret rather than generating another, because the one to apply is already
   * durable. Generating a second would leave LiveKit holding a secret nothing recorded.
   */
  async rotateSecret(bindingId: string): Promise<
    | { readonly kind: "rotating"; readonly generation: number }
    | { readonly kind: "deferred"; readonly liveCalls: number }
    | { readonly kind: "absent" }
  > {
    return this.database.db.transaction(async (tx) => {
      /**
       * Exclusive, and taken BEFORE anything is counted.
       *
       * Counting first and locking later is a write skew: an admission that had already read
       * the binding as ready could commit between the count and the stand-down, and the carrier
       * would be handed the old credential moments before the provider is changed. This lock
       * conflicts with the shared one every admission takes, so either the admission commits
       * first and is counted here, or it waits and then finds the binding no longer ready.
       */
      const [row] = await tx.select().from(livekitSipBindings)
        .where(eq(livekitSipBindings.id, bindingId)).limit(1).for("update");
      if (!row) return { kind: "absent" as const };

      const liveCalls = await this.countLiveCallsTx(tx, bindingId);
      if (liveCalls > 0) return { kind: "deferred" as const, liveCalls };

      const generation = row.secretGeneration + 1;
      const sealed = this.encryption.encrypt(randomToken(32), livekitSipBindingSecretAad(bindingId));
      await tx.update(livekitSipBindings).set({
        sipPasswordCiphertext: sealed.ciphertext,
        sipPasswordIv: sealed.iv,
        sipPasswordTag: sealed.tag,
        sipPasswordKeyVersion: sealed.keyVersion,
        secretGeneration: generation,
        // Stood down for NEW calls until the provider has accepted the credential. The database
        // would refuse `ready` anyway; saying so here means no window where it looks answerable.
        status: "provisioning",
        observedRevision: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(livekitSipBindings.id, bindingId));
      return { kind: "rotating" as const, generation };
    });
  }

  /**
   * Delete a binding's remote rule and trunk only when no number or live call can need them.
   *
   * Bindings are project-scoped and may be shared by many numbers and organizations. A phone
   * deletion therefore does not own the trunk merely because it used it. Unknown pre-migration
   * ready registrations are counted conservatively, so old data can keep a binding alive but
   * can never cause a shared production trunk to be deleted underneath another customer.
   */
  async releaseIfUnused(bindingId: string): Promise<SipBindingReleaseOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [livekitSipBindingOperationKey(bindingId)]);
      const [row] = await tx.select().from(livekitSipBindings)
        .where(eq(livekitSipBindings.id, bindingId)).limit(1).for("update");
      if (!row) return { kind: "absent" as const };
      if (row.status === "deleted") return { kind: "released" as const, bindingId };

      const referenceRows = await tx.execute(sql`
        SELECT count(*) FILTER (
                 WHERE deleted_at IS NULL AND telephony_sip_binding_id = ${bindingId}
               )::int AS mapped,
               count(*) FILTER (
                 WHERE deleted_at IS NULL
                   AND registration_status = 'requires_setup'
                   AND telephony_sip_binding_id IS NULL
                   AND carrier_provisioning_status IN ('pending', 'ready')
               )::int AS unknown
          FROM phone_numbers
      `) as unknown as Array<{ mapped: number; unknown: number }>;
      const references = (referenceRows[0]?.mapped ?? 0) + (referenceRows[0]?.unknown ?? 0);
      const liveCalls = await this.countLiveCallsTx(tx, bindingId);
      if (references > 0) {
        return { kind: "retained" as const, bindingId, references, liveCalls };
      }

      await tx.update(livekitSipBindings).set({
        status: "delete_pending",
        retiredAt: row.retiredAt ?? sql`clock_timestamp()`,
        observedRevision: null,
        failureCode: null,
        failureMessage: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(livekitSipBindings.id, bindingId));
      if (liveCalls > 0) {
        // Stand down NEW admissions now, while allowing calls that already froze this binding
        // to drain. The periodic binding sweep includes delete_pending rows and will retry the
        // provider deletion after the final admission/runtime session becomes terminal.
        return { kind: "retained" as const, bindingId, references, liveCalls };
      }

      let admin: LiveKitSipAdminPort;
      try {
        admin = await this.admins.forBinding(row);
        let observation = await admin.observe(bindingId);
        if (observation.dispatchRule) {
          try {
            await admin.deleteDispatchRule(observation.dispatchRule.id);
          } catch {
            // A lost success response is resolved by observation, never by assuming failure.
          }
          observation = await admin.observe(bindingId);
          if (observation.dispatchRule) {
            return await this.recordReleaseFailureTx(tx, bindingId, "sip_dispatch_rule_delete_unconfirmed");
          }
        }
        if (observation.trunk) {
          try {
            await admin.deleteInboundTrunk(observation.trunk.id);
          } catch {
            // Same ambiguous-result rule as dispatch deletion.
          }
          observation = await admin.observe(bindingId);
          if (observation.trunk) {
            return await this.recordReleaseFailureTx(tx, bindingId, "sip_trunk_delete_unconfirmed");
          }
        }
      } catch (error) {
        return await this.recordReleaseFailureTx(tx, bindingId, failureCodeFor(error));
      }

      await tx.update(livekitSipBindings).set({
        status: "deleted",
        remoteInboundTrunkId: null,
        remoteDispatchRuleId: null,
        observedRevision: null,
        failureCode: null,
        failureMessage: null,
        lastReconciledAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(livekitSipBindings.id, bindingId));
      return { kind: "released" as const, bindingId };
    });
  }

  private async recordReleaseFailureTx(
    tx: BindingTransaction,
    bindingId: string,
    code: string,
  ): Promise<SipBindingReleaseOutcome> {
    await tx.update(livekitSipBindings).set({
      status: "delete_pending",
      failureCode: code.slice(0, 128),
      failureMessage: null,
      lastReconciledAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
    return { kind: "failed", bindingId, code, retryable: true };
  }

  /**
   * How many calls on this binding could still present its credential.
   *
   * ## Why `active` alone is not the question
   *
   * The admission state machine makes `active` TERMINAL: an admission that reaches it never
   * transitions again, because this table records the admission and its bridge outcome, while
   * the Call and its runtime session own execution lifetime. Counting `active` as live would
   * therefore mean "any call that EVER connected on this binding" -- so a single successful
   * production call would defer rotation on that project forever.
   *
   * Liveness comes from the canonical source instead. An admission before the bridge completes
   * is live by definition; one that reached `active` is live only while its runtime session
   * still is. A session that has ended or failed leaves a historical `active` admission that
   * must not hold a credential hostage.
   *
   * Everything up to `provisioning` is still counted conservatively, and so is a genuinely live
   * session: a SIP dialog can be re-challenged on an in-dialog request, and there is no
   * provider evidence here that LiveKit never does.
   */
  private async countLiveCallsTx(tx: BindingTransaction, bindingId: string): Promise<number> {
    const rows = await tx.execute(sql`
      SELECT count(*)::int AS live
        FROM inbound_call_admissions a
        LEFT JOIN runtime_sessions rs ON rs.call_id = a.call_id
       WHERE a.sip_binding_id = ${bindingId}
         AND (
           a.state IN ('admitted', 'answer_requested', 'answered', 'provisioning')
           OR (
             a.state = 'active'
             AND rs.state IN ('provisioning', 'ready', 'active')
             AND rs.ended_at IS NULL
           )
         )
    `) as unknown as Array<{ live: number }>;
    return rows[0]?.live ?? 0;
  }

  /**
   * Make LiveKit hold the credential this binding says it should.
   *
   * Applies the secret that is ALREADY persisted, so a retry after an ambiguous response sends
   * the same value again -- an idempotent write, where generating a fresh one would not be.
   * `remote_secret_generation` moves only after the call returns successfully, and moves before
   * anything else is written, so a crash immediately afterwards does not cause a regeneration.
   */
  private async applySecret(
    admin: LiveKitSipAdminPort,
    row: SipBindingRow,
    spec: LiveKitSipDesiredSpec,
    trunkId: string,
    password: string,
  ): Promise<void> {
    if (row.remoteSecretGeneration === row.secretGeneration) return;
    await admin.updateInboundTrunk(trunkId, spec, password);
    await this.recordRemoteSecretGeneration(row.id, row.secretGeneration);
  }

  private async createTrunk(
    admin: LiveKitSipAdminPort,
    spec: LiveKitSipDesiredSpec,
    password: string,
    bindingId: string,
  ): Promise<string> {
    try {
      return (await admin.createInboundTrunk(spec, password)).trunkId;
    } catch (error) {
      // The request may have succeeded with its response lost, and LiveKit permits exactly one
      // wildcard trunk per project -- so retrying blind would either create a duplicate that
      // breaks every inbound call, or fail forever against the trunk we already own.
      const after = await admin.observe(bindingId).catch(() => null);
      if (after?.trunk) return after.trunk.id;
      throw error;
    }
  }

  private async createRule(
    admin: LiveKitSipAdminPort,
    spec: LiveKitSipDesiredSpec,
    trunkId: string,
    bindingId: string,
  ): Promise<string> {
    try {
      return (await admin.createDispatchRule(spec, trunkId)).dispatchRuleId;
    } catch (error) {
      const after = await admin.observe(bindingId).catch(() => null);
      if (after?.dispatchRule) return after.dispatchRule.id;
      throw error;
    }
  }

  /**
   * Bring a drifted binding back to the desired shape.
   *
   * The trunk is updated in place, because deleting it would drop every call currently on it.
   * The rule is REPLACED, because its shape -- callee versus individual, the prefix, the
   * randomisation, which trunk it is scoped to -- is not something LiveKit's field update can
   * change, and a rule only affects calls that arrive after it. Delete precedes create on
   * purpose: two rules with the same trunk and pin combination are rejected as a conflict, so
   * creating first would fail and leave the wrong one in place.
   */
  private async repair(
    admin: LiveKitSipAdminPort,
    spec: LiveKitSipDesiredSpec,
    password: string,
    observation: Awaited<ReturnType<LiveKitSipAdminPort["observe"]>>,
    mismatches: readonly SipObservationMismatch[],
    bindingId: string,
  ): Promise<void> {
    const trunkNeedsRepair = mismatches.some((problem) => problem.startsWith("trunk_"));
    if (trunkNeedsRepair && observation.trunk) {
      await admin.updateInboundTrunk(observation.trunk.id, spec, password);
    }
    const ruleNeedsRepair = mismatches.some((problem) => problem.startsWith("rule_"));
    if (ruleNeedsRepair) {
      if (observation.dispatchRule) await admin.deleteDispatchRule(observation.dispatchRule.id);
      const trunk = observation.trunk ?? (await admin.observe(bindingId)).trunk;
      if (!trunk) throw new SipAdminAmbiguityError("no inbound trunk to scope a dispatch rule to");
      const created = await this.createRule(admin, spec, trunk.id, bindingId);
      await this.recordRemote(bindingId, { remoteDispatchRuleId: created });
    }
  }

  private specFor(row: { id: string; secretGeneration: number }): LiveKitSipDesiredSpec {
    const config = env();
    return desiredSipSpec({
      bindingId: row.id,
      allowedAddresses: parseSipAllowedAddresses(config.LIVEKIT_SIP_ALLOWED_ADDRESSES),
      agentName: config.RUNTIME_AGENT_NAME,
      agentDeployment: config.RUNTIME_AGENT_DEPLOYMENT,
      secretGeneration: row.secretGeneration,
    });
  }

  private async readBinding(bindingId: string): Promise<SipBindingRow | undefined> {
    const [row] = await this.database.db.select().from(livekitSipBindings)
      .where(eq(livekitSipBindings.id, bindingId)).limit(1);
    return row;
  }

  /**
   * The live binding for one LiveKit server.
   *
   * Keyed on the server alone, matching the unique index. The credential identifies which
   * account ADMINISTERS the binding; it does not identify the trunk namespace, and looking up
   * by it would have found nothing for a second organization on the same project and then
   * created the duplicate wildcard trunk this whole design exists to avoid.
   */
  private async liveBindingFor(serverUrl: string): Promise<SipBindingRow | undefined> {
    const [row] = await this.database.db.select().from(livekitSipBindings).where(and(
      eq(livekitSipBindings.projectServerUrl, serverUrl),
      isNull(livekitSipBindings.retiredAt),
    )).limit(1);
    return row;
  }

  /** Whether the account this binding names can still be used to administer it. */
  private async administrable(row: SipBindingRow): Promise<boolean> {
    try {
      await this.projects.forFrozenProject(row.orgId ?? "", {
        serverUrl: row.projectServerUrl,
        source: row.projectSource,
        credentialId: row.projectCredentialId,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stand a binding down for NEW calls, without touching what it says about its health.
   *
   * Retirement answers "may a new call choose this"; `status` answers "does it still work".
   * Overwriting the second while setting the first destroyed the only record of whether the
   * binding could still carry the calls that had already frozen it -- and those calls are the
   * entire reason retirement is not a delete.
   */
  private async retire(bindingId: string): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      retiredAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
  }

  private async markProvisioning(bindingId: string, desiredRevision: string): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      status: "provisioning",
      desiredRevision,
      // Cleared with the status. Leaving it would let a later `ready` be written against
      // evidence gathered for a different desired shape.
      observedRevision: null,
      failureCode: null,
      failureMessage: null,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(livekitSipBindings.id, bindingId),
      isNull(livekitSipBindings.retiredAt),
    ));
  }

  private async recordRemote(
    bindingId: string,
    ids: { remoteInboundTrunkId?: string; remoteDispatchRuleId?: string },
  ): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      ...ids,
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
  }

  private async recordReady(
    bindingId: string,
    revision: string,
    ids: { remoteInboundTrunkId: string; remoteDispatchRuleId: string },
  ): Promise<void> {
    await this.database.db.update(livekitSipBindings).set({
      status: "ready",
      ...ids,
      observedRevision: revision,
      desiredRevision: revision,
      failureCode: null,
      failureMessage: null,
      lastReconciledAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(livekitSipBindings.id, bindingId),
      // A binding retired while this pass was in flight must not come back ready.
      isNull(livekitSipBindings.retiredAt),
    ));
  }

  private async recordDegraded(
    bindingId: string,
    mismatches: readonly SipObservationMismatch[],
  ): Promise<SipBindingApplyOutcome> {
    await this.database.db.update(livekitSipBindings).set({
      status: "degraded",
      observedRevision: null,
      failureCode: "sip_binding_drift",
      // Mismatch codes, which are a closed vocabulary this system defines. No provider text:
      // that is third-party content and this column is read by an operator.
      failureMessage: mismatches.join(","),
      lastReconciledAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
    return { kind: "degraded", bindingId, mismatches };
  }

  private async recordFailure(bindingId: string, code: string): Promise<SipBindingApplyOutcome> {
    await this.database.db.update(livekitSipBindings).set({
      status: "failed",
      observedRevision: null,
      failureCode: code,
      failureMessage: null,
      lastReconciledAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(livekitSipBindings.id, bindingId));
    return { kind: "failed", bindingId, code };
  }

  private decryptPassword(row: SipBindingRow): string {
    try {
      return this.encryption.decrypt({
        ciphertext: row.sipPasswordCiphertext,
        iv: row.sipPasswordIv,
        tag: row.sipPasswordTag,
        keyVersion: row.sipPasswordKeyVersion,
      }, livekitSipBindingSecretAad(row.id));
    } catch (cause) {
      // No cause carried: a decrypt failure's message can quote ciphertext, and this value
      // reaches a durable failure column.
      throw new ApiError(
        503,
        cause instanceof UnknownKeyVersionError
          ? "LIVEKIT_SIP_KEY_VERSION_UNKNOWN"
          : "LIVEKIT_SIP_PASSWORD_UNDECRYPTABLE",
        "The SIP credential for this binding could not be decrypted.",
      );
    }
  }
}

/**
 * A durable, non-identifying reason.
 *
 * Provider messages are deliberately not propagated: they are third-party text that can quote
 * a request, and this value is written to a column an operator reads and a dashboard may show.
 */
function failureCodeFor(error: unknown): string {
  if (error instanceof SipAdminAmbiguityError) return "sip_configuration_ambiguous";
  if (error instanceof ApiError) return error.code.toLowerCase().slice(0, 64);
  return "sip_provisioning_failed";
}
