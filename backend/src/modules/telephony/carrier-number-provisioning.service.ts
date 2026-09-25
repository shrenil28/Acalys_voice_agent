import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { phoneNumbers } from "../../common/db/schema.js";
import { env } from "../../config/env.js";
import { phoneNumberSecretAad } from "../phone-numbers/phone-number-secret.js";
import {
  CarrierNumberGoneError, CarrierPermissionError, CarrierUnavailableError,
  type CarrierNumberAdminPort,
} from "./carrier-number-admin.port.js";
import {
  carrierNumberDesiredState, carrierNumberMismatches, carrierNumberReleasedState, carrierNumberRevision,
} from "./carrier-number-spec.js";
import { TwilioNumberAdminAdapter } from "./twilio-number-admin.adapter.js";

export type CarrierProvisionOutcome =
  | { readonly kind: "ready"; readonly phoneNumberId: string }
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

/** Built per number, because the credential is per number. Replaced in tests. */
export type CarrierAdminFactory = (input: {
  provider: string;
  accountSid: string;
  authToken: string;
}) => CarrierNumberAdminPort;

const defaultCarrierAdminFactory: CarrierAdminFactory = ({ accountSid, authToken }) =>
  new TwilioNumberAdminAdapter(accountSid, authToken);

/**
 * Making the carrier point at Acalys, and knowing whether it does.
 *
 * This is the half of readiness LiveKit cannot answer. A trunk in perfect health carries no
 * calls if the number's voice webhook still names a previous vendor, and the failure is
 * invisible from inside: no request arrives, so nothing logs, and the only symptom is a
 * customer saying their phone does not ring.
 *
 * So the carrier's record is DESIRED and OBSERVED like everything else here, and `ready` is
 * written only after reading the number back. The number's own credential is used -- carrier
 * secrets live in the Phone Number registration domain, which is where the provider registry
 * decided they live, and this service does not introduce a second store for them.
 */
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

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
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
    if (row.provider !== "twilio") {
      // Historical rows can name providers accepted before availability became authoritative.
      // Never pass those credentials to the Twilio adapter merely because it is the only one.
      return this.record(phoneNumberId, "failed", null, "carrier_adapter_unavailable");
    }

    const credentials = this.decryptCredentials(row);
    if (!credentials) {
      return this.record(phoneNumberId, "failed", null, "carrier_credentials_undecryptable");
    }

    const desired = carrierNumberDesiredState({
      publicBaseUrl: config.TELEPHONY_PUBLIC_BASE_URL,
      phoneNumberId,
    });
    const revision = carrierNumberRevision(desired);

    const admin = this.admins({
      provider: row.provider,
      accountSid: credentials.accountSid,
      authToken: credentials.authToken,
    });

    try {
      const before = await admin.observe(row.number);
      if (!before) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");

      if (carrierNumberMismatches(desired, before).length > 0) {
        await admin.apply(before.sid, desired);
      }

      // Read back rather than trusting the write. A partial update, a field the account is not
      // permitted to change, or a concurrent edit from the carrier's console all return
      // success and leave the number configured differently from what was asked.
      const after = await admin.observe(row.number);
      if (!after) return this.record(phoneNumberId, "failed", revision, "carrier_number_absent");
      const mismatches = carrierNumberMismatches(desired, after);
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
    if (row.provider !== "twilio") {
      return { kind: "blocked", phoneNumberId, code: "carrier_adapter_unavailable" };
    }

    const credentials = this.decryptCredentials(row);
    if (!credentials) {
      return { kind: "blocked", phoneNumberId, code: "carrier_credentials_undecryptable" };
    }
    const admin = this.admins({
      provider: row.provider,
      accountSid: credentials.accountSid,
      authToken: credentials.authToken,
    });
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
      if (carrierNumberMismatches(desired, before).length > 0) {
        await admin.apply(before.sid, desired);
      }
      const after = await admin.observe(row.number);
      if (!after) return { kind: "absent", phoneNumberId };
      const mismatches = carrierNumberMismatches(desired, after);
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
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!row) return false;
    const config = env();
    if (config.TELEPHONY_PUBLIC_BASE_URL === "") return false;
    // Recomputed rather than trusted. A deployment whose public base URL changed has numbers
    // still marked ready against the OLD webhook, and the carrier is now calling an address
    // this deployment no longer claims.
    const expected = carrierNumberRevision(carrierNumberDesiredState({
      publicBaseUrl: config.TELEPHONY_PUBLIC_BASE_URL,
      phoneNumberId,
    }));
    return row.status === "ready" && row.observed === expected && row.desired === expected;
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

  private decryptCredentials(row: typeof phoneNumbers.$inferSelect): {
    accountSid: string;
    authToken: string;
  } | null {
    if (!row.providerSecretCiphertext || !row.providerSecretIv || !row.providerSecretTag
      || row.providerSecretKeyVersion === null) {
      return null;
    }
    try {
      const plaintext = this.encryption.decrypt({
        ciphertext: row.providerSecretCiphertext,
        iv: row.providerSecretIv,
        tag: row.providerSecretTag,
        keyVersion: row.providerSecretKeyVersion,
      }, phoneNumberSecretAad(row.orgId, row.id));
      const parsed = JSON.parse(plaintext) as { accountSid?: unknown; authToken?: unknown };
      if (typeof parsed.accountSid !== "string" || typeof parsed.authToken !== "string") return null;
      return { accountSid: parsed.accountSid, authToken: parsed.authToken };
    } catch {
      // No cause carried and nothing logged. A decrypt or parse failure's message can quote
      // ciphertext, and the parsed value here IS an account credential.
      return null;
    }
  }
}
