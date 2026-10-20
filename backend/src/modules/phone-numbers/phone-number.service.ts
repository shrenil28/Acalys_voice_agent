import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import {
  assistants,
  auditEvents,
  idempotencyKeys,
  livekitSipBindings,
  organizationCredentials,
  phoneNumberServerHeaders,
  phoneNumbers,
  providerCatalogEntries,
  squads,
  telephonyCarrierApplications,
} from "../../common/db/schema.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import {
  TELEPHONY_NUMBER_DEPROVISION_JOB_KIND,
  TELEPHONY_NUMBER_PROVISION_JOB_KIND,
} from "../telephony/telephony-jobs.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import {
  importInlineCredentials,
  type ImportPhoneNumber,
  type PhoneNumberList,
  type UpdatePhoneNumber,
} from "./phone-number.schemas.js";
import { telephonyProviderSpec, telephonySupports } from "../telephony/providers/telephony-provider-specs.js";
import { numberSmsCapabilities } from "../messaging/messaging-endpoints.js";
import {
  e164Country, e164SenderClass, smsUsable, type SmsProviderCapabilities, type SmsRegistrationType,
} from "../messaging/sms-capabilities.js";
import type { SmsSenderClass } from "../messaging/sms-domain.js";
import { SmsProviderRegistry } from "../messaging/sms-provider-registry.js";
import { carrierApplicationBinding } from "../telephony/providers/telephony-provider-adapters.js";
import { enqueueOutboundTrunkRefreshForAccountTx } from "../telephony/outbound/outbound-trunk-jobs.js";
import { requeueBlockedReleasesTx } from "../telephony/number-release-jobs.js";
import { BLOCKED_DESTINATION_PREFIXES } from "../telephony/outbound/outbound-calling-policy.js";
import { isEmergencyNumber } from "../telephony/emergency-numbers.js";
import {
  assertCarrierVerifierIsReal,
  CARRIER_CREDENTIAL_VERIFIER,
  type CarrierCredentialVerifier,
  type CarrierCredentialVerificationOutcome,
} from "../telephony/providers/carrier-credential-verifier.js";
import { phoneNumberServerHeaderAad } from "./phone-number-secret.js";
import {
  adoptTelephonyProviderAccount,
  lockTelephonyProviderAccountForUse,
  recordMatchingTelephonyProviderAccountVerification,
} from "../telephony-provider-accounts/telephony-provider-account-store.js";
import { hasCapability } from "../credentials/credential-policy.js";
import { providerSupportsPhoneNumberRegistration } from "../provider-catalog/provider-registry.js";
import {
  DEFAULT_PHONE_NUMBER_SERVER,
  mergePhoneNumberServerPatch,
  phoneNumberServerToInput,
  presentPhoneNumberServer,
  PhoneNumberServerSchema,
  readStoredPhoneNumberServer,
  toStoredPhoneNumberServer,
} from "./phone-number-server.schemas.js";
import type { InboundTarget } from "./phone-number.schemas.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Row = typeof phoneNumbers.$inferSelect;
type Context = { principal: Principal; requestId?: string };
type PhoneEvent = "phone_number.registered" | "phone_number.updated" | "phone_number.deleted";

/**
 * The route in the shape the API accepts it, not two nullable columns a caller must reassemble.
 *
 * Derived from which id is set rather than from a stored discriminator. The mutual-exclusion
 * CHECK guarantees at most one is ever non-null, so this mapping is total and cannot disagree
 * with the row; a separate "kind" column would be a second value saying the same thing, and
 * the two could drift.
 */
function presentInboundTarget(row: Row) {
  if (row.inboundAssistantId !== null) return { kind: "assistant" as const, assistantId: row.inboundAssistantId };
  if (row.inboundSquadId !== null) return { kind: "squad" as const, squadId: row.inboundSquadId };
  return { kind: "none" as const };
}

/**
 * What a customer must put into their own system for a carrier that delivers calls as SIP: the
 * Acalys SIP host their PBX dials (or their carrier's trunk points at), and the SID of the trunk
 * Acalys owns in their carrier account (Exotel's App Bazaar flow dials `sip:<trunk SID>`).
 * Both are identifiers, never secrets, and null for every carrier that asks for nothing.
 */
export type PhoneNumberRouting = { sipHost: string | null; trunkSid: string | null };
const NO_ROUTING: PhoneNumberRouting = { sipHost: null, trunkSid: null };

/**
 * What SMS can do on a number: its provider, its country and its sender class, from the SMS
 * provider registry. What the dashboard offers instead of a provider name.
 */
export type PresentedSmsCapability = {
  available: boolean;
  inbound: boolean;
  outbound: boolean;
  deliveryReceipts: boolean;
  country: string | null;
  senderClass: SmsSenderClass;
  registrationType: SmsRegistrationType;
  certification: SmsProviderCapabilities["certification"];
};

export function presentSmsCapability(registry: SmsProviderRegistry, provider: string, number: string | null): PresentedSmsCapability {
  const capabilities = numberSmsCapabilities(registry, provider, number);
  return {
    available: smsUsable(capabilities),
    inbound: capabilities.inbound,
    outbound: capabilities.outbound,
    deliveryReceipts: capabilities.deliveryReceipts,
    country: number ? e164Country(number) : null,
    senderClass: number ? e164SenderClass(number) : "unknown",
    registrationType: capabilities.registrationType,
    certification: capabilities.certification,
  };
}

export function presentPhoneNumber(row: Row, routing: PhoneNumberRouting = NO_ROUTING, sms: PresentedSmsCapability | null = null) {
  return {
    id: row.id, provider: row.provider, number: row.number ?? row.sipUri ?? "", label: row.name,
    smsEnabled: row.smsEnabled,
    /** What SMS can do on this number; null only where no registry was consulted. */
    smsCapability: sms,
    revision: row.revision, status: row.registrationStatus,
    /** The one named state of this number (0139), derived by the database from the row. */
    lifecycle: row.lifecycle,
    /**
     * Why the release has not finished, while it has not. `retryable` false means Acalys has
     * stopped trying until the owner fixes the cause and asks again. A closed Acalys code.
     */
    release: row.releaseFailureCode === null ? null : {
      failureCode: row.releaseFailureCode,
      retryable: row.releaseFailureRetryable === true,
    },
    inboundTarget: presentInboundTarget(row),
    fallbackDestination: row.fallbackDestination,
    // Header values are never echoed; the view carries names and order only.
    server: presentPhoneNumberServer(readStoredPhoneNumberServer(row.server), row.serverCredentialId),
    hasProviderCredentials: row.providerSecretCiphertext !== null || row.telephonyProviderAccountId !== null,
    /** Null only for registrations still holding a legacy per-number envelope. */
    providerAccountId: row.telephonyProviderAccountId,
    /**
     * Whether the CARRIER will actually deliver this number's calls here.
     *
     * Presented because the failure it reports is invisible from the customer's side: a
     * credential without permission to reconfigure the number leaves the line pointing at a
     * previous vendor, no request ever arrives, and the only symptom is a phone that does not
     * ring. `status` above answers a different question -- whether Acalys holds credentials.
     *
     * The failure code is Acalys' own closed vocabulary. No carrier text is propagated into
     * it: that is third-party content and can quote an authenticated request.
     */
    telephony: {
      status: row.carrierProvisioningStatus,
      failureCode: row.carrierFailureCode,
      routing,
    },
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class PhoneNumberService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(CARRIER_CREDENTIAL_VERIFIER) private readonly carrierVerifier: CarrierCredentialVerifier,
    private readonly smsProviders: SmsProviderRegistry,
  ) {}

  /** Whether SMS can be turned on for this number: the one capability source, never a provider name. */
  private smsAvailable(provider: string, number: string | null): boolean {
    return smsUsable(numberSmsCapabilities(this.smsProviders, provider, number));
  }

  private present(row: Row, routing?: PhoneNumberRouting) {
    return presentPhoneNumber(row, routing, presentSmsCapability(this.smsProviders, row.provider, row.number));
  }

  async list(orgId: string, query: PhoneNumberList) {
    const filters: SQL[] = [eq(phoneNumbers.orgId, orgId)];
    // Named lifecycles replace the not-removed filter: `releasing` and `release_blocked` are
    // removed numbers, and the schema refuses `released`, so nothing released is ever listed.
    filters.push(query.lifecycle ? inArray(phoneNumbers.lifecycle, query.lifecycle) : isNull(phoneNumbers.deletedAt));
    if (query.after) filters.push(lt(phoneNumbers.id, query.after));
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
      filters.push(sql`(${phoneNumbers.name} ILIKE ${pattern} OR ${phoneNumbers.number} ILIKE ${pattern})`);
    }
    const rows = await this.database.db.select().from(phoneNumbers).where(and(...filters))
      .orderBy(desc(phoneNumbers.id)).limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const routing = await this.routingFor(page);
    return { items: page.map((row) => this.present(row, routing.get(row.id))),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null };
  }

  async get(orgId: string, id: string) {
    const [row] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id), isNull(phoneNumbers.deletedAt),
    ));
    if (!row) throw Errors.notFound("phone_number");
    return this.present(row, (await this.routingFor([row])).get(row.id));
  }

  /**
   * The SIP details a customer configures on their side, for the numbers whose carrier delivers
   * calls as SIP (a customer's PBX, Exotel's trunk). One query per kind of fact, however many
   * numbers: the host is the one the number's own SIP binding carries, and the trunk SID is the
   * remote id of the trunk Acalys owns in the number's carrier account.
   */
  private async routingFor(rows: Row[]): Promise<Map<string, PhoneNumberRouting>> {
    const result = new Map<string, PhoneNumberRouting>();
    const sipDelivered = rows.filter((row) =>
      telephonyProviderSpec(row.provider)?.routedByCustomer === true || carrierApplicationBinding(row.provider)?.sipRouted === true);
    if (sipDelivered.length === 0) return result;

    const bindingIds = [...new Set(sipDelivered.map((row) => row.telephonySipBindingId).filter((id): id is string => id !== null))];
    const hosts = new Map<string, string>();
    if (bindingIds.length > 0) {
      for (const binding of await this.database.db.select({ id: livekitSipBindings.id, host: livekitSipBindings.sipEndpointHost })
        .from(livekitSipBindings).where(inArray(livekitSipBindings.id, bindingIds))) {
        hosts.set(binding.id, binding.host);
      }
    }
    const trunkAccounts = [...new Set(sipDelivered
      .filter((row) => carrierApplicationBinding(row.provider)?.sipRouted === true)
      .map((row) => row.telephonyProviderAccountId).filter((id): id is string => id !== null))];
    const trunks = new Map<string, string>();
    if (trunkAccounts.length > 0) {
      for (const application of await this.database.db.select({
        accountId: telephonyCarrierApplications.telephonyProviderAccountId,
        remoteId: telephonyCarrierApplications.remoteApplicationId,
      }).from(telephonyCarrierApplications).where(and(
        inArray(telephonyCarrierApplications.telephonyProviderAccountId, trunkAccounts),
        isNull(telephonyCarrierApplications.deletedAt),
      ))) {
        if (application.remoteId) trunks.set(application.accountId, application.remoteId);
      }
    }
    for (const row of sipDelivered) {
      result.set(row.id, {
        sipHost: row.telephonySipBindingId ? hosts.get(row.telephonySipBindingId) ?? null : null,
        trunkSid: carrierApplicationBinding(row.provider)?.sipRouted === true && row.telephonyProviderAccountId
          ? trunks.get(row.telephonyProviderAccountId) ?? null : null,
      });
    }
    return result;
  }

  async register(orgId: string, input: ImportPhoneNumber, context: Context, rawKey: string) {
    let key: string;
    try { key = validateIdempotencyKey(rawKey); } catch { throw Errors.validation({ idempotencyKey: "Use 1–255 visible ASCII characters." }); }
    // The digest detects drift without retaining the credential-bearing request body.
    const hash = requestHash(input);
    const route = `POST /dashboard/v1/phone-numbers:${context.principal.actorId}`;

    // Completed retries replay before mutable catalogue state or any outbound carrier call.
    const [replay] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, route),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (replay) {
      if (replay.requestHash !== hash) {
        throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different registration.");
      }
      return replay.responseBody as ReturnType<typeof presentPhoneNumber>;
    }

    let inlineVerification: CarrierCredentialVerificationOutcome | undefined;
    const inlineCredentials = importInlineCredentials(input);
    if (inlineCredentials) {
      const [catalogue] = await this.database.db.select({ enabled: providerCatalogEntries.enabled })
        .from(providerCatalogEntries).where(and(
          eq(providerCatalogEntries.kind, "phone"),
          eq(providerCatalogEntries.providerKey, input.provider),
        )).limit(1);
      if (
        catalogue?.enabled !== true
        || !providerSupportsPhoneNumberRegistration(input.provider)
        || !telephonySupports(input.provider, "credentialValidation")
      ) {
        throw Errors.conflict(
          "PHONE_NUMBER_PROVIDER_UNAVAILABLE",
          "This deployment has not certified phone-number registration for that provider.",
        );
      }
      assertCarrierVerifierIsReal(this.carrierVerifier);
      inlineVerification = await this.carrierVerifier.verify({
        provider: input.provider,
        credentials: inlineCredentials,
      });
      if (inlineVerification.outcome === "rejected") {
        // Persist the authoritative verdict when these exact credentials already belong to an
        // account. This commits before the registration itself is refused.
        await this.database.db.transaction((tx) => recordMatchingTelephonyProviderAccountVerification(
          tx,
          this.encryption,
          {
            orgId,
            provider: input.provider,
            credentials: inlineCredentials,
            verification: inlineVerification!,
            actor: context.principal.authType === "session"
              ? { type: "user", id: context.principal.actorId }
              : { type: "api_key", id: context.principal.actorId },
            requestId: context.requestId,
            origin: "phone_number_registration",
          },
        ));
        throw new ApiError(
          422,
          "TELEPHONY_PROVIDER_CREDENTIALS_REJECTED",
          "The carrier rejected these credentials, so the phone number was not registered.",
          { failureCode: inlineVerification.failureCode },
        );
      }
    }
    try {
      return await this.database.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
        await tx.delete(idempotencyKeys).where(and(eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.key, key), sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
        const [prior] = await tx.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.orgId, orgId),
          eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
        if (prior) {
          if (prior.requestHash !== hash) throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different registration.");
          return prior.responseBody as ReturnType<typeof presentPhoneNumber>;
        }
        const [catalogue] = await tx.select({ enabled: providerCatalogEntries.enabled })
          .from(providerCatalogEntries).where(and(
            eq(providerCatalogEntries.kind, "phone"),
            eq(providerCatalogEntries.providerKey, input.provider),
          )).limit(1);
        if (!providerSupportsPhoneNumberRegistration(input.provider) || catalogue?.enabled !== true) {
          throw Errors.conflict(
            "PHONE_NUMBER_PROVIDER_UNAVAILABLE",
            "This deployment has not certified phone-number registration for that provider.",
          );
        }
        const smsRequested = "smsEnabled" in input && input.smsEnabled;
        if (smsRequested && !this.smsAvailable(input.provider, input.number)) {
          throw Errors.conflict(
            "PHONE_NUMBER_CAPABILITY_UNAVAILABLE",
            "SMS is not available for this phone provider in the current deployment.",
          );
        }
        const [existing] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.number, input.number), isNull(phoneNumbers.deletedAt),
        ));
        if (existing) throw Errors.conflict("PHONE_NUMBER_EXISTS", "This number is already registered in this organization.");
        const telephonyProviderAccountId = await this.resolveProviderAccount(
          tx, orgId, input, context, inlineVerification,
        );
        const id = newId("phoneNumber");
        const [row] = await tx.insert(phoneNumbers).values({ id, orgId, provider: input.provider,
          number: input.number, name: input.label, smsEnabled: smsRequested,
          registrationStatus: "requires_setup",
          /**
           * Written with the row, not after it.
           *
           * `pending` says provisioning was ASKED for, which is a different fact from
           * `not_provisioned` -- and the response is rendered from THIS row, so setting it in
           * a follow-up statement would return a status that was already stale by the time it
           * was serialised.
           */
          carrierProvisioningStatus: "pending",
          telephonyProviderAccountId,
        }).returning();
        const result = this.present(row!);
        // A registered number is one Acalys is now responsible for answering, so the carrier
        // has to be told to send its calls here and the project's SIP configuration has to
        // exist. Enqueued in THIS transaction: a job without the number could not find it, and
        // a number without the job would sit unreachable with nothing scheduled to fix it.
        await this.enqueueTelephonyProvisioning(tx, orgId, id);
        // A new caller ID for the account's outbound trunks, if it has any.
        await enqueueOutboundTrunkRefreshForAccountTx(tx, orgId, telephonyProviderAccountId);
        await this.event(tx, context, orgId, id, "phone_number.registered");
        await tx.insert(idempotencyKeys).values({ id: newId("idempotency"), orgId, route, key, requestHash: hash,
          resourceType: "phone_number", resourceId: id, responseStatus: 201, responseBody: result,
          expiresAt: sql`clock_timestamp() + interval '24 hours'`,
        });
        return result;
      });
    } catch (error) {
      /**
       * BOTH unique indexes, because the older one fires first.
       *
       * `phone_numbers_org_number_uidx` (0011) covers (org_id, number) wherever a number exists,
       * so it is strictly broader than the registration index added here and wins the race. The
       * pre-check above catches the sequential case; only concurrent registrations reach an
       * index at all, and they were reaching the wrong catch and escaping as INTERNAL_ERROR.
       */
      if (isPostgresConstraint(error, "23505", [
        "phone_numbers_registered_number_uidx",
        "phone_numbers_org_number_uidx",
      ])) {
        throw Errors.conflict("PHONE_NUMBER_EXISTS", "This number is already registered in this organization.");
      }
      throw error;
    }
  }

  /**
   * The carrier account a new registration will authenticate through.
   *
   * Registration no longer writes a private credential envelope onto the number: that copy is
   * what made every number a separate secret to rotate. A named account must be this
   * organization's, active and of the same provider; inline credentials resolve to the account
   * already holding exactly them, or a new one, in this same transaction.
   */
  private async resolveProviderAccount(
    tx: Transaction,
    orgId: string,
    input: ImportPhoneNumber,
    context: Context,
    verification?: CarrierCredentialVerificationOutcome,
  ): Promise<string> {
    if (!telephonySupports(input.provider, "carrierAccount")) {
      // Only reachable if import is enabled for a provider before its carrier accounts are.
      throw Errors.conflict(
        "PHONE_NUMBER_PROVIDER_UNAVAILABLE",
        "This deployment has not certified phone-number registration for that provider.",
      );
    }
    if ("providerAccountId" in input && input.providerAccountId !== undefined) {
      const account = await lockTelephonyProviderAccountForUse(tx, {
        orgId, accountId: input.providerAccountId, provider: input.provider,
      });
      // Also the answer for another organization's id, so ids cannot be probed across tenants.
      if (!account) throw Errors.notFound("telephony_provider_account");
      if (account.verificationStatus === "failed") {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_CREDENTIALS_FAILED",
          "The selected carrier account has failed credential verification. Rotate or verify it before use.",
        );
      }
      return account.id;
    }
    const credentials = importInlineCredentials(input);
    if (!credentials) {
      throw Errors.validation({ providerAccountId: "Provide providerAccountId or this provider's credentials." });
    }
    const { accountId, verificationStatus } = await adoptTelephonyProviderAccount(tx, this.encryption, {
      orgId,
      provider: input.provider,
      credentials,
      actor: context.principal.authType === "session"
        ? { type: "user", id: context.principal.actorId }
        : { type: "api_key", id: context.principal.actorId },
      requestId: context.requestId,
      origin: "phone_number_registration",
      verification,
    });
    if (verificationStatus === "failed") {
      throw Errors.conflict(
        "TELEPHONY_PROVIDER_ACCOUNT_CREDENTIALS_FAILED",
        "The matching carrier account has failed credential verification. Rotate or verify it before use.",
      );
    }
    return accountId;
  }

  async update(orgId: string, id: string, input: UpdatePhoneNumber, revision: number, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lock(tx, orgId, id, revision);
      // Turning SMS off is always a no-op-safe write; turning it on needs an implemented SMS
      // capability for the number's provider, country and sender class, and an operator-enabled
      // catalogue row.
      if (input.smsEnabled === true) {
        const [catalogue] = await tx.select({ enabled: providerCatalogEntries.enabled })
          .from(providerCatalogEntries).where(and(
            eq(providerCatalogEntries.kind, "phone"),
            eq(providerCatalogEntries.providerKey, row.provider),
          )).limit(1);
        if (!this.smsAvailable(row.provider, row.number) || catalogue?.enabled !== true) {
          throw Errors.conflict(
            "PHONE_NUMBER_CAPABILITY_UNAVAILABLE",
            "SMS is not available for this phone provider in the current deployment.",
          );
        }
      }

      if (input.fallbackDestination && input.fallbackDestination !== row.fallbackDestination) {
        await this.assertFallbackDestination(tx, orgId, row, input.fallbackDestination);
      }

      const routing = input.inboundTarget
        ? await this.resolveInboundTarget(tx, orgId, input.inboundTarget)
        : { inboundAssistantId: row.inboundAssistantId, inboundSquadId: row.inboundSquadId };

      const server = input.server ? await this.applyServerPatch(tx, orgId, id, row, input.server) : null;

      const [next] = await tx.update(phoneNumbers).set({
        name: input.label ?? row.name,
        smsEnabled: input.smsEnabled ?? row.smsEnabled,
        inboundAssistantId: routing.inboundAssistantId,
        inboundSquadId: routing.inboundSquadId,
        fallbackDestination: input.fallbackDestination ?? row.fallbackDestination,
        ...(server ? { server: server.stored, serverCredentialId: server.credentialId } : {}),
        // Same reason as registration: the response is rendered from this row, so a route
        // change that re-arms provisioning has to say so here rather than in a later statement.
        ...(input.inboundTarget
          ? {
              carrierProvisioningStatus: "pending" as const,
              carrierObservedRevision: null,
              carrierFailureCode: null,
            }
          : {}),
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id))).returning();
      /**
       * Re-converge when the ROUTE changed, not on every edit.
       *
       * A label change does not alter what the carrier or LiveKit must be configured with, and
       * enqueueing on it would put two provider round trips behind every rename. Routing is
       * the field that turns a number into one Acalys must be able to answer.
       */
      // Turning SMS on or off changes who handles the number's texts. Re-converged WITHOUT the
      // number going back to `pending`: its voice configuration (what calls are judged ready by)
      // is unchanged, so calls keep flowing while the job sets or takes back the SMS route.
      const smsChanged = input.smsEnabled !== undefined && input.smsEnabled !== row.smsEnabled;
      if (input.inboundTarget || smsChanged) await this.enqueueTelephonyProvisioning(tx, orgId, id);
      await this.event(tx, context, orgId, id, "phone_number.updated");
      return this.present(next!);
    });
  }

  /**
   * Confirm the Assistant or Squad a number is being pointed at can actually answer it.
   *
   * The composite foreign keys already make a cross-organization route unwritable, but a
   * foreign key cannot express "not soft-deleted", and a raw violation would surface as a 500
   * rather than a usable validation error. The row is locked FOR SHARE so a concurrent delete
   * cannot land between this check and the write that depends on it.
   *
   * Not-found is returned for another organization's target as well as for one that does not
   * exist, so the response cannot be used to probe which ids are real in someone else's tenant.
   */
  private async resolveInboundTarget(tx: Transaction, orgId: string, target: InboundTarget) {
    if (target.kind === "assistant") {
      const [assistant] = await tx.select({ id: assistants.id }).from(assistants)
        .where(and(
          eq(assistants.id, target.assistantId),
          eq(assistants.orgId, orgId),
          isNull(assistants.deletedAt),
        ))
        .limit(1).for("share");
      if (!assistant) throw Errors.notFound("assistant");
      return { inboundAssistantId: target.assistantId, inboundSquadId: null };
    }
    if (target.kind === "squad") {
      const [squad] = await tx.select({ id: squads.id }).from(squads)
        .where(and(
          eq(squads.id, target.squadId),
          eq(squads.orgId, orgId),
          isNull(squads.deletedAt),
        ))
        .limit(1).for("share");
      if (!squad) throw Errors.notFound("squad");
      return { inboundAssistantId: null, inboundSquadId: target.squadId };
    }
    return { inboundAssistantId: null, inboundSquadId: null };
  }

  /**
   * Merge, validate and persist a Server URL patch, including its encrypted header values.
   *
   * The merge happens against STORED configuration and the result is validated whole, because
   * the cross-field rules cannot be judged on a fragment: whether an `Authorization` header
   * conflicts depends on whether a credential ends up attached, which the patch alone does not
   * know.
   */
  private async applyServerPatch(
    tx: Transaction,
    orgId: string,
    id: string,
    row: Row,
    patch: NonNullable<UpdatePhoneNumber["server"]>,
  ) {
    const current = phoneNumberServerToInput(readStoredPhoneNumberServer(row.server), row.serverCredentialId);
    const config = PhoneNumberServerSchema.parse(mergePhoneNumberServerPatch(current, patch));
    await this.assertServerCredentialUsable(tx, orgId, config.credentialId);

    const values = await this.resolveHeaderValues(tx, orgId, id, config.headers);

    // Rewritten rather than diffed: a header set is small, and delete-then-insert is the only
    // ordering that cannot collide with the (phone_number_id, position) unique index when
    // headers are reordered within one statement.
    await tx.delete(phoneNumberServerHeaders)
      .where(and(eq(phoneNumberServerHeaders.orgId, orgId), eq(phoneNumberServerHeaders.phoneNumberId, id)));
    if (values.length) {
      await tx.insert(phoneNumberServerHeaders).values(values.map((header, position) => {
        const encrypted = this.encryption.encrypt(header.value, phoneNumberServerHeaderAad(orgId, id));
        return {
          phoneNumberId: id, orgId, name: header.name, position,
          valueCiphertext: encrypted.ciphertext, valueIv: encrypted.iv,
          valueTag: encrypted.tag, keyVersion: encrypted.keyVersion,
        };
      }));
    }

    return { stored: toStoredPhoneNumberServer(config), credentialId: config.credentialId };
  }

  /**
   * Work out the header values to store, given what the caller submitted.
   *
   * Values are write-only: a read returns "" because the stored value is encrypted and never
   * echoed. A caller editing an unrelated setting therefore round-trips blank values, and
   * treating those as "clear this header" would silently destroy working credentials on an
   * unrelated save. An empty submitted value means KEEP what is stored; removing a header is
   * expressed by dropping its name from the list, which is visible in the dashboard.
   */
  private async resolveHeaderValues(
    tx: Transaction,
    orgId: string,
    id: string,
    submitted: { name: string; value: string }[],
  ): Promise<{ name: string; value: string }[]> {
    const blanks = submitted.some((header) => header.value === "");
    const stored = blanks ? await this.readHeaderValues(tx, orgId, id) : new Map<string, string>();
    return submitted.map((header) => ({
      name: header.name,
      value: header.value !== "" ? header.value : (stored.get(header.name) ?? ""),
    }));
  }

  private async readHeaderValues(tx: Transaction, orgId: string, id: string): Promise<Map<string, string>> {
    const rows = await tx.select().from(phoneNumberServerHeaders)
      .where(and(eq(phoneNumberServerHeaders.orgId, orgId), eq(phoneNumberServerHeaders.phoneNumberId, id)));
    const values = new Map<string, string>();
    for (const header of rows) {
      values.set(header.name, this.encryption.decrypt({
        ciphertext: header.valueCiphertext, iv: header.valueIv, tag: header.valueTag, keyVersion: header.keyVersion,
      }, phoneNumberServerHeaderAad(orgId, id)));
    }
    return values;
  }

  /**
   * Confirm a Server URL credential may actually be used by this organization.
   *
   * Same reasoning as the Assistant's Runtime Server: the composite foreign key makes a
   * cross-organization reference unwritable, but it cannot express "not soft-deleted", and a
   * third-party provider key cannot authenticate an arbitrary outbound request to the
   * customer's own server -- attaching one would produce a configuration that silently fails
   * to authenticate at delivery time.
   */
  private async assertServerCredentialUsable(tx: Transaction, orgId: string, credentialId: string | null) {
    if (credentialId === null) return;
    const [credential] = await tx.select({
      id: organizationCredentials.id,
      family: organizationCredentials.family,
      providerKey: organizationCredentials.providerKey,
      kind: organizationCredentials.kind,
    }).from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, credentialId),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1).for("share");
    if (!credential) throw Errors.notFound("credential");

    if (!hasCapability(
      { family: credential.family, providerKey: credential.providerKey, kind: credential.kind },
      "runtime_server_auth",
    )) {
      throw Errors.validation({
        "server.credentialId": "This credential cannot authenticate Server URL requests.",
      });
    }
  }

  async remove(orgId: string, id: string, revision: number, context: Context) {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lock(tx, orgId, id, revision);
      // Header values are secret material of the same kind as the carrier credentials, so
      // removal erases them too. A soft delete leaves the row in place, and ON DELETE CASCADE
      // never fires for it -- header ciphertext would otherwise outlive the registration that
      // gave it meaning, with nothing left able to read or rotate it.
      await tx.delete(phoneNumberServerHeaders)
        .where(and(eq(phoneNumberServerHeaders.orgId, orgId), eq(phoneNumberServerHeaders.phoneNumberId, id)));
      await tx.update(phoneNumbers).set({
        deletedAt: sql`clock_timestamp()`,
        deletionRequestedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
        revision: row.revision + 1,
        // The carrier credential is intentionally retained. The deprovision worker needs it to
        // clear and read back the remote route, and migration 0102 refuses erase-first deletion.
        carrierProvisioningStatus: "pending",
        carrierFailureCode: null,
        // The configuration is released with the registration: a detached credential can then
        // be deleted, and a removed number stops holding a route to a live Assistant.
        server: DEFAULT_PHONE_NUMBER_SERVER, serverCredentialId: null,
        inboundAssistantId: null, inboundSquadId: null, fallbackDestination: "",
      }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id)));
      // Provider outages can outlast an ordinary provisioning retry window. Keep teardown
      // authority durable for roughly the full bounded-backoff horizon before operator review.
      await this.enqueueTelephonyJob(tx, orgId, id, TELEPHONY_NUMBER_DEPROVISION_JOB_KIND, 100);
      // The number stops being a caller ID; the account's last number tears its trunks down.
      if (row.telephonyProviderAccountId) {
        await enqueueOutboundTrunkRefreshForAccountTx(tx, orgId, row.telephonyProviderAccountId);
      }
      await this.event(tx, context, orgId, id, "phone_number.deleted");
    });
  }

  /**
   * Refuse, at save time, a fallback that could never be used (T7 slice 2a).
   *
   * Itself or another of the organization's own numbers would loop (the call-time gate skips any
   * Acalys number anyway, so saving one would only look configured), and a blocked range is the
   * toll-fraud target the outbound policy refuses everywhere. Whether outbound calling is enabled
   * and the country allowed is NOT decided here: that policy can change, and is checked when a
   * call is actually forwarded.
   */
  private async assertFallbackDestination(tx: Transaction, orgId: string, row: Row, destination: string): Promise<void> {
    if (destination === row.number) {
      throw Errors.validation({ fallbackDestination: "A number cannot fall back to itself." });
    }
    if (isEmergencyNumber(destination)) {
      throw Errors.validation({ fallbackDestination: "Acalys is not an emergency-calling service and does not forward callers to emergency numbers." });
    }
    if (BLOCKED_DESTINATION_PREFIXES.some((prefix) => destination.startsWith(prefix))) {
      throw Errors.validation({ fallbackDestination: "This destination is in a range Acalys does not dial." });
    }
    const [own] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.number, destination), isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (own) {
      throw Errors.validation({
        fallbackDestination: "This is another of your numbers on Acalys; a fallback must reach a person outside Acalys.",
      });
    }
  }

  /**
   * Try a stuck release again, after its owner has fixed the cause.
   *
   * Only a `release_blocked` number: one still `releasing` is already being retried, and asking
   * twice would queue a second teardown racing the first. Clearing the failure moves it back to
   * `releasing` (the trigger records that) in the same transaction that queues the attempt.
   */
  async retryRelease(orgId: string, id: string, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id),
        inArray(phoneNumbers.lifecycle, ["releasing", "release_blocked"]),
      )).for("update");
      if (!row) throw Errors.notFound("phone_number");
      if (row.lifecycle !== "release_blocked") {
        throw new ApiError(409, "PHONE_NUMBER_RELEASE_NOT_BLOCKED", "This number's release is already in progress.");
      }
      const queued = await requeueBlockedReleasesTx(tx, orgId, { numberId: id });
      if (queued.length === 0) {
        throw new ApiError(409, "PHONE_NUMBER_RELEASE_NOT_BLOCKED", "This number's release is already in progress.");
      }
      const [next] = await tx.select().from(phoneNumbers)
        .where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id)));
      await tx.insert(auditEvents).values({ id: newId("audit"), orgId,
        actorType: context.principal.authType === "session" ? "user" : "api_key",
        actorId: context.principal.actorId, action: "phone_number.release_retried", resourceType: "phone_number",
        resourceId: id, requestId: context.requestId, metadata: { previousCode: row.releaseFailureCode },
      });
      return this.present(next!);
    });
  }

  /**
   * Ask the telephony worker to make this number answerable.
   *
   * Written straight into `durable_jobs` inside the caller's transaction rather than through
   * `DurableJobService.enqueue`, which opens its own -- that would let the job commit while
   * the registration rolls back, and a job naming a number that does not exist dead-letters
   * for a reason nobody can act on.
   *
   * The number's own `pending` status is written by the caller's own INSERT or UPDATE, so the
   * row this method's transaction commits is the row the response is rendered from.
   */
  private async enqueueTelephonyProvisioning(tx: Transaction, orgId: string, id: string): Promise<void> {
    await this.enqueueTelephonyJob(tx, orgId, id, TELEPHONY_NUMBER_PROVISION_JOB_KIND);
  }

  private async enqueueTelephonyJob(
    tx: Transaction,
    orgId: string,
    id: string,
    kind: string,
    maxAttempts = 8,
  ): Promise<void> {
    await tx.execute(sql`
      INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
      VALUES (${newId("durableJob")}, ${orgId}, ${kind},
              ${JSON.stringify({ phoneNumberId: id })}::jsonb, ${maxAttempts})
    `);
  }

  private async lock(tx: Transaction, orgId: string, id: string, revision: number) {
    const [row] = await tx.select().from(phoneNumbers).where(and(eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, id), isNull(phoneNumbers.deletedAt))).for("update");
    if (!row) throw Errors.notFound("phone_number");
    if (row.revision !== revision) throw Errors.preconditionFailed({ currentRevision: row.revision });
    if (row.registrationStatus !== "requires_setup") {
      throw new ApiError(409, "PHONE_NUMBER_MIGRATION_REQUIRED", "This existing endpoint needs provider reconciliation before editing.");
    }
    return row;
  }

  private async event(tx: Transaction, context: Context, orgId: string, id: string, type: PhoneEvent) {
    await tx.insert(auditEvents).values({ id: newId("audit"), orgId,
      actorType: context.principal.authType === "session" ? "user" : "api_key",
      actorId: context.principal.actorId, action: type, resourceType: "phone_number", resourceId: id,
      requestId: context.requestId, metadata: {},
    });
    await emitPlatformEvent(tx, { orgId, type, aggregateId: id, payload: { id } });
  }
}
