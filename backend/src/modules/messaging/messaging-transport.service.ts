import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { auditEvents, telephonyProviderAccounts } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { MessagingComplianceService } from "./compliance/messaging-compliance.service.js";
import { endpointById, endpointCapabilities, endpointCountry } from "./messaging-endpoints.js";
import { senderTransportTx, setSenderTransportEnabledTx } from "./messaging-sender-transport.js";
import { SMS_ERROR } from "./sms-domain.js";
import { SmsProviderRegistry } from "./sms-provider-registry.js";

/**
 * A sender's delivery transport, as its owner may see and switch it (SMS phase 4B): which
 * provider and account carry it, the account's region, what the provider can do for it, whether
 * its provider-side configuration is verified, and how delivery reports are authenticated.
 * Generic over providers; no secret, token or credential ever leaves here.
 */
@Injectable()
export class MessagingTransportService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: SmsProviderRegistry,
    private readonly compliance: MessagingComplianceService,
  ) {}

  async diagnostics(orgId: string, endpointId: string) {
    const endpoint = await endpointById(this.database.db, orgId, endpointId);
    if (!endpoint) throw new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
    const capabilities = endpointCapabilities(this.providers, endpoint);
    const adapter = this.providers.has(endpoint.provider) ? this.providers.get(endpoint.provider) : null;
    const [account] = endpoint.providerAccountId
      ? await this.database.db.select({
        id: telephonyProviderAccounts.id, name: telephonyProviderAccounts.name, verificationStatus: telephonyProviderAccounts.verificationStatus,
        verifiedAt: telephonyProviderAccounts.verifiedAt,
      }).from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.orgId, orgId), eq(telephonyProviderAccounts.id, endpoint.providerAccountId), isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1)
      : [];
    // Decrypted only to read the account's region and whether its credential is readable at all.
    let credentialsReadable = false;
    let region: string | null = null;
    if (account) {
      const resolved = await this.credentials.resolveAccount(orgId, endpoint.provider, account.id).catch(() => null);
      credentialsReadable = resolved !== null;
      const candidate = (resolved?.credentials as { region?: unknown } | undefined)?.region;
      region = typeof candidate === "string" && /^[a-z0-9-]{1,32}$/.test(candidate) ? candidate : null;
    }
    const sender = capabilities.senderTransport === "verified_configuration" ? await senderTransportTx(this.database.db, orgId, endpoint.id) : null;
    const readiness = await this.compliance.readiness(endpoint);
    const base = env().TELEPHONY_PUBLIC_BASE_URL;
    return {
      endpointId: endpoint.id,
      provider: endpoint.provider,
      country: endpointCountry(endpoint),
      senderClass: endpoint.senderClass,
      capabilities: {
        implemented: capabilities.implemented,
        certification: capabilities.certification,
        outbound: capabilities.outbound,
        inbound: capabilities.inbound,
        twoWay: capabilities.twoWay,
        deliveryReceipts: capabilities.deliveryReceipts,
        mmsInbound: capabilities.mmsInbound,
        mmsOutbound: capabilities.mmsOutbound,
        registrationType: capabilities.registrationType,
        evidence: capabilities.evidence,
      },
      account: account ? {
        id: account.id, name: account.name, verificationStatus: account.verificationStatus,
        verifiedAt: account.verifiedAt?.toISOString() ?? null, credentialsReadable, region,
      } : null,
      sender: sender ? {
        status: sender.status, reasons: sender.reasons, verification: sender.senderStatus ?? "unverified",
        verifiedAt: sender.senderVerifiedAt?.toISOString() ?? null, accountMessaging: sender.accountMessaging ?? "unknown",
        enabled: sender.enabled, actionCode: sender.actionCode, lastAcceptedAt: sender.lastAcceptedAt?.toISOString() ?? null,
      } : null,
      deliveryCallbacks: {
        // Reports reach Acalys only at a public HTTPS address.
        configured: /^https:\/\//.test(base),
        authentication: adapter ? adapter.deliveryAuthentication ?? "provider_signature" : null,
      },
      readiness: { status: readiness.status, policyReady: readiness.policyReady, reasons: readiness.reasons },
    };
  }

  /** The owner's switch for a sender's transport. Turning it on verifies nothing. */
  async setEnabled(orgId: string, endpointId: string, enabled: boolean, actor: { authType: string; actorId: string | null; requestId: string }) {
    const endpoint = await endpointById(this.database.db, orgId, endpointId);
    if (!endpoint) throw new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
    if (endpointCapabilities(this.providers, endpoint).senderTransport !== "verified_configuration") {
      throw new ApiError(409, "SMS_SENDER_TRANSPORT_NOT_APPLICABLE", "This sender has no provider-side transport configuration to switch.");
    }
    return this.database.db.transaction(async (tx) => {
      const state = await setSenderTransportEnabledTx(tx, orgId, endpoint.id, enabled);
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: actor.authType === "session" ? "user" : "api_key", actorId: actor.actorId,
        action: "messaging.sender_transport_enabled_set", resourceType: "messaging_endpoint", resourceId: endpoint.id, requestId: actor.requestId,
        metadata: { enabled },
      });
      return { status: state.status, reasons: state.reasons, enabled: state.enabled };
    });
  }
}

