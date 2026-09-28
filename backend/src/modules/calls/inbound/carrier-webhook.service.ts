import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { inboundCallAdmissions, phoneNumbers, telephonyCarrierApplications } from "../../../common/db/schema.js";
import { env } from "../../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { CarrierWebhookNonceService } from "./carrier-webhook-nonce.service.js";
import {
  carrierApplicationBinding,
  carrierWebhookAdapterFactory,
} from "../../telephony/providers/telephony-provider-adapters.js";
import {
  telephonyCredentialSpec,
  telephonySupports,
  type TelephonyProviderCredentials,
} from "../../telephony/providers/telephony-provider-specs.js";
import type {
  CarrierEventEvidence,
  CarrierWebhookEventKind,
  CarrierWebhookRequest,
  NormalizedCarrierWebhookEvent,
} from "../../telephony/providers/carrier-webhook-adapter.js";

/**
 * The security boundary in front of carrier ingress.
 *
 * Everything here happens BEFORE any durable write. An unauthenticated request must leave no
 * trace: no admission row, no Call, no platform event, no audit entry. A forged webhook that
 * merely fails later has still written a record of a call that never happened, and on a system
 * that bills per call that record is the damage.
 *
 * ## The order is the security property
 *
 *   ceilings -> resolve candidate credential -> AUTHENTICATE + normalize -> claim -> admit
 *
 * Resolving the credential before verifying is unavoidable -- the signature cannot be checked
 * without the account's token -- so that lookup is held to a strict rule: it reads, it reveals
 * nothing, and it mutates nothing. Whether the number exists is not disclosed, because the
 * response for "no such registration" and "bad signature" are the same.
 */

export type AuthenticatedCarrierCredential =
  | {
      readonly source: "provider_account";
      readonly providerAccountId: string;
      readonly secretVersion: number;
    }
  | { readonly source: "legacy_phone_number" };

export type NormalizedCarrierAuthenticationResult =
  | {
      readonly kind: "authenticated";
      readonly phoneNumberId: string;
      /** The organization that owns the registration: the ledger's tenancy boundary. */
      readonly orgId: string;
      /** Identity, ordering and redacted facts for the carrier event ledger. */
      readonly evidence: CarrierEventEvidence;
      /** Exact credential generation that proved this request, never secret material. */
      readonly credential: AuthenticatedCarrierCredential;
      readonly event: NormalizedCarrierWebhookEvent;
    }
  | { readonly kind: "rejected" };

export type ApplicationEventAuthenticationResult =
  | {
      readonly kind: "authenticated";
      readonly orgId: string;
      readonly accountId: string;
      /** The registration the event is about, when there is one. */
      readonly phoneNumberId: string | null;
      readonly evidence: CarrierEventEvidence;
      readonly credential: AuthenticatedCarrierCredential;
      /** The account's credentials, for the commands the route sends back. Never logged. */
      readonly credentials: TelephonyProviderCredentials;
      readonly event: NormalizedCarrierWebhookEvent;
    }
  /** Genuine, and about nothing Acalys acts on. Acknowledged; nothing recorded. */
  | { readonly kind: "ignored" }
  | { readonly kind: "rejected" };

/** This deployment cannot verify carrier signatures at all. Not the caller's failure. */
export class CarrierIngressNotConfiguredError extends Error {
  constructor() {
    super("TELEPHONY_PUBLIC_BASE_URL is not configured, so carrier signatures cannot be verified.");
    this.name = "CarrierIngressNotConfiguredError";
  }
}

@Injectable()
export class CarrierWebhookService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly nonces: CarrierWebhookNonceService,
  ) {}

  /**
   * The URL a carrier signed, built from deployment configuration and the route.
   *
   * NEVER from request headers. `Host` and the `X-Forwarded-*` family are attacker-controlled
   * on any deployment that does not strip them, and the signed message must not be chosen by
   * the party being authenticated.
   */
  canonicalUrl(routePath: string): string {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");
    if (base === "") {
      /**
       * Unconfigured, and it must NOT degrade into verifying a bare path.
       *
       * Doing so makes every signature fail, which presents as though every carrier in the
       * world were forging requests -- an operator would go looking for an attack instead of a
       * missing environment variable. Thrown so the controller answers 503 rather than 403:
       * this is Acalys unable to decide, not a caller failing to authenticate.
       */
      throw new CarrierIngressNotConfiguredError();
    }
    return `${base}${routePath}`;
  }

  /**
   * Prove the request came from the provider account that owns the named registration, then
   * return only the provider-neutral event contract.
   *
   * @param phoneNumberId the registration named by the WEBHOOK PATH, not by the request body.
   *   An opaque identifier Acalys itself wrote into the carrier's configuration, so credential
   *   resolution never depends on a field the caller controls.
   */
  async authenticate(input: {
    provider: string;
    eventKind: CarrierWebhookEventKind;
    phoneNumberId: string;
    routePath: string;
    signature: string;
    params: Readonly<Record<string, string>>;
  }): Promise<NormalizedCarrierAuthenticationResult> {
    if (!telephonySupports(input.provider, "webhookAuthentication")) return { kind: "rejected" };
    const adapterFactory = carrierWebhookAdapterFactory(input.provider);
    const credentialSpec = telephonyCredentialSpec(input.provider);
    if (!adapterFactory || !credentialSpec) return { kind: "rejected" };

    const [registration] = await this.database.db.select({
      id: phoneNumbers.id,
      orgId: phoneNumbers.orgId,
      provider: phoneNumbers.provider,
      number: phoneNumbers.number,
      telephonyProviderAccountId: phoneNumbers.telephonyProviderAccountId,
      providerSecretCiphertext: phoneNumbers.providerSecretCiphertext,
      providerSecretIv: phoneNumbers.providerSecretIv,
      providerSecretTag: phoneNumbers.providerSecretTag,
      providerSecretKeyVersion: phoneNumbers.providerSecretKeyVersion,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.id, input.phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);

    // Every one of these returns the same thing. "No such registration", "wrong carrier" and
    // "bad signature" must be indistinguishable, or the endpoint becomes an oracle for which
    // numbers this deployment serves.
    if (!registration || registration.provider !== input.provider) return { kind: "rejected" };

    // The registration's carrier account, or its legacy envelope until migrated. Resolution
    // failures carry no cause: nothing about this path may reach a log a carrier can trigger.
    const resolved = await this.credentials.resolve(registration);
    if (!resolved) return { kind: "rejected" };
    const adapter = adapterFactory(resolved.credentials);
    if (!adapter.eventKinds.includes(input.eventKind)) return { kind: "rejected" };
    const authenticated = await adapter.authenticateAndNormalize({
      form: "form",
      eventKind: input.eventKind,
      canonicalUrl: this.canonicalUrl(input.routePath),
      signature: input.signature,
      params: input.params,
    });
    if (authenticated.kind !== "authenticated") return { kind: "rejected" };
    // Per-number carriers sign what they send; one that needs a replay guard is not routed here.
    if (authenticated.replayGuard) return { kind: "rejected" };
    const event = authenticated.event;
    if (event.provider !== input.provider || event.kind !== input.eventKind) return { kind: "rejected" };

    /**
     * A valid signature proves an account, not an entitlement.
     *
     * Carrier account A holding a valid signature must not be able to drive customer B's
     * registration. The account that signed is compared against the account the registration
     * was imported with -- otherwise any Twilio customer could sign a request naming somebody
     * else's number and be believed.
     */
    if (event.accountIdentifier !== credentialSpec.accountIdentifier(resolved.credentials)) {
      return { kind: "rejected" };
    }

    return {
      kind: "authenticated",
      phoneNumberId: registration.id,
      orgId: registration.orgId,
      evidence: authenticated.evidence,
      credential: resolved.source === "account"
        ? {
            source: "provider_account",
            providerAccountId: resolved.accountId,
            secretVersion: resolved.secretVersion,
          }
        : { source: "legacy_phone_number" },
      // The dialled number is registration authority, not body authority. A signed body naming
      // another destination cannot route itself there.
      event: event.kind === "inbound_call"
        ? { ...event, to: registration.number ?? event.to }
        : event,
    };
  }

  /**
   * The same boundary for a carrier that sends every event of an application to one URL
   * (Telnyx): the route names the APPLICATION Acalys owns, which names exactly one carrier
   * account, so which key verifies the request still never depends on the body.
   *
   * Then two ownership checks the signature alone cannot make. The account key signs events for
   * every application in the account, so an event must also name THIS application; and the
   * number it rang must be a registration on THIS account -- the dialled number is registration
   * authority, never body authority.
   */
  async authenticateApplicationEvent(input: {
    provider: string;
    applicationId: string;
    /** The request as it arrived: a signed body (Telnyx) or a URL-signed form (Plivo). */
    request: CarrierWebhookRequest;
  }): Promise<ApplicationEventAuthenticationResult> {
    if (!telephonySupports(input.provider, "webhookAuthentication")) return { kind: "rejected" };
    const adapterFactory = carrierWebhookAdapterFactory(input.provider);
    const credentialSpec = telephonyCredentialSpec(input.provider);
    const binding = carrierApplicationBinding(input.provider);
    if (!adapterFactory || !credentialSpec || !binding) return { kind: "rejected" };

    // A retiring application still hears about the calls already on it; a deleted one does not.
    const [application] = await this.database.db.select({
      orgId: telephonyCarrierApplications.orgId,
      provider: telephonyCarrierApplications.providerKey,
      accountId: telephonyCarrierApplications.telephonyProviderAccountId,
      remoteApplicationId: telephonyCarrierApplications.remoteApplicationId,
    }).from(telephonyCarrierApplications).where(and(
      eq(telephonyCarrierApplications.id, input.applicationId),
      isNull(telephonyCarrierApplications.deletedAt),
    )).limit(1);
    if (!application || application.provider !== input.provider || !application.remoteApplicationId) {
      return { kind: "rejected" };
    }
    const resolved = await this.credentials.resolveAccount(application.orgId, input.provider, application.accountId);
    if (!resolved || resolved.source !== "account") return { kind: "rejected" };

    const authenticated = await adapterFactory(resolved.credentials).authenticateAndNormalize(input.request);
    if (authenticated.kind === "rejected") return { kind: "rejected" };
    // A signature that does not cover the body is single-use: its nonce stays bound to the first
    // request that carried it. Claimed only once the signature verified, so a forgery writes nothing.
    if (authenticated.replayGuard) {
      const claim = await this.nonces.claim({
        provider: input.provider,
        accountIdentifier: credentialSpec.accountIdentifier(resolved.credentials),
        guard: authenticated.replayGuard,
      });
      if (claim === "conflict") return { kind: "rejected" };
    }
    if (authenticated.kind === "authenticated_ignored") return { kind: "ignored" };
    const event = authenticated.event;
    if (event.provider !== input.provider
      || event.kind === "call_refer"
      || event.accountIdentifier !== credentialSpec.accountIdentifier(resolved.credentials)
      || (binding.eventsNameApplication && event.carrierApplicationId !== application.remoteApplicationId)) {
      return { kind: "rejected" };
    }

    let phoneNumberId: string | null = null;
    let routed = event;
    if (event.kind === "inbound_call") {
      const [registration] = await this.database.db.select({ id: phoneNumbers.id, number: phoneNumbers.number })
        .from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, application.orgId),
          eq(phoneNumbers.provider, input.provider),
          eq(phoneNumbers.telephonyProviderAccountId, application.accountId),
          eq(phoneNumbers.number, event.to),
          isNull(phoneNumbers.deletedAt),
        )).limit(1);
      phoneNumberId = registration?.id ?? null;
      if (registration?.number) routed = { ...event, to: registration.number };
    } else {
      const [admission] = await this.database.db.select({ phoneNumberId: inboundCallAdmissions.phoneNumberId })
        .from(inboundCallAdmissions).where(and(
          eq(inboundCallAdmissions.provider, input.provider),
          eq(inboundCallAdmissions.providerCallId, event.providerCallId),
          eq(inboundCallAdmissions.orgId, application.orgId),
        )).limit(1);
      phoneNumberId = admission?.phoneNumberId ?? null;
    }

    return {
      kind: "authenticated",
      orgId: application.orgId,
      accountId: application.accountId,
      phoneNumberId,
      evidence: authenticated.evidence,
      credential: { source: "provider_account", providerAccountId: resolved.accountId, secretVersion: resolved.secretVersion },
      credentials: resolved.credentials,
      event: routed,
    };
  }
}
