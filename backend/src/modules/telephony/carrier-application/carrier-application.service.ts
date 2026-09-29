import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { EncryptionService } from "../../../common/crypto/encryption.service.js";
import { carrierApplicationOperationKey, lockTextKeys } from "../../../common/db/advisory-lock.js";
import { Database } from "../../../common/db/database.js";
import { isPostgresConstraint } from "../../../common/db/postgres-error.js";
import { telephonyCarrierApplications, telephonyProviderAccounts } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { newId } from "../../../common/security/ids.js";
import { env } from "../../../config/env.js";
import { decryptTelephonyProviderAccount } from "../../telephony-provider-accounts/telephony-provider-account-store.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../outbound/outbound-trunk.port.js";
import { carrierApplicationBinding } from "../providers/telephony-provider-adapters.js";
import type { TelephonyProviderCredentials } from "../providers/telephony-provider-specs.js";
import {
  TELEPHONY_CARRIER_APPLICATION_APPLY_JOB_KIND,
  TELEPHONY_CARRIER_APPLICATION_DEPROVISION_JOB_KIND,
} from "../telephony-jobs.js";
import { enqueueCarrierApplicationJob } from "./carrier-application-jobs.js";
import { LiveKitSipBindingService } from "../livekit-sip-binding.service.js";
import {
  carrierApplicationRevision,
  carrierApplicationSpec,
  carrierSipDestination,
  type CarrierApplicationDesiredSpec,
  type CarrierApplicationPort,
} from "./carrier-application.port.js";

type Row = typeof telephonyCarrierApplications.$inferSelect;
type Insert = typeof telephonyCarrierApplications.$inferInsert;
type Changes = { [Column in keyof Insert]?: Insert[Column] | SQL };

export type CarrierApplicationOutcome =
  | { readonly kind: "ready"; readonly applicationId: string }
  | { readonly kind: "degraded"; readonly applicationId: string; readonly code: string }
  | { readonly kind: "deleted"; readonly applicationId: string }
  | { readonly kind: "failed"; readonly applicationId: string; readonly code: string; readonly retryable: boolean }
  | { readonly kind: "absent" };

export type CarrierApplicationFactory = (input: {
  provider: string;
  credentials: TelephonyProviderCredentials;
}) => CarrierApplicationPort;

class PassFailure extends Error {
  constructor(public readonly code: string, public readonly retryable: boolean) {
    super(code);
  }
}

/**
 * Converges the call-control application Acalys owns in each carrier account that needs one.
 *
 * The carrier offers no idempotency key for creating an application, so the pattern is the
 * outbound trunk's: every pass OBSERVES first (by the carrier id once adopted, otherwise by the
 * owned name) and creates only what it has just seen to be absent. A create whose response was
 * lost is found by name on the next pass and adopted, never duplicated; two applications with
 * the owned name are ambiguity, which stops and waits for a person. Settings are read back after
 * every write, so `ready` is written only on evidence.
 */
@Injectable()
export class CarrierApplicationService {
  /** Replaceable in tests, like the other carrier seams. */
  applications: CarrierApplicationFactory = ({ provider, credentials }) => {
    const binding = carrierApplicationBinding(provider);
    if (!binding) throw new PassFailure("carrier_application_adapter_unavailable", false);
    return binding.adapter(credentials);
  };

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly sipBindings: LiveKitSipBindingService,
  ) {}

  /**
   * The carrier id of the account's live application whatever its state, or null. For teardown
   * of things that hang off it (Exotel's outbound credentials), which must not wait on readiness.
   */
  async remoteApplicationId(accountId: string): Promise<string | null> {
    return (await this.live(accountId))?.remoteApplicationId ?? null;
  }

  /**
   * The carrier id of the account's application when it is ready for THIS deployment right now:
   * its observed revision must be the one the current events URL, settings and -- for a
   * SIP-routed carrier -- the organization's current LiveKit SIP host produce. Recomputed, never
   * trusted, so a moved public URL or project reads as not ready rather than as live.
   */
  async readyRemoteApplicationId(accountId: string): Promise<string | null> {
    const row = await this.live(accountId);
    if (!row || row.status !== "ready" || !row.remoteApplicationId) return null;
    const binding = carrierApplicationBinding(row.providerKey);
    if (!binding) return null;
    let spec: CarrierApplicationDesiredSpec;
    try {
      spec = await this.spec(row);
    } catch {
      return null;
    }
    return row.observedRevision === carrierApplicationRevision(row.providerKey, binding.settingsVersion, spec)
      ? row.remoteApplicationId : null;
  }

  /**
   * The account's live application, created locally (with its first apply job) if absent.
   * Nothing here reaches the carrier.
   */
  async ensureForAccount(orgId: string, accountId: string): Promise<{ applicationId: string; created: boolean }> {
    const [account] = await this.database.db.select({ providerKey: telephonyProviderAccounts.providerKey })
      .from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.id, accountId),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1);
    if (!account) throw new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "Telephony provider account not found.");
    const binding = carrierApplicationBinding(account.providerKey);
    if (!binding) {
      throw new ApiError(409, "TELEPHONY_CARRIER_APPLICATION_UNAVAILABLE", "This telephony provider does not use a carrier application.");
    }
    const existing = await this.live(accountId);
    if (existing) return { applicationId: existing.id, created: false };

    const id = newId("telephonyCarrierApplication");
    // A SIP-routed application's destination may not be resolvable yet (the organization's SIP
    // binding is converged first); the first pass computes the real revision either way.
    const revision = await this.spec({ id, providerKey: account.providerKey, orgId })
      .then((spec) => carrierApplicationRevision(account.providerKey, binding.settingsVersion, spec))
      .catch(() => "unresolved");
    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(telephonyCarrierApplications).values({
          id,
          orgId,
          providerKey: account.providerKey as "telnyx",
          telephonyProviderAccountId: accountId,
          desiredRevision: revision,
        });
        await enqueueCarrierApplicationJob(tx, orgId, id, TELEPHONY_CARRIER_APPLICATION_APPLY_JOB_KIND);
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "telephony_carrier_applications_live_uidx")) {
        const winner = await this.live(accountId);
        if (winner) return { applicationId: winner.id, created: false };
      }
      throw error;
    }
    return { applicationId: id, created: true };
  }

  /** Converge one application, or finish its teardown when deprovisioning was requested. */
  async apply(applicationId: string): Promise<CarrierApplicationOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [carrierApplicationOperationKey(applicationId)]);
      const row = await this.read(applicationId);
      if (!row || row.deletedAt) return { kind: "absent" as const };
      return row.deprovisionRequestedAt ? this.deprovisionLocked(row) : this.applyLocked(row);
    });
  }

  /** Irreversibly ask for teardown. Idempotent; the worker performs it. */
  async requestDeprovision(applicationId: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(telephonyCarrierApplications)
        .where(eq(telephonyCarrierApplications.id, applicationId)).limit(1).for("update");
      if (!row || row.deletedAt || row.deprovisionRequestedAt) return;
      await tx.update(telephonyCarrierApplications).set({
        deprovisionRequestedAt: sql`clock_timestamp()`,
        status: "deprovisioning",
        failureCode: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyCarrierApplications.id, row.id));
      await enqueueCarrierApplicationJob(tx, row.orgId, row.id, TELEPHONY_CARRIER_APPLICATION_DEPROVISION_JOB_KIND);
    });
  }

  /** Claim live applications whose last pass is older than the window, for the periodic sweep. */
  async claimForReconciliation(limit: number, staleAfterMs: number): Promise<string[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE telephony_carrier_applications
         SET last_reconciled_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM telephony_carrier_applications
          WHERE deleted_at IS NULL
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

  private async applyLocked(row: Row): Promise<CarrierApplicationOutcome> {
    try {
      const binding = carrierApplicationBinding(row.providerKey);
      if (!binding) throw new PassFailure("carrier_application_adapter_unavailable", false);
      const spec = await this.spec(row);
      const revision = carrierApplicationRevision(row.providerKey, binding.settingsVersion, spec);
      if (revision !== row.desiredRevision) {
        await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
      }
      const port = await this.port(row);

      let observed = await this.observe(port, row, spec);
      if (observed && observed.drift.length === 0 && row.status === "ready" && row.observedRevision === revision) {
        await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready", applicationId: row.id };
      }
      await this.update(row.id, { status: "provisioning", failureCode: null });

      if (!observed) {
        const { id } = await port.create(spec);
        // Recorded before anything else can fail, so a later failure cannot orphan it.
        await this.update(row.id, { remoteApplicationId: id });
        observed = await port.get(id, spec);
        if (!observed) throw new PassFailure("carrier_application_not_observable", true);
      } else {
        if (row.remoteApplicationId !== observed.id) await this.update(row.id, { remoteApplicationId: observed.id });
        if (observed.drift.length > 0) {
          await port.update(observed.id, spec);
          observed = await port.get(observed.id, spec);
          if (!observed) throw new PassFailure("carrier_application_not_observable", true);
        }
      }

      if (observed.drift.length > 0) {
        const code = `drift:${observed.drift[0]}`;
        await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "degraded", applicationId: row.id, code };
      }
      await this.update(row.id, {
        status: "ready",
        observedRevision: revision,
        failureCode: null,
        lastReconciledAt: sql`clock_timestamp()`,
      });
      return { kind: "ready", applicationId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /** Remove the remote application, confirmed by observing its absence, then mark it deleted. */
  private async deprovisionLocked(row: Row): Promise<CarrierApplicationOutcome> {
    try {
      const port = await this.port(row);
      // Teardown finds the application by name; the destination is irrelevant to deleting it,
      // and an organization whose SIP binding is gone must still be able to release its trunk.
      const spec = await this.spec(row, { forTeardown: true });
      const observed = await this.observe(port, row, spec);
      if (observed) await port.delete(observed.id);
      if (await port.find(spec)) throw new PassFailure("carrier_application_teardown_incomplete", true);
      await this.update(row.id, { status: "deleted", deletedAt: sql`clock_timestamp()`, failureCode: null });
      return { kind: "deleted", applicationId: row.id };
    } catch (error) {
      return this.fail(row.id, error);
    }
  }

  /**
   * By the adopted carrier id first. An id that no longer resolves means the application was
   * deleted at the carrier; the name is then the only claim left, and a fresh application is
   * created if it finds nothing.
   */
  private async observe(port: CarrierApplicationPort, row: Row, spec: CarrierApplicationDesiredSpec) {
    if (row.remoteApplicationId) {
      const byId = await port.get(row.remoteApplicationId, spec);
      if (byId) return byId;
      // Gone at the carrier: this row is no longer ready, whatever it said -- the database would
      // refuse `ready` without the id it rests on.
      await this.update(row.id, {
        remoteApplicationId: null,
        ...(row.status === "ready" || row.status === "degraded" ? { status: "provisioning" as const } : {}),
      });
    }
    return port.find(spec);
  }

  private async spec(
    row: { id: string; providerKey: string; orgId: string },
    options: { forTeardown?: boolean } = {},
  ): Promise<CarrierApplicationDesiredSpec> {
    const base = env().TELEPHONY_PUBLIC_BASE_URL;
    if (base === "") throw new PassFailure("telephony_public_base_url_unset", false);
    const input = { applicationId: row.id, provider: row.providerKey, publicBaseUrl: base };
    if (!carrierApplicationBinding(row.providerKey)?.sipRouted || options.forTeardown) return carrierApplicationSpec(input);
    // The organization's CURRENT project: an application points new calls where new calls go.
    const sip = await this.sipBindings.eligibleBindingForNewCall(row.orgId);
    if (!sip) throw new PassFailure("sip_binding_not_ready", true);
    return carrierApplicationSpec({ ...input, sipDestination: carrierSipDestination(sip.sipEndpointHost) });
  }

  private async port(row: Row): Promise<CarrierApplicationPort> {
    const [account] = await this.database.db.select().from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.id, row.telephonyProviderAccountId),
      eq(telephonyProviderAccounts.orgId, row.orgId),
      eq(telephonyProviderAccounts.providerKey, row.providerKey),
      isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1);
    if (!account) throw new PassFailure("carrier_account_unavailable", false);
    let credentials: TelephonyProviderCredentials;
    try {
      credentials = decryptTelephonyProviderAccount(this.encryption, account);
    } catch {
      throw new PassFailure("carrier_credentials_undecryptable", false);
    }
    return this.applications({ provider: row.providerKey, credentials });
  }

  private async live(accountId: string): Promise<Row | undefined> {
    const [row] = await this.database.db.select().from(telephonyCarrierApplications).where(and(
      eq(telephonyCarrierApplications.telephonyProviderAccountId, accountId),
      isNull(telephonyCarrierApplications.deletedAt),
      isNull(telephonyCarrierApplications.deprovisionRequestedAt),
    )).limit(1);
    return row;
  }

  private async read(applicationId: string): Promise<Row | undefined> {
    const [row] = await this.database.db.select().from(telephonyCarrierApplications)
      .where(eq(telephonyCarrierApplications.id, applicationId)).limit(1);
    return row;
  }

  private async update(applicationId: string, values: Changes): Promise<void> {
    await this.database.db.update(telephonyCarrierApplications)
      .set({ ...values, updatedAt: sql`clock_timestamp()` })
      .where(eq(telephonyCarrierApplications.id, applicationId));
  }

  private async fail(applicationId: string, error: unknown): Promise<CarrierApplicationOutcome> {
    const { code, retryable } = classify(error);
    const deprovisioning = (await this.read(applicationId))?.deprovisionRequestedAt != null;
    await this.update(applicationId, {
      ...(deprovisioning ? {} : { status: "failed" as const }),
      failureCode: code,
      lastReconciledAt: sql`clock_timestamp()`,
    });
    return { kind: "failed", applicationId, code, retryable };
  }
}

function classify(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof PassFailure) return { code: error.code, retryable: error.retryable };
  if (error instanceof OutboundTrunkUnavailableError) return { code: "carrier_unavailable", retryable: true };
  if (error instanceof OutboundTrunkRefusedError) return { code: error.code, retryable: false };
  if (error instanceof OutboundTrunkAmbiguityError) return { code: "carrier_application_ambiguous", retryable: false };
  if (error instanceof OutboundTrunkObjectGoneError) return { code: "carrier_application_state_changed", retryable: true };
  return { code: "carrier_application_reconcile_failed", retryable: true };
}
