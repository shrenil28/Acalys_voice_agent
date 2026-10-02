import { createHash } from "node:crypto";
import { telephonyProviderSpec } from "./providers/telephony-provider-specs.js";
import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { phoneNumbers, telephonyCarrierApplications } from "../../common/db/schema.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import {
  CarrierNumberGoneError, CarrierPermissionError, CarrierUnavailableError,
  type CarrierNumberAdminPort,
} from "./carrier-number-admin.port.js";
import {
  carrierNumberDesiredState,
  carrierNumberSmsUrl, carrierNumberMismatches, carrierNumberReleasedState, carrierNumberRevision,
} from "./carrier-number-spec.js";
import {
  applicationRoutedNumberAdminFactory,
  carrierApplicationBinding,
  carrierNumberAdminFactory,
  type ApplicationRoutedNumberAdmin,
} from "./providers/telephony-provider-adapters.js";
import { applicationNumberMismatches, applicationNumberRevision } from "./carrier-application/application-number.js";
import { CarrierApplicationService } from "./carrier-application/carrier-application.service.js";
import { carrierApplicationRevision, carrierApplicationSpec } from "./carrier-application/carrier-application.port.js";
import {
  telephonySupports,
  type TelephonyProviderCredentials,
} from "./providers/telephony-provider-specs.js";

export type CarrierProvisionOutcome =
  | { readonly kind: "ready"; readonly phoneNumberId: string }
  /** Retryable. The carrier path the number routes through is still being built. */
  | { readonly kind: "pending"; readonly phoneNumberId: string; readonly code: string }
  | { readonly kind: "requires_setup"; readonly phoneNumberId: string; readonly code: string }
  | { readonly kind: "failed"; readonly phoneNumberId: string; readonly code: string }
  /** Retryable. The carrier could not be reached, which says nothing about the number. */
  | { readonly kind: "unavailable"; readonly phoneNumberId: string }
  | { readonly kind: "absent" };

export type CarrierReleaseOutcome =
  | { readonly kind: "released"; readonly phoneNumberId: string }
  | { readonly kind: "blocked"; readonly phoneNumberId: string; readonly code: string }
  | { readonly kind: "unavailable"; readonly phoneNumberId: string }
  | { readonly kind: "absent"; readonly phoneNumberId: string };

/** Built per operation from the number's resolved carrier credentials. Replaced in tests. */
export type CarrierAdminFactory = (input: {
  provider: string;
  credentials: TelephonyProviderCredentials;
}) => CarrierNumberAdminPort;

/** The registry's adapter. Callers check `numberProvisioning` first, so absence is a bug. */
const defaultCarrierAdminFactory: CarrierAdminFactory = ({ provider, credentials }) => {
  const factory = carrierNumberAdminFactory(provider);
  if (!factory) throw new Error(`No carrier number adapter is bound for ${provider}.`);
  return factory(credentials);
};

/**
 * Making the carrier point at Acalys, and knowing whether it does.
 *
 * This is the half of readiness LiveKit cannot answer. A trunk in perfect health carries no
 * calls if the number's voice webhook still names a previous vendor, and the failure is
 * invisible from inside: no request arrives, so nothing logs, and the only symptom is a
 * customer saying their phone does not ring.
 *
 * So the carrier's record is DESIRED and OBSERVED like everything else here, and `ready` is
 * written only after reading the number back. Credentials come from the number's carrier
 * account, or from its legacy per-number envelope until that has been migrated.
 */
/** The fixed revision of a customer-routed number: there is no carrier configuration to hash. */
export function customerRoutedRevision(provider: string): string {
  return createHash("sha256").update(JSON.stringify(["customer-routed-number.v1", provider]), "utf8").digest("hex");
}

@Injectable()
export class CarrierNumberProvisioningService {
  /**
   * How a carrier client is built, as a replaceable property rather than a constructor
   * argument.
   *
   * Nest resolves constructor parameters by their emitted type, and a function type erases to
   * `Function` -- which the container cannot provide. More importantly, the integration suite
   * swaps this on the container's own instance, which is the same seam the inbound telephony
   * transport uses: the object under test is the one production wired, with exactly one
   * collaborator exchanged.
   */
  admins: CarrierAdminFactory = defaultCarrierAdminFactory;

  /** For carriers whose numbers route by naming an application (Telnyx). Replaced in tests. */
  applicationNumbers: (input: { provider: string; credentials: TelephonyProviderCredentials }) => ApplicationRoutedNumberAdmin =
    ({ provider, credentials }) => {
      const factory = applicationRoutedNumberAdminFactory(provider);
      if (!factory) throw new Error(`No application-routed number adapter is bound for ${provider}.`);
      return factory(credentials);
    };

  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly applications: CarrierApplicationService,
  ) {}

  async provision(orgId: string, phoneNumberId: string): Promise<CarrierProvisionOutcome> {
    const [row] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!row) return { kind: "absent" };

    const config = env();
    if (config.TELEPHONY_PUBLIC_BASE_URL === "") {
      // Nothing correct can be written to the carrier without knowing the URL it should call.
      // Writing a relative or guessed one would point a live number at nowhere.
      return this.record(phoneNumberId, "requires_setup", null, "telephony_public_base_url_unset");
    }
    if (!row.number) {
      return this.record(phoneNumberId, "failed", null, "carrier_number_missing");
    }
    if (row.registrationStatus !== "requires_setup") {
      // `legacy` numbers predate credential-bearing registration and hold no provider secret,
      // so there is no account to authenticate against. Not a failure -- there is simply
      // nothing Acalys is able to configure.
      return this.record(phoneNumberId, "requires_setup", null, "carrier_credentials_absent");
    }
    if (!telephonySupports(row.provider, "numberProvisioning")) {
      // Historical rows can name providers accepted before availability became authoritative.
      // Never pass those credentials to another provider's adapter merely because one exists.
      return this.record(phoneNumberId, "failed", null, "carrier_adapter_unavailable");
    }

    const credentials = (await this.credentials.resolve(row))?.credentials;
    if (!credentials) {
      return this.record(phoneNumberId, "failed", null, "carrier_credentials_undecryptable");
    }
    if (carrierApplicationBinding(row.provider)) return this.provisionThroughApplication(row, credentials);
    if (telephonyProviderSpec(row.provider)?.routedByCustomer) return this.provisionCustomerRouted(row);

    const voice = carrierNumberDesiredState({
      publicBaseUrl: config.TELEPHONY_PUBLIC_BASE_URL,
      phoneNumberId,
      smsEnabled: row.smsEnabled,
    });
    const revision = carrierNumberRevision(voice);
    const ourSmsUrl = carrierNumberSmsUrl(config.TELEPHONY_PUBLIC_BASE_URL, phoneNumberId);

    const admin = this.admins({ provider: row.provider, credentials });

    try {
      const before = await admin.observe(row.number);
      if (!before) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");

      // SMS turned off: take back Acalys' own SMS route, and only that. Anything else there is
      // somebody else's and stays.
      const ownsSms = before.smsUrl !== undefined && before.smsUrl !== ""
        && (before.smsUrl === ourSmsUrl || before.smsUrl === row.carrierOwnedSmsUrl);
      const desired = !row.smsEnabled && ownsSms ? { ...voice, smsUrl: "" } : voice;

      if (carrierNumberMismatches(desired, before).length > 0) {
        await admin.apply(before.sid, desired);
      }

      // Read back rather than trusting the write. A partial update, a field the account is not
      // permitted to change, or a concurrent edit from the carrier's console all return
      // success and leave the number configured differently from what was asked.
      const after = await admin.observe(row.number);
      if (!after) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      // Voice decides readiness; an SMS route the carrier did not keep is recorded beside it.
      const mismatches = carrierNumberMismatches(desired, after).filter((mismatch) => mismatch !== "sms_url");
      if (mismatches.length > 0) {
        return this.record(
          phoneNumberId, "requires_setup", revision, `carrier_config_not_applied:${mismatches[0]}`,
        );
      }

      await this.database.db.update(phoneNumbers).set({
        carrierProvisioningStatus: "ready",
        carrierDesiredRevision: revision,
        carrierObservedRevision: revision,
        // Persist the exact provider identity, not merely its hash. Deployment URLs rotate;
        // deletion still has to recognize and remove the route the previous deployment wrote.
        carrierOwnedVoiceUrl: after.voiceUrl,
        carrierOwnedStatusCallback: after.statusCallback,
        carrierOwnedSmsUrl: row.smsEnabled && after.smsUrl === ourSmsUrl ? ourSmsUrl : null,
        carrierFailureCode: null,
        carrierReconciledAt: sql`clock_timestamp()`,
      }).where(eq(phoneNumbers.id, phoneNumberId));
      return { kind: "ready", phoneNumberId };
    } catch (error) {
      if (error instanceof CarrierPermissionError) {
        // A person has to act. Recorded as `requires_setup` rather than `failed` so it is not
        // buried in a retry queue that can never succeed.
        return this.record(phoneNumberId, "requires_setup", revision, "carrier_permission_denied");
      }
      if (error instanceof CarrierNumberGoneError) {
        return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      }
      if (error instanceof CarrierUnavailableError) {
        // Says nothing about the number. The previous observed state is left exactly as it was
        // -- a reachable number does not become unreachable because we could not ask.
        await this.database.db.update(phoneNumbers).set({
          carrierReconciledAt: sql`clock_timestamp()`,
        }).where(eq(phoneNumbers.id, phoneNumberId));
        return { kind: "unavailable", phoneNumberId };
      }
      return this.record(phoneNumberId, "failed", revision, "carrier_provisioning_failed");
    }
  }

  /**
   * Remove every Acalys routing authority from a deleted registration and read it back.
   *
   * The encrypted credential is deliberately still present when this runs. The caller erases
   * it only after `released`/`absent`; permission and availability failures retain the only
   * authority capable of retrying or repairing the remote configuration.
   */
  async release(orgId: string, phoneNumberId: string): Promise<CarrierReleaseOutcome> {
    const [row] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
    )).limit(1);
    if (!row || row.registrationStatus !== "requires_setup" || !row.number) {
      return { kind: "absent", phoneNumberId };
    }
    if (!row.deletedAt || !row.deletionRequestedAt || row.deprovisionedAt) {
      return { kind: "blocked", phoneNumberId, code: "deletion_not_pending" };
    }
    if (!telephonySupports(row.provider, "numberProvisioning")) {
      return { kind: "blocked", phoneNumberId, code: "carrier_adapter_unavailable" };
    }

    const credentials = (await this.credentials.resolve(row))?.credentials;
    if (!credentials) {
      return { kind: "blocked", phoneNumberId, code: "carrier_credentials_undecryptable" };
    }
    if (carrierApplicationBinding(row.provider)) return this.releaseFromApplication(row, credentials);
    // Acalys configured nothing at the customer's PBX, so there is nothing of its own to undo.
    if (telephonyProviderSpec(row.provider)?.routedByCustomer) return { kind: "released", phoneNumberId };
    const admin = this.admins({ provider: row.provider, credentials });
    const desired = carrierNumberReleasedState();
    try {
      const before = await admin.observe(row.number);
      // A number absent from this account cannot still route through its configuration here.
      if (!before) return { kind: "absent", phoneNumberId };
      const ownershipCandidates = [];
      if (row.carrierOwnedVoiceUrl && row.carrierOwnedStatusCallback) {
        ownershipCandidates.push({
          ...carrierNumberReleasedState(),
          voiceUrl: row.carrierOwnedVoiceUrl,
          statusCallback: row.carrierOwnedStatusCallback,
        });
      }
      const config = env();
      if (config.TELEPHONY_PUBLIC_BASE_URL !== "") {
        ownershipCandidates.push(carrierNumberDesiredState({
          publicBaseUrl: config.TELEPHONY_PUBLIC_BASE_URL,
          phoneNumberId,
        }));
      }
      const owned = ownershipCandidates.find((candidate) =>
        before.voiceUrl === candidate.voiceUrl || before.statusCallback === candidate.statusCallback,
      );
      if (!owned) {
        // Imported and deleted before provisioning, or deliberately repointed by its owner.
        // Clearing that record would destroy somebody else's route, not detach Acalys.
        return { kind: "released", phoneNumberId };
      }
      const ownershipDrift = carrierNumberMismatches(owned, before);
      if (ownershipDrift.length > 0) {
        // We own at least one route but no longer own the complete observed configuration.
        // A whole-record update could erase a concurrent application/trunk or another vendor's
        // fallback, so retain credentials and require reconciliation rather than guessing.
        return {
          kind: "blocked",
          phoneNumberId,
          code: `carrier_release_drift:${ownershipDrift[0]}`,
        };
      }
      // Acalys' own SMS route goes with it; a vendor's SMS route on a voice-released number stays.
      const ourSms = config.TELEPHONY_PUBLIC_BASE_URL !== "" ? carrierNumberSmsUrl(config.TELEPHONY_PUBLIC_BASE_URL, phoneNumberId) : null;
      const releasing = before.smsUrl && (before.smsUrl === ourSms || before.smsUrl === row.carrierOwnedSmsUrl)
        ? { ...desired, smsUrl: "" }
        : desired;
      if (carrierNumberMismatches(releasing, before).length > 0) {
        await admin.apply(before.sid, releasing);
      }
      const after = await admin.observe(row.number);
      if (!after) return { kind: "absent", phoneNumberId };
      const mismatches = carrierNumberMismatches(releasing, after);
      return mismatches.length === 0
        ? { kind: "released", phoneNumberId }
        : { kind: "blocked", phoneNumberId, code: `carrier_release_not_applied:${mismatches[0]}` };
    } catch (error) {
      if (error instanceof CarrierNumberGoneError) return { kind: "absent", phoneNumberId };
      if (error instanceof CarrierUnavailableError) return { kind: "unavailable", phoneNumberId };
      if (error instanceof CarrierPermissionError) {
        return { kind: "blocked", phoneNumberId, code: "carrier_release_permission_denied" };
      }
      return { kind: "blocked", phoneNumberId, code: "carrier_release_failed" };
    }
  }

  /**
   * Whether the carrier will actually deliver this number's calls to us.
   *
   * Local only. Half of the inbound readiness answer, and the half nothing else can supply.
   */
  async isCarrierReady(orgId: string, phoneNumberId: string): Promise<boolean> {
    const [row] = await this.database.db.select({
      status: phoneNumbers.carrierProvisioningStatus,
      desired: phoneNumbers.carrierDesiredRevision,
      observed: phoneNumbers.carrierObservedRevision,
      provider: phoneNumbers.provider,
      accountId: phoneNumbers.telephonyProviderAccountId,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!row) return false;
    const config = env();
    if (config.TELEPHONY_PUBLIC_BASE_URL === "") return false;
    if (telephonyProviderSpec(row.provider)?.routedByCustomer) {
      const expected = customerRoutedRevision(row.provider);
      return row.status === "ready" && row.observed === expected && row.desired === expected;
    }
    if (carrierApplicationBinding(row.provider)) {
      // Ready only while the application the number names is itself ready against THIS
      // deployment's events URL, recomputed rather than trusted, like the Twilio voice URL.
      const connectionId = row.accountId ? await this.readyApplicationId(row.provider, row.accountId) : null;
      if (!connectionId) return false;
      const expected = applicationNumberRevision(row.provider, { connectionId });
      return row.status === "ready" && row.observed === expected && row.desired === expected;
    }
    // Recomputed rather than trusted. A deployment whose public base URL changed has numbers
    // still marked ready against the OLD webhook, and the carrier is now calling an address
    // this deployment no longer claims.
    const expected = carrierNumberRevision(carrierNumberDesiredState({
      publicBaseUrl: config.TELEPHONY_PUBLIC_BASE_URL,
      phoneNumberId,
    }));
    return row.status === "ready" && row.observed === expected && row.desired === expected;
  }

  /**
   * A number that reaches Acalys through the account's application: its `connection_id` names
   * the application, and nothing on the number diverts calls first. The application comes
   * first -- a number pointed at an application that does not exist yet rings nowhere.
   */
  private async provisionThroughApplication(
    row: typeof phoneNumbers.$inferSelect,
    credentials: TelephonyProviderCredentials,
  ): Promise<CarrierProvisionOutcome> {
    const phoneNumberId = row.id;
    if (!row.telephonyProviderAccountId || !row.number) {
      return this.record(phoneNumberId, "failed", null, "carrier_account_required");
    }
    const application = await this.liveApplication(row.telephonyProviderAccountId);
    if (!application) {
      await this.applications.ensureForAccount(row.orgId, row.telephonyProviderAccountId);
      return this.pending(phoneNumberId, "carrier_application_pending");
    }
    if (application.status === "failed" || application.status === "degraded") {
      // The application needs a person (a refused key, a setting it cannot change); the number
      // cannot be ready before it is, and retrying the number fixes neither.
      return this.record(phoneNumberId, "requires_setup", null, `carrier_application_${application.status}`);
    }
    const connectionId = await this.readyApplicationId(row.provider, row.telephonyProviderAccountId);
    if (!connectionId) return this.pending(phoneNumberId, "carrier_application_pending");

    const desired = { connectionId };
    const revision = applicationNumberRevision(row.provider, desired);
    const admin = this.applicationNumbers({ provider: row.provider, credentials });
    try {
      const before = await admin.observe(row.number);
      if (!before) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      if (applicationNumberMismatches(desired, before).some((code) => code !== "number_status")) {
        await admin.apply(before, desired);
      }
      // Read back rather than trusting the writes.
      const after = await admin.observe(row.number);
      if (!after) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      const mismatches = applicationNumberMismatches(desired, after);
      if (mismatches.length > 0) {
        return this.record(phoneNumberId, "requires_setup", revision, `carrier_config_not_applied:${mismatches[0]}`);
      }
      await this.database.db.update(phoneNumbers).set({
        carrierProvisioningStatus: "ready",
        carrierDesiredRevision: revision,
        carrierObservedRevision: revision,
        carrierOwnedConnectionId: connectionId,
        carrierFailureCode: null,
        carrierReconciledAt: sql`clock_timestamp()`,
      }).where(eq(phoneNumbers.id, phoneNumberId));
      return { kind: "ready", phoneNumberId };
    } catch (error) {
      if (error instanceof CarrierPermissionError) return this.record(phoneNumberId, "requires_setup", revision, "carrier_permission_denied");
      if (error instanceof CarrierNumberGoneError) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      if (error instanceof CarrierUnavailableError) {
        await this.database.db.update(phoneNumbers).set({ carrierReconciledAt: sql`clock_timestamp()` })
          .where(eq(phoneNumbers.id, phoneNumberId));
        return { kind: "unavailable", phoneNumberId };
      }
      return this.record(phoneNumberId, "failed", revision, "carrier_provisioning_failed");
    }
  }

  /**
   * Detach a deleted number from Acalys' application -- only if it still names it. A number
   * its owner has pointed elsewhere since is somebody else's route, and is left alone.
   */
  private async releaseFromApplication(
    row: typeof phoneNumbers.$inferSelect,
    credentials: TelephonyProviderCredentials,
  ): Promise<CarrierReleaseOutcome> {
    const phoneNumberId = row.id;
    const admin = this.applicationNumbers({ provider: row.provider, credentials });
    const owned = new Set([row.carrierOwnedConnectionId].filter((id): id is string => !!id));
    if (row.telephonyProviderAccountId) {
      const application = await this.liveApplication(row.telephonyProviderAccountId);
      if (application?.remoteApplicationId) owned.add(application.remoteApplicationId);
    }
    try {
      const before = await admin.observe(row.number!);
      if (!before) return { kind: "absent", phoneNumberId };
      if (!owned.has(before.connectionId)) return { kind: "released", phoneNumberId };
      await admin.apply(before, { connectionId: "" });
      const after = await admin.observe(row.number!);
      if (!after) return { kind: "absent", phoneNumberId };
      return after.connectionId === ""
        ? { kind: "released", phoneNumberId }
        : { kind: "blocked", phoneNumberId, code: "carrier_release_not_applied:connection_id" };
    } catch (error) {
      if (error instanceof CarrierNumberGoneError) return { kind: "absent", phoneNumberId };
      if (error instanceof CarrierUnavailableError) return { kind: "unavailable", phoneNumberId };
      if (error instanceof CarrierPermissionError) return { kind: "blocked", phoneNumberId, code: "carrier_release_permission_denied" };
      return { kind: "blocked", phoneNumberId, code: "carrier_release_failed" };
    }
  }

  private async liveApplication(accountId: string) {
    const [application] = await this.database.db.select().from(telephonyCarrierApplications).where(and(
      eq(telephonyCarrierApplications.telephonyProviderAccountId, accountId),
      isNull(telephonyCarrierApplications.deletedAt),
      isNull(telephonyCarrierApplications.deprovisionRequestedAt),
    )).limit(1);
    return application;
  }

  /**
   * The carrier id of the account's application when it is ready for THIS deployment: its
   * observed revision must be the one the current events URL and settings produce.
   */
  private async readyApplicationId(_provider: string, accountId: string): Promise<string | null> {
    return this.applications.readyRemoteApplicationId(accountId);
  }


  /**
   * A number the customer routes from their own PBX: Acalys has nothing to write on that side,
   * so the carrier half is ready by construction -- the SIP half (the trunk trusting that PBX)
   * was built and read back before this ran. Whether the dialplan really sends the number is
   * something only a call can show.
   */
  private async provisionCustomerRouted(row: typeof phoneNumbers.$inferSelect): Promise<CarrierProvisionOutcome> {
    const revision = customerRoutedRevision(row.provider);
    await this.database.db.update(phoneNumbers).set({
      carrierProvisioningStatus: "ready",
      carrierDesiredRevision: revision,
      carrierObservedRevision: revision,
      carrierOwnedConnectionId: null,
      carrierFailureCode: null,
      carrierReconciledAt: sql`clock_timestamp()`,
    }).where(eq(phoneNumbers.id, row.id));
    return { kind: "ready", phoneNumberId: row.id };
  }

  private async pending(phoneNumberId: string, code: string): Promise<CarrierProvisionOutcome> {
    await this.database.db.update(phoneNumbers).set({
      carrierProvisioningStatus: "pending",
      carrierObservedRevision: null,
      carrierFailureCode: code,
      carrierReconciledAt: sql`clock_timestamp()`,
    }).where(eq(phoneNumbers.id, phoneNumberId));
    return { kind: "pending", phoneNumberId, code };
  }

  private async record(
    phoneNumberId: string,
    status: "requires_setup" | "failed",
    revision: string | null,
    code: string,
  ): Promise<CarrierProvisionOutcome> {
    await this.database.db.update(phoneNumbers).set({
      carrierProvisioningStatus: status,
      ...(revision ? { carrierDesiredRevision: revision } : {}),
      // Cleared alongside the status. An observed revision left behind would let the CHECK
      // constraint's evidence rule be satisfied by a measurement taken before the failure.
      carrierObservedRevision: null,
      carrierFailureCode: code.slice(0, 128),
      carrierReconciledAt: sql`clock_timestamp()`,
    }).where(eq(phoneNumbers.id, phoneNumberId));
    return status === "requires_setup"
      ? { kind: "requires_setup", phoneNumberId, code }
      : { kind: "failed", phoneNumberId, code };
  }
}
