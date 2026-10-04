import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, notInArray, or } from "drizzle-orm";
import { EncryptionService } from "../../../../common/crypto/encryption.service.js";
import { databaseAuthorityNow } from "../../../../common/db/authority-time.js";
import { Database } from "../../../../common/db/database.js";
import { isPostgresConstraint } from "../../../../common/db/postgres-error.js";
import {
  auditEvents, messagingEndpointRegistrations, messagingEndpoints, messagingRegistrationOperations, messagingRegistrations,
  phoneNumbers, telephonyProviderAccounts, usA2pBrands, usA2pCampaigns, usMessagingBusinessProfiles, usTollFreeVerifications,
} from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { sha256Hex } from "../../../../common/security/hashing.js";
import { newId } from "../../../../common/security/ids.js";
import { TelephonyCarrierCredentialResolver } from "../../../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { ProviderApiError } from "../../../telephony/providers/http/provider-api.js";
import { telephonyCredentialSpec } from "../../../telephony/providers/telephony-provider-specs.js";
import { endpointById, endpointCountry, endpointRef } from "../../messaging-endpoints.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
import { MessagingComplianceProviderRegistry } from "../compliance-provider-registry.js";
import type {
  ComplianceCredentials, MessagingComplianceProvider, ProviderBrand, ProviderBusinessProfile, ProviderCampaign,
  ProviderMessagingService, ProviderTollFreeVerification, TollFreeVerificationSubmission,
} from "../compliance-provider.js";
import { MessagingRegistrationService } from "../messaging-registration.service.js";
import { registrationUsable, type RegistrationStatus } from "../registration-domain.js";
import { snapshotOf } from "../messaging-registration.service.js";
import { presentBrand, presentBusinessProfile, presentCampaign, presentTollFree } from "./us-presenters.js";
import { resolveUnknownOperationTx, runRegistrationOperation, type OperationRow } from "./us-registration-operations.js";
import { usTollFreeSensitiveAad } from "./us-toll-free-aad.js";
import { validateCampaign, validateTollFree, type ValidationProblem } from "./us-registration-validation.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Reader = Pick<Database["db"], "select">;
type CampaignRow = typeof usA2pCampaigns.$inferSelect;
type TollFreeRow = typeof usTollFreeVerifications.$inferSelect;

export type UsActor = { readonly authType: "session" | "apiKey"; readonly actorId: string; readonly requestId: string | null };

type AccountContext = {
  readonly accountId: string;
  readonly providerKey: string;
  readonly accountRef: string;
  readonly provider: MessagingComplianceProvider;
  readonly credentials: ComplianceCredentials;
};

export type CampaignDraftInput = {
  readonly brandId: string;
  readonly useCase: string;
  readonly messagingServiceSid?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly messageFlow?: string | null | undefined;
  readonly messageSamples?: readonly string[] | undefined;
  readonly hasEmbeddedLinks?: boolean | null | undefined;
  readonly hasEmbeddedPhone?: boolean | null | undefined;
  readonly optInMessage?: string | null | undefined;
  readonly optOutMessage?: string | null | undefined;
  readonly helpMessage?: string | null | undefined;
  readonly optInKeywords?: readonly string[] | undefined;
  readonly optOutKeywords?: readonly string[] | undefined;
  readonly helpKeywords?: readonly string[] | undefined;
  readonly subscriberOptIn?: boolean | null | undefined;
  readonly ageGated?: boolean | undefined;
  readonly directLending?: boolean | undefined;
  readonly privacyPolicyUrl?: string | null | undefined;
  readonly termsAndConditionsUrl?: string | null | undefined;
};

export type TollFreeDraftInput = {
  readonly endpointId: string;
  readonly businessProfileId?: string | null | undefined;
  readonly businessName?: string | null | undefined;
  readonly businessWebsite?: string | null | undefined;
  readonly notificationEmail?: string | null | undefined;
  readonly businessType?: string | null | undefined;
  readonly businessRegistrationNumber?: string | null | undefined;
  readonly businessRegistrationAuthority?: string | null | undefined;
  readonly businessRegistrationCountry?: string | null | undefined;
  readonly doingBusinessAs?: string | null | undefined;
  readonly useCaseCategories?: readonly string[] | undefined;
  readonly useCaseSummary?: string | null | undefined;
  readonly productionMessageSample?: string | null | undefined;
  readonly optInType?: string | null | undefined;
  readonly optInImageUrls?: readonly string[] | undefined;
  readonly messageVolume?: string | null | undefined;
  readonly optInConfirmationMessage?: string | null | undefined;
  readonly helpMessageSample?: string | null | undefined;
  readonly optInKeywords?: readonly string[] | undefined;
  readonly ageGatedContent?: boolean | undefined;
  readonly additionalInformation?: string | null | undefined;
  readonly privacyPolicyUrl?: string | null | undefined;
  readonly termsAndConditionsUrl?: string | null | undefined;
};

/** A provider read or write that did not answer: a typed, retryable refusal, never the provider's text. */
function providerUnavailable(error: unknown): ApiError {
  const status = error instanceof ProviderApiError ? error.status : null;
  if (status === 401 || status === 403) {
    return new ApiError(409, "US_PROVIDER_ACCOUNT_REJECTED", "The provider refused this account's credentials. Check the provider account.");
  }
  return new ApiError(502, "US_PROVIDER_UNAVAILABLE", "The messaging provider could not be reached. Nothing was changed; try again.", {}, true);
}

function invalid(code: string, message: string, problems: readonly ValidationProblem[]): ApiError {
  return new ApiError(422, code, message, { problems });
}

/**
 * US messaging registration onboarding (SMS phase 3A): the business's records with its provider,
 * as Acalys sees, submits and tracks them.
 *
 * The account model (see the compliance provider): every organization's registrations live on its
 * own provider account. Business profiles and brands are made in the provider's console and
 * DISCOVERED here, read-only; campaigns, sender assignment and toll-free verifications are drafted
 * here with no side effect, and submitted only by an explicit request -- authorized, idempotent by
 * key, journaled before the provider is asked, never repeated on a lost answer, and with the fees
 * acknowledged where the provider charges them. Nothing is ever submitted on page load, on save,
 * by a migration or by a test.
 *
 * Every lookup is by organization; every provider call uses the credentials of the account the
 * record lives on, resolved per call; a record and a sender must be on the same account.
 */
@Injectable()
export class UsMessagingOnboardingService {
  private readonly useCaseCache = new Map<string, { expires: number; codes: string[] }>();

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: MessagingComplianceProviderRegistry,
    private readonly registrations: MessagingRegistrationService,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // Accounts and discovery
  // ---------------------------------------------------------------------------------------------

  async accountContext(orgId: string, accountId: string): Promise<AccountContext> {
    const [account] = await this.database.db.select().from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.orgId, orgId), eq(telephonyProviderAccounts.id, accountId), isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1);
    if (!account) throw new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "No such provider account in this organization.");
    const provider = this.providers.get(account.providerKey);
    const resolved = await this.credentials.resolveAccount(orgId, account.providerKey, account.id).catch(() => null);
    if (!resolved) throw new ApiError(409, "US_PROVIDER_ACCOUNT_UNAVAILABLE", "This provider account's credentials cannot be used.");
    const accountRef = telephonyCredentialSpec(account.providerKey)?.accountIdentifier(resolved.credentials) ?? account.id;
    return { accountId: account.id, providerKey: account.providerKey, accountRef: accountRef.slice(0, 64), provider, credentials: resolved.credentials };
  }

  /**
   * Read the account's business profiles, brands, campaigns, sender assignments and toll-free
   * verifications from the provider and record them. Read-only on the provider: nothing is
   * created, changed or charged there.
   */
  async syncAccount(orgId: string, accountId: string, actor: UsActor) {
    const context = await this.accountContext(orgId, accountId);
    const { provider, credentials } = context;
    let profiles: ProviderBusinessProfile[];
    let brands: ProviderBrand[];
    let services: ProviderMessagingService[];
    const campaignsByService = new Map<string, ProviderCampaign[]>();
    const sendersByService = new Map<string, string[]>();
    try {
      profiles = await provider.listBusinessProfiles(credentials);
      brands = await provider.listBrands(credentials);
      services = await provider.listMessagingServices(credentials);
      for (const service of services) {
        const campaigns = await provider.listCampaigns(credentials, service.sid);
        if (campaigns.length === 0) continue;
        campaignsByService.set(service.sid, campaigns);
        sendersByService.set(service.sid, await provider.listServiceSenders(credentials, service.sid));
      }
    } catch (error) {
      throw providerUnavailable(error);
    }

    const endpoints = (await this.database.db.select().from(messagingEndpoints).where(and(
      eq(messagingEndpoints.orgId, orgId), eq(messagingEndpoints.telephonyProviderAccountId, accountId),
      eq(messagingEndpoints.provider, context.providerKey), eq(messagingEndpoints.kind, "e164"), eq(messagingEndpoints.active, true),
    ))).map(endpointRef);
    const senders = new Map<string, string>();
    const tollFreeByEndpoint = new Map<string, ProviderTollFreeVerification[]>();
    try {
      for (const endpoint of endpoints) {
        const sender = await provider.findSender(credentials, endpoint.address);
        if (!sender) continue;
        senders.set(endpoint.id, sender.resourceId);
        if (endpoint.senderClass === "toll_free") {
          tollFreeByEndpoint.set(endpoint.id, await provider.listTollFreeVerifications(credentials, { senderResourceId: sender.resourceId }));
        }
      }
    } catch (error) {
      throw providerUnavailable(error);
    }

    const summary = { businessProfiles: 0, brands: 0, campaigns: 0, campaignsSkipped: 0, sendersConfirmed: 0, tollFreeVerifications: 0 };
    await this.database.db.transaction(async (tx) => {
      const profileIds = new Map<string, string>();
      for (const profile of profiles) {
        profileIds.set(profile.sid, await this.upsertProfileTx(tx, orgId, context, profile, actor));
        summary.businessProfiles += 1;
      }
      const brandIds = new Map<string, string>();
      for (const brand of brands) {
        const profileId = brand.customerProfileSid ? profileIds.get(brand.customerProfileSid) ?? null : null;
        brandIds.set(brand.sid, await this.upsertBrandTx(tx, orgId, context, brand, profileId, actor));
        summary.brands += 1;
      }
      for (const service of services) {
        for (const campaign of campaignsByService.get(service.sid) ?? []) {
          const brandId = campaign.brandSid ? brandIds.get(campaign.brandSid) : undefined;
          // A campaign on a brand this account does not have is not this business's to rely on.
          if (!brandId) { summary.campaignsSkipped += 1; continue; }
          const campaignRow = await this.upsertCampaignTx(tx, orgId, context, service, campaign, brandId, actor);
          summary.campaigns += 1;
          const pooled = sendersByService.get(service.sid) ?? [];
          for (const endpoint of endpoints) {
            const resourceId = senders.get(endpoint.id);
            if (!resourceId || !pooled.includes(resourceId)) continue;
            if (await this.confirmSenderTx(tx, orgId, endpoint, campaignRow.registrationId, resourceId, actor)) summary.sendersConfirmed += 1;
          }
        }
      }
      for (const endpoint of endpoints) {
        const verifications = tollFreeByEndpoint.get(endpoint.id) ?? [];
        // The most advanced verification for the number decides; older attempts stay the provider's history.
        const ranked = [...verifications].sort((a, b) => rank(b.status) - rank(a.status));
        if (ranked[0]) {
          await this.upsertTollFreeFromProviderTx(tx, orgId, context, endpoint, ranked[0], actor);
          summary.tollFreeVerifications += 1;
        }
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.synced", accountId, "telephony_provider_account", summary);
    });
    return summary;
  }

  private async upsertProfileTx(tx: Transaction, orgId: string, context: AccountContext, profile: ProviderBusinessProfile, actor: UsActor): Promise<string> {
    const [existing] = await tx.select().from(usMessagingBusinessProfiles).where(and(
      eq(usMessagingBusinessProfiles.orgId, orgId), eq(usMessagingBusinessProfiles.telephonyProviderAccountId, context.accountId),
      eq(usMessagingBusinessProfiles.customerProfileSid, profile.sid),
    )).limit(1);
    if (existing) {
      await this.registrations.applyProviderStatusTx(tx, existing.registrationId, orgId, profile);
      await tx.update(usMessagingBusinessProfiles).set({ friendlyName: profile.friendlyName, updatedAt: new Date() })
        .where(eq(usMessagingBusinessProfiles.id, existing.id));
      return existing.id;
    }
    const registration = await this.registrations.createFromProviderTx(tx, {
      orgId, type: "us_business_profile", label: profile.friendlyName ?? "Business profile", provider: context.providerKey,
      providerAccountId: context.accountId, externalId: profile.sid, status: profile.status, providerStatus: profile.providerStatus,
      errorCodes: profile.errorCodes, createdBy: actor.actorId,
    });
    const id = newId("usBusinessProfile");
    await tx.insert(usMessagingBusinessProfiles).values({
      id, orgId, registrationId: registration.id, provider: context.providerKey, telephonyProviderAccountId: context.accountId,
      providerAccountRef: context.accountRef, customerProfileSid: profile.sid, friendlyName: profile.friendlyName,
    });
    return id;
  }

  private async upsertBrandTx(
    tx: Transaction, orgId: string, context: AccountContext, brand: ProviderBrand, businessProfileId: string | null, actor: UsActor,
  ): Promise<string> {
    const fields = {
      businessProfileId, customerProfileSid: brand.customerProfileSid, trustProductSid: brand.trustProductSid, brandType: brand.brandType,
      identityStatus: brand.identityStatus, tcrBrandId: brand.tcrBrandId, brandScore: brand.brandScore,
    };
    const [existing] = await tx.select().from(usA2pBrands).where(and(
      eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.telephonyProviderAccountId, context.accountId), eq(usA2pBrands.brandRegistrationSid, brand.sid),
    )).limit(1);
    if (existing) {
      await this.registrations.applyProviderStatusTx(tx, existing.registrationId, orgId, brand);
      await tx.update(usA2pBrands).set({ ...fields, updatedAt: new Date() }).where(eq(usA2pBrands.id, existing.id));
      return existing.id;
    }
    const registration = await this.registrations.createFromProviderTx(tx, {
      orgId, type: "us_a2p_brand", label: `Brand ${brand.tcrBrandId ?? brand.sid}`, provider: context.providerKey,
      providerAccountId: context.accountId, externalId: brand.sid, status: brand.status, providerStatus: brand.providerStatus,
      errorCodes: brand.errorCodes, createdBy: actor.actorId,
    });
    const id = newId("usA2pBrand");
    await tx.insert(usA2pBrands).values({
      id, orgId, registrationId: registration.id, provider: context.providerKey, telephonyProviderAccountId: context.accountId,
      providerAccountRef: context.accountRef, brandRegistrationSid: brand.sid, origin: "discovered", ...fields,
    });
    return id;
  }

  /** A campaign the provider shows, recorded or refreshed; a local draft submitted for that service is the same campaign. */
  async upsertCampaignTx(
    tx: Transaction, orgId: string, context: AccountContext, service: ProviderMessagingService, campaign: ProviderCampaign, brandId: string,
    actor: UsActor,
  ): Promise<CampaignRow> {
    const provided = {
      campaignSid: campaign.sid, messagingServiceSid: campaign.messagingServiceSid, serviceUsesSenderWebhook: service.useInboundWebhookOnNumber,
      tcrCampaignId: campaign.tcrCampaignId, providerAccountRef: context.accountRef,
    };
    const [existing] = await tx.select().from(usA2pCampaigns).where(and(
      eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.telephonyProviderAccountId, context.accountId),
      eq(usA2pCampaigns.messagingServiceSid, campaign.messagingServiceSid),
    )).limit(1);
    if (existing) {
      await this.registrations.applyProviderStatusTx(tx, existing.registrationId, orgId, { ...campaign, externalId: campaign.sid });
      const [row] = await tx.update(usA2pCampaigns).set({ ...provided, updatedAt: new Date() }).where(eq(usA2pCampaigns.id, existing.id)).returning();
      return row!;
    }
    const registration = await this.registrations.createFromProviderTx(tx, {
      orgId, type: "us_a2p_campaign", label: `Campaign ${campaign.useCase ?? ""} ${campaign.tcrCampaignId ?? campaign.sid}`.trim(),
      provider: context.providerKey, providerAccountId: context.accountId, externalId: campaign.sid, status: campaign.status,
      providerStatus: campaign.providerStatus, errorCodes: campaign.errorCodes, createdBy: actor.actorId,
    });
    const [row] = await tx.insert(usA2pCampaigns).values({
      id: newId("usA2pCampaign"), orgId, registrationId: registration.id, provider: context.providerKey,
      telephonyProviderAccountId: context.accountId, brandId, origin: "discovered",
      // A use case the provider did not state is not guessed: `UNSPECIFIED` never matches a purpose.
      useCase: campaign.useCase && /^[A-Z0-9_]{2,64}$/.test(campaign.useCase) ? campaign.useCase : "UNSPECIFIED",
      description: campaign.description, messageFlow: campaign.messageFlow, messageSamples: [...campaign.messageSamples],
      hasEmbeddedLinks: campaign.hasEmbeddedLinks, hasEmbeddedPhone: campaign.hasEmbeddedPhone,
      privacyPolicyUrl: campaign.privacyPolicyUrl?.startsWith("https://") ? campaign.privacyPolicyUrl : null,
      termsAndConditionsUrl: campaign.termsAndConditionsUrl?.startsWith("https://") ? campaign.termsAndConditionsUrl : null,
      ...provided,
    }).returning();
    return row!;
  }

  /**
   * The provider shows the sender in the campaign's messaging service: the link is confirmed. A
   * sender already linked to ANOTHER campaign is left as it is -- one sender, one campaign -- and
   * reported by reconciliation, never silently moved.
   */
  async confirmSenderTx(tx: Transaction, orgId: string, endpoint: MessagingEndpointRef, registrationId: string, resourceId: string, actor: UsActor): Promise<boolean> {
    const [link] = await tx.select().from(messagingEndpointRegistrations).where(and(
      eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, endpoint.id),
      eq(messagingEndpointRegistrations.registrationType, "us_a2p_campaign"),
    )).limit(1);
    if (link && link.registrationId !== registrationId) return false;
    if (link) {
      await tx.update(messagingEndpointRegistrations).set({
        assignmentStatus: "confirmed", assignmentResourceId: resourceId, assignmentFailureCode: null, assignmentCheckedAt: new Date(),
      }).where(and(eq(messagingEndpointRegistrations.endpointId, endpoint.id), eq(messagingEndpointRegistrations.registrationId, registrationId)));
      return true;
    }
    await tx.insert(messagingEndpointRegistrations).values({
      orgId, endpointId: endpoint.id, registrationId, registrationType: "us_a2p_campaign", createdBy: actor.actorId,
      assignmentStatus: "confirmed", assignmentResourceId: resourceId, assignmentCheckedAt: new Date(),
    });
    return true;
  }

  private async upsertTollFreeFromProviderTx(
    tx: Transaction, orgId: string, context: AccountContext, endpoint: MessagingEndpointRef, verification: ProviderTollFreeVerification, actor: UsActor,
  ): Promise<void> {
    const [existing] = await tx.select().from(usTollFreeVerifications).where(and(
      eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.endpointId, endpoint.id),
    )).orderBy(desc(usTollFreeVerifications.createdAt)).limit(1);
    const provided = {
      verificationSid: verification.sid, senderResourceId: verification.senderResourceId, editAllowed: verification.editAllowed,
      editExpiration: verification.editExpiration, providerAccountRef: context.accountRef,
      customerProfileSid: verification.customerProfileSid,
    };
    let registrationId: string;
    if (existing && (existing.verificationSid === null || existing.verificationSid === verification.sid)) {
      await this.registrations.applyProviderStatusTx(tx, existing.registrationId, orgId, {
        status: verification.status, providerStatus: verification.providerStatus, errorCodes: verification.rejectionCodes, externalId: verification.sid,
      });
      await tx.update(usTollFreeVerifications).set({ ...provided, updatedAt: new Date() }).where(eq(usTollFreeVerifications.id, existing.id));
      registrationId = existing.registrationId;
    } else {
      const registration = await this.registrations.createFromProviderTx(tx, {
        orgId, type: "us_toll_free", label: `Toll-free verification ${endpoint.address}`, provider: context.providerKey,
        providerAccountId: context.accountId, externalId: verification.sid, status: verification.status,
        providerStatus: verification.providerStatus, errorCodes: verification.rejectionCodes, createdBy: actor.actorId,
      });
      registrationId = registration.id;
      await tx.insert(usTollFreeVerifications).values({
        id: newId("usTollFreeVerification"), orgId, registrationId, provider: context.providerKey, telephonyProviderAccountId: context.accountId,
        endpointId: endpoint.id, tollfreeNumber: endpoint.address, origin: "discovered", ...provided,
      });
    }
    await tx.insert(messagingEndpointRegistrations).values({
      orgId, endpointId: endpoint.id, registrationId, registrationType: "us_toll_free", createdBy: actor.actorId,
    }).onConflictDoNothing();
  }

  // ---------------------------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------------------------

  async listBusinessProfiles(orgId: string) {
    const rows = await this.database.db.select({ profile: usMessagingBusinessProfiles, registration: messagingRegistrations })
      .from(usMessagingBusinessProfiles)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, usMessagingBusinessProfiles.registrationId))
      .where(eq(usMessagingBusinessProfiles.orgId, orgId)).orderBy(desc(usMessagingBusinessProfiles.createdAt)).limit(200);
    return { items: rows.map(({ profile, registration }) => presentBusinessProfile(profile, registration)) };
  }

  async listBrands(orgId: string) {
    const rows = await this.database.db.select({ brand: usA2pBrands, registration: messagingRegistrations }).from(usA2pBrands)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, usA2pBrands.registrationId))
      .where(eq(usA2pBrands.orgId, orgId)).orderBy(desc(usA2pBrands.createdAt)).limit(200);
    return { items: rows.map(({ brand, registration }) => presentBrand(brand, registration)) };
  }

  async listCampaigns(orgId: string) {
    const rows = await this.database.db.select({ campaign: usA2pCampaigns }).from(usA2pCampaigns)
      .where(eq(usA2pCampaigns.orgId, orgId)).orderBy(desc(usA2pCampaigns.createdAt)).limit(200);
    return { items: await Promise.all(rows.map(({ campaign }) => this.presentCampaignRow(this.database.db, campaign))) };
  }

  async getCampaign(orgId: string, id: string) {
    return this.presentCampaignRow(this.database.db, await this.campaignOrThrow(this.database.db, orgId, id));
  }

  async listTollFree(orgId: string) {
    const rows = await this.database.db.select().from(usTollFreeVerifications)
      .where(eq(usTollFreeVerifications.orgId, orgId)).orderBy(desc(usTollFreeVerifications.createdAt)).limit(200);
    return { items: await Promise.all(rows.map((row) => this.presentTollFreeRow(this.database.db, row))) };
  }

  async getTollFree(orgId: string, id: string) {
    return this.presentTollFreeRow(this.database.db, await this.tollFreeOrThrow(this.database.db, orgId, id));
  }

  /**
   * The use cases the provider offers this brand, as the provider's own codes: fetched, never a
   * list kept here, and cached for ten minutes per brand. The provider asks for a messaging service
   * in the request; any of the account's services answers for the brand.
   */
  async listUseCases(orgId: string, brandId: string) {
    const brand = await this.brandOrThrow(this.database.db, orgId, brandId);
    const cacheKey = `${orgId}:${brand.id}`;
    const cached = this.useCaseCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return { brandId, useCases: cached.codes };
    const context = await this.accountContext(orgId, brand.telephonyProviderAccountId);
    let codes: string[];
    try {
      const services = await context.provider.listMessagingServices(context.credentials);
      if (services.length === 0) {
        throw new ApiError(409, "US_USE_CASES_UNAVAILABLE", "The provider lists use cases through a messaging service, and this account has none yet.");
      }
      codes = await context.provider.listCampaignUseCases(context.credentials, services[0]!.sid, brand.brandRegistrationSid);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw providerUnavailable(error);
    }
    this.useCaseCache.set(cacheKey, { expires: Date.now() + 10 * 60_000, codes });
    return { brandId, useCases: codes };
  }

  // ---------------------------------------------------------------------------------------------
  // Campaigns: draft (no side effect), then an explicit submission
  // ---------------------------------------------------------------------------------------------

  async createCampaignDraft(orgId: string, input: CampaignDraftInput, actor: UsActor) {
    const brand = await this.brandOrThrow(this.database.db, orgId, input.brandId);
    return this.database.db.transaction(async (tx) => {
      const [registration] = await tx.insert(messagingRegistrations).values({
        id: newId("messagingRegistration"), orgId, registrationType: "us_a2p_campaign", jurisdiction: "US",
        label: `Campaign ${input.useCase}`.slice(0, 120), provider: brand.provider, telephonyProviderAccountId: brand.telephonyProviderAccountId,
        status: "draft", source: "external_portal", createdBy: actor.actorId,
      }).returning();
      let campaign: CampaignRow;
      try {
        [campaign] = await tx.insert(usA2pCampaigns).values({
          id: newId("usA2pCampaign"), orgId, registrationId: registration!.id, provider: brand.provider,
          telephonyProviderAccountId: brand.telephonyProviderAccountId, brandId: brand.id, origin: "acalys",
          ...this.campaignFields(input), useCase: input.useCase,
        }).returning() as [CampaignRow];
      } catch (error) {
        if (isPostgresConstraint(error, "23505", "us_a2p_campaigns_service_idx")) {
          throw new ApiError(409, "US_A2P_SERVICE_HAS_CAMPAIGN", "That messaging service already has a campaign; a service carries one use case.");
        }
        throw error;
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.campaign_drafted", registration!.id, "messaging_registration", { useCase: input.useCase });
      return this.presentCampaignRow(tx, campaign);
    });
  }

  async updateCampaignDraft(orgId: string, id: string, input: Partial<CampaignDraftInput>, actor: UsActor) {
    return this.database.db.transaction(async (tx) => {
      const campaign = await this.campaignOrThrow(tx, orgId, id);
      const registration = await this.registrationOf(tx, orgId, campaign.registrationId, true);
      if (registration.status !== "draft") {
        throw new ApiError(409, "US_REGISTRATION_NOT_EDITABLE", "Only a draft can be changed; a submitted campaign is the provider's to review.");
      }
      const [updated] = await tx.update(usA2pCampaigns).set({ ...this.campaignFields({ ...this.draftOf(campaign), ...input }), updatedAt: new Date() })
        .where(eq(usA2pCampaigns.id, campaign.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_us.campaign_draft_updated", registration.id, "messaging_registration", {});
      return this.presentCampaignRow(tx, updated!);
    });
  }

  /**
   * Submit a draft campaign to the provider -- a paid, reviewed registration, so only on an explicit
   * request that acknowledges the fees, with an Idempotency-Key. Upstream must be ready first (an
   * approved brand by a verified source), and the draft must be complete under the rules in force
   * now. A messaging service is created first when the draft names none, set so each sender's own
   * inbound webhook keeps receiving its texts.
   */
  async submitCampaign(orgId: string, id: string, input: { idempotencyKey: string; acknowledgeFees: boolean }, actor: UsActor) {
    const campaign = await this.campaignOrThrow(this.database.db, orgId, id);
    const registration = await this.registrationOf(this.database.db, orgId, campaign.registrationId);
    if (registration.status !== "draft") {
      return this.getCampaign(orgId, id);
    }
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getCampaign(orgId, id);
    await this.assertNothingInFlight(orgId, registration.id, ["create_messaging_service", "create_campaign"], [input.idempotencyKey, `${input.idempotencyKey}:service`]);
    const brand = await this.brandOrThrow(this.database.db, orgId, campaign.brandId);
    const brandRegistration = await this.registrationOf(this.database.db, orgId, brand.registrationId);
    const now = await databaseAuthorityNow(this.database.db);
    if (!registrationUsable(snapshotOf(brandRegistration), now)) {
      throw new ApiError(409, "US_A2P_BRAND_APPROVAL_REQUIRED", "The brand must be approved by the provider before a campaign can be submitted.", {
        brandStatus: brandRegistration.status,
      });
    }
    const problems = validateCampaign({ ...this.draftOf(campaign), messageSamples: campaign.messageSamples }, now);
    if (problems.length > 0) throw invalid("US_A2P_CAMPAIGN_INCOMPLETE", "This campaign is not complete enough to submit.", problems);
    if (!input.acknowledgeFees) {
      throw new ApiError(422, "US_REGISTRATION_FEES_NOT_ACKNOWLEDGED", "Submitting a campaign incurs the provider's registration fees; acknowledge them to submit.");
    }
    const context = await this.accountContext(orgId, campaign.telephonyProviderAccountId);

    let serviceSid = campaign.messagingServiceSid;
    if (!serviceSid) {
      const outcome = await runRegistrationOperation(this.database.db, {
        orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
        operation: "create_messaging_service", actorId: actor.actorId, idempotencyKey: `${input.idempotencyKey}:service`, request: { id },
      }, () => context.provider.createMessagingService(context.credentials, { friendlyName: serviceName(registration.id) }),
      async (tx, _operation, result) => {
        if (result.type === "succeeded") {
          await tx.update(usA2pCampaigns).set({ messagingServiceSid: result.value.sid, serviceUsesSenderWebhook: result.value.useInboundWebhookOnNumber, updatedAt: new Date() })
            .where(eq(usA2pCampaigns.id, campaign.id));
        }
      }, (value) => value.sid);
      serviceSid = outcome.operation.providerResourceId;
      if (!serviceSid) {
        // Refused: say so. Unknown: the journal shows it, and reconciliation settles it before another try.
        if (outcome.operation.state === "refused") throw this.operationFailure(outcome.operation, "creating the messaging service");
        return this.getCampaign(orgId, id);
      }
    } else {
      // A service the business chose: it must carry no other campaign and keep senders' own webhooks.
      let service: ProviderMessagingService | null;
      try {
        service = await context.provider.getMessagingService(context.credentials, serviceSid);
      } catch (error) {
        throw providerUnavailable(error);
      }
      if (!service) throw new ApiError(409, "US_A2P_SERVICE_NOT_FOUND", "The messaging service is not on this provider account.");
      if (service.hasRegisteredCampaign) throw new ApiError(409, "US_A2P_SERVICE_HAS_CAMPAIGN", "That messaging service already has a campaign.");
      if (!service.useInboundWebhookOnNumber) {
        throw new ApiError(409, "US_A2P_SERVICE_OVERRIDES_INBOUND",
          "That messaging service sends inbound texts to its own webhook, which would stop texts reaching Acalys. Set it to use each sender's webhook.");
      }
    }

    const current = await this.campaignOrThrow(this.database.db, orgId, id);
    const submission = {
      messagingServiceSid: serviceSid, brandSid: brand.brandRegistrationSid, useCase: current.useCase, description: current.description!,
      messageFlow: current.messageFlow!, messageSamples: current.messageSamples, hasEmbeddedLinks: current.hasEmbeddedLinks!,
      hasEmbeddedPhone: current.hasEmbeddedPhone!, optInMessage: current.optInMessage, optOutMessage: current.optOutMessage,
      helpMessage: current.helpMessage, optInKeywords: current.optInKeywords, optOutKeywords: current.optOutKeywords,
      helpKeywords: current.helpKeywords, subscriberOptIn: current.subscriberOptIn, ageGated: current.ageGated,
      directLending: current.directLending, privacyPolicyUrl: current.privacyPolicyUrl, termsAndConditionsUrl: current.termsAndConditionsUrl,
    };
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "create_campaign", actorId: actor.actorId, idempotencyKey: input.idempotencyKey, request: submission,
    }, () => context.provider.createCampaign(context.credentials, submission), async (tx, operation, result) => {
      if (result.type === "succeeded") {
        await this.recordSubmittedCampaignTx(tx, orgId, current, result.value, context);
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.campaign_submitted", registration.id, "messaging_registration", {
        outcome: operation.state, failureCode: operation.failureCode,
      });
    }, (value) => value.sid);
    if (outcome.kind === "performed" && outcome.result.type === "refused") throw this.operationFailure(outcome.operation, "submitting the campaign");
    return this.getCampaign(orgId, id);
  }

  async recordSubmittedCampaignTx(tx: Transaction, orgId: string, campaign: CampaignRow, provided: ProviderCampaign, context: AccountContext) {
    await tx.update(usA2pCampaigns).set({
      campaignSid: provided.sid, messagingServiceSid: provided.messagingServiceSid, tcrCampaignId: provided.tcrCampaignId,
      providerAccountRef: context.accountRef, submittedAt: new Date(), updatedAt: new Date(),
    }).where(eq(usA2pCampaigns.id, campaign.id));
    // The customer's submission is now the provider's record: its status is the provider's word.
    await this.registrations.applyProviderStatusTx(tx, campaign.registrationId, orgId, {
      status: provided.status === "draft" ? "submitted" : provided.status, providerStatus: provided.providerStatus,
      errorCodes: provided.errorCodes, externalId: provided.sid,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Senders: attach a 10DLC sender to its campaign's messaging service, and confirm it
  // ---------------------------------------------------------------------------------------------

  /**
   * Put a sender in its campaign's messaging service -- a change on the provider, so explicit and
   * idempotent. The sender must be this organization's US long code on the campaign's own provider
   * account, in no other campaign (a sender belongs to one messaging service). Ready only once read
   * back from the provider -- and only if the sender's inbound route still reaches Acalys.
   */
  async attachSender(orgId: string, campaignId: string, input: { endpointId: string; idempotencyKey: string }, actor: UsActor) {
    const campaign = await this.campaignOrThrow(this.database.db, orgId, campaignId);
    const registration = await this.registrationOf(this.database.db, orgId, campaign.registrationId);
    const endpoint = await endpointById(this.database.db, orgId, input.endpointId);
    if (!endpoint) throw new ApiError(404, "SMS_ENDPOINT_NOT_FOUND", "No such messaging endpoint in this organization.");
    if (!endpoint.active || endpoint.kind !== "e164" || endpoint.senderClass === "toll_free" || endpointCountry(endpoint) !== "US") {
      throw new ApiError(422, "US_A2P_SENDER_NOT_ELIGIBLE", "Only an active US long code can be attached to an A2P campaign.");
    }
    if (endpoint.provider !== campaign.provider || endpoint.providerAccountId !== campaign.telephonyProviderAccountId) {
      throw new ApiError(422, "US_REGISTRATION_ACCOUNT_MISMATCH", "This sender is on another provider account than the campaign.");
    }
    if (!campaign.campaignSid || !campaign.messagingServiceSid || !["submitted", "pending", "approved"].includes(registration.status)) {
      throw new ApiError(409, "US_A2P_CAMPAIGN_NOT_SUBMITTED", "Submit the campaign before attaching senders to it.");
    }
    const [other] = await this.database.db.select().from(messagingEndpointRegistrations).where(and(
      eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, endpoint.id),
      eq(messagingEndpointRegistrations.registrationType, "us_a2p_campaign"),
    )).limit(1);
    if (other && other.registrationId !== registration.id) {
      throw new ApiError(409, "US_A2P_SENDER_IN_OTHER_CAMPAIGN", "This sender is already linked to another campaign; detach it first.");
    }
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getCampaign(orgId, campaignId);
    await this.assertNothingInFlight(orgId, registration.id, ["attach_sender", "detach_sender"], [input.idempotencyKey], endpoint.id);
    const context = await this.accountContext(orgId, campaign.telephonyProviderAccountId);
    const [number] = endpoint.phoneNumberId
      ? await this.database.db.select({ ownedSmsUrl: phoneNumbers.carrierOwnedSmsUrl }).from(phoneNumbers)
        .where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, endpoint.phoneNumberId))).limit(1)
      : [];
    let sender;
    let service;
    try {
      sender = await context.provider.findSender(context.credentials, endpoint.address);
      service = await context.provider.getMessagingService(context.credentials, campaign.messagingServiceSid);
    } catch (error) {
      throw providerUnavailable(error);
    }
    if (!sender) throw new ApiError(409, "US_SENDER_NOT_IN_ACCOUNT", "The provider account does not hold this number.");
    if (!service) throw new ApiError(409, "US_A2P_SERVICE_NOT_FOUND", "The campaign's messaging service is not on this provider account.");
    if (!service.useInboundWebhookOnNumber) {
      throw new ApiError(409, "US_A2P_SERVICE_OVERRIDES_INBOUND",
        "The campaign's messaging service sends inbound texts to its own webhook, which would stop texts reaching Acalys. Set it to use each sender's webhook.");
    }

    await this.database.db.insert(messagingEndpointRegistrations).values({
      orgId, endpointId: endpoint.id, registrationId: registration.id, registrationType: "us_a2p_campaign", createdBy: actor.actorId,
      assignmentStatus: "pending", assignmentResourceId: sender.resourceId,
    }).onConflictDoUpdate({
      target: [messagingEndpointRegistrations.endpointId, messagingEndpointRegistrations.registrationId],
      set: { assignmentStatus: "pending", assignmentResourceId: sender.resourceId, assignmentFailureCode: null },
    });
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: endpoint.id, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "attach_sender", actorId: actor.actorId, idempotencyKey: input.idempotencyKey, request: { endpointId: endpoint.id },
    }, () => context.provider.attachSender(context.credentials, campaign.messagingServiceSid!, sender.resourceId), async (tx, operation, result) => {
      if (result.type === "refused") {
        // Already in the service is the outcome asked for; anything else failed.
        await this.setAssignmentTx(tx, endpoint.id, registration.id, "failed", result.code);
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.sender_attached", registration.id, "messaging_registration", {
        endpointId: endpoint.id, outcome: operation.state, failureCode: operation.failureCode,
      });
    }, () => sender.resourceId);
    if (outcome.kind === "performed" && outcome.result.type !== "refused") {
      const present = await this.verifyAssignment(orgId, context, endpoint, registration.id, campaign.messagingServiceSid, sender.resourceId, number?.ownedSmsUrl ?? null);
      // A lost answer whose effect the read-back proves is no longer unknown.
      if (outcome.result.type === "outcome_unknown" && present) {
        await this.database.db.transaction((tx) => resolveUnknownOperationTx(tx, outcome.operation.id, { resourceId: sender.resourceId }));
      }
    }
    return this.getCampaign(orgId, campaignId);
  }

  /**
   * Read back where the sender is: in the campaign's service, and still answering inbound texts at
   * Acalys' route (its own webhook, no messaging application in front of it). Only then confirmed.
   */
  async verifyAssignment(
    orgId: string, context: AccountContext, endpoint: MessagingEndpointRef, registrationId: string, serviceSid: string, resourceId: string,
    ownedSmsUrl: string | null,
  ): Promise<boolean> {
    let pooled: string[];
    let sender;
    let service;
    try {
      pooled = await context.provider.listServiceSenders(context.credentials, serviceSid);
      sender = await context.provider.findSender(context.credentials, endpoint.address);
      service = await context.provider.getMessagingService(context.credentials, serviceSid);
    } catch {
      return false; // Left pending; reconciliation confirms it.
    }
    const inboundIntact = ownedSmsUrl === null
      || (sender !== null && sender.smsApplicationId === null && sender.smsUrl === ownedSmsUrl && service?.useInboundWebhookOnNumber === true);
    const status = !pooled.includes(resourceId) ? "pending" : inboundIntact ? "confirmed" : "failed";
    await this.database.db.transaction((tx) => this.setAssignmentTx(tx, endpoint.id, registrationId, status, status === "failed" ? "inbound_route_changed" : null));
    return pooled.includes(resourceId);
  }

  async setAssignmentTx(tx: Transaction, endpointId: string, registrationId: string, status: "pending" | "confirmed" | "failed" | "removed", failureCode: string | null) {
    await tx.update(messagingEndpointRegistrations).set({ assignmentStatus: status, assignmentFailureCode: failureCode, assignmentCheckedAt: new Date() })
      .where(and(eq(messagingEndpointRegistrations.endpointId, endpointId), eq(messagingEndpointRegistrations.registrationId, registrationId)));
  }

  /** Take a sender out of its campaign's messaging service, then unlink it. */
  async detachSender(orgId: string, campaignId: string, input: { endpointId: string; idempotencyKey: string }, actor: UsActor) {
    const campaign = await this.campaignOrThrow(this.database.db, orgId, campaignId);
    const [link] = await this.database.db.select().from(messagingEndpointRegistrations).where(and(
      eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, input.endpointId),
      eq(messagingEndpointRegistrations.registrationId, campaign.registrationId),
    )).limit(1);
    if (!link) throw new ApiError(404, "US_A2P_SENDER_NOT_ATTACHED", "This sender is not linked to the campaign.");
    if (link.assignmentResourceId && campaign.messagingServiceSid) {
      const context = await this.accountContext(orgId, campaign.telephonyProviderAccountId);
      const outcome = await runRegistrationOperation(this.database.db, {
        orgId, registrationId: campaign.registrationId, endpointId: input.endpointId, provider: context.providerKey,
        providerAccountId: context.accountId, operation: "detach_sender", actorId: actor.actorId, idempotencyKey: input.idempotencyKey,
        request: { endpointId: input.endpointId },
      }, () => context.provider.detachSender(context.credentials, campaign.messagingServiceSid!, link.assignmentResourceId!), async () => {}, () => null);
      // Not in the service already is the outcome asked for.
      if (outcome.kind === "performed" && outcome.result.type === "refused" && outcome.result.code !== "provider_resource_not_found") {
        throw this.operationFailure(outcome.operation, "detaching the sender");
      }
      // Unknown: the link stays until reconciliation sees whether the sender left the service.
      if (outcome.kind === "performed" && outcome.result.type === "outcome_unknown") return this.getCampaign(orgId, campaignId);
      if (outcome.kind === "replayed" && outcome.operation.state !== "succeeded") return this.getCampaign(orgId, campaignId);
    }
    await this.database.db.transaction(async (tx) => {
      await tx.delete(messagingEndpointRegistrations).where(and(
        eq(messagingEndpointRegistrations.endpointId, input.endpointId), eq(messagingEndpointRegistrations.registrationId, campaign.registrationId),
      ));
      await this.auditTx(tx, orgId, actor, "messaging_us.sender_detached", campaign.registrationId, "messaging_registration", { endpointId: input.endpointId });
    });
    return this.getCampaign(orgId, campaignId);
  }

  // ---------------------------------------------------------------------------------------------
  // Toll-free verification: draft, then an explicit submission (or a resubmission when allowed)
  // ---------------------------------------------------------------------------------------------

  async createTollFreeDraft(orgId: string, input: TollFreeDraftInput, actor: UsActor) {
    const endpoint = await endpointById(this.database.db, orgId, input.endpointId);
    if (!endpoint) throw new ApiError(404, "SMS_ENDPOINT_NOT_FOUND", "No such messaging endpoint in this organization.");
    if (endpoint.kind !== "e164" || !/^\+18(00|33|44|55|66|77|88)[0-9]{7}$/.test(endpoint.address)) {
      throw new ApiError(422, "US_TFV_SENDER_NOT_TOLL_FREE", "Toll-free verification is for a NANP toll-free number.");
    }
    if (!endpoint.providerAccountId) {
      throw new ApiError(409, "US_PROVIDER_ACCOUNT_REQUIRED", "Move this number onto a provider account before registering it.");
    }
    // A provider with no compliance integration cannot verify anything: refused with its typed error.
    this.providers.get(endpoint.provider);
    const profile = input.businessProfileId ? await this.profileOrThrow(this.database.db, orgId, input.businessProfileId) : null;
    if (profile && profile.telephonyProviderAccountId !== endpoint.providerAccountId) {
      throw new ApiError(422, "US_REGISTRATION_ACCOUNT_MISMATCH", "That business profile is on another provider account than this number.");
    }
    return this.database.db.transaction(async (tx) => {
      const [registration] = await tx.insert(messagingRegistrations).values({
        id: newId("messagingRegistration"), orgId, registrationType: "us_toll_free", jurisdiction: "US",
        label: `Toll-free verification ${endpoint.address}`, provider: endpoint.provider, telephonyProviderAccountId: endpoint.providerAccountId!,
        status: "draft", source: "external_portal", createdBy: actor.actorId,
      }).returning();
      const id = newId("usTollFreeVerification");
      const [row] = await tx.insert(usTollFreeVerifications).values({
        id, orgId, registrationId: registration!.id, provider: endpoint.provider, telephonyProviderAccountId: endpoint.providerAccountId!,
        endpointId: endpoint.id, tollfreeNumber: endpoint.address, origin: "acalys",
        customerProfileSid: profile?.customerProfileSid ?? null,
        ...this.tollFreeFields(input),
        ...this.sealSensitive(orgId, id, { businessRegistrationNumber: input.businessRegistrationNumber ?? null, notificationEmail: input.notificationEmail ?? null }),
      }).returning();
      await tx.insert(messagingEndpointRegistrations).values({
        orgId, endpointId: endpoint.id, registrationId: registration!.id, registrationType: "us_toll_free", createdBy: actor.actorId,
      });
      await this.auditTx(tx, orgId, actor, "messaging_us.toll_free_drafted", registration!.id, "messaging_registration", { endpointId: endpoint.id });
      return this.presentTollFreeRow(tx, row!);
    });
  }

  async updateTollFreeDraft(orgId: string, id: string, input: Partial<TollFreeDraftInput>, actor: UsActor) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.tollFreeOrThrow(tx, orgId, id);
      const registration = await this.registrationOf(tx, orgId, row.registrationId, true);
      if (!this.tollFreeEditable(registration.status as RegistrationStatus, row)) {
        throw new ApiError(409, "US_REGISTRATION_NOT_EDITABLE", "Only a draft, or a rejected verification the provider allows to be corrected, can be changed.");
      }
      const sensitive = this.openSensitive(row);
      const profile = input.businessProfileId ? await this.profileOrThrow(tx, orgId, input.businessProfileId) : null;
      if (profile && profile.telephonyProviderAccountId !== row.telephonyProviderAccountId) {
        throw new ApiError(422, "US_REGISTRATION_ACCOUNT_MISMATCH", "That business profile is on another provider account than this number.");
      }
      const [updated] = await tx.update(usTollFreeVerifications).set({
        ...this.tollFreeFields({ ...this.tollFreeDraftOf(row), ...input }),
        ...(profile ? { customerProfileSid: profile.customerProfileSid } : {}),
        ...this.sealSensitive(orgId, row.id, {
          businessRegistrationNumber: input.businessRegistrationNumber !== undefined ? input.businessRegistrationNumber : sensitive.businessRegistrationNumber,
          notificationEmail: input.notificationEmail !== undefined ? input.notificationEmail : sensitive.notificationEmail,
        }),
        updatedAt: new Date(),
      }).where(eq(usTollFreeVerifications.id, row.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_us.toll_free_draft_updated", registration.id, "messaging_registration", {});
      return this.presentTollFreeRow(tx, updated!);
    });
  }

  /**
   * Submit a draft toll-free verification, or resubmit a rejected one the provider allows to be
   * corrected. Requires the business profile to be approved by the provider, and the draft to be
   * complete under the rules in force now.
   */
  async submitTollFree(orgId: string, id: string, input: { idempotencyKey: string }, actor: UsActor) {
    const row = await this.tollFreeOrThrow(this.database.db, orgId, id);
    const registration = await this.registrationOf(this.database.db, orgId, row.registrationId);
    const status = registration.status as RegistrationStatus;
    if (!this.tollFreeEditable(status, row)) return this.getTollFree(orgId, id);
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getTollFree(orgId, id);
    await this.assertNothingInFlight(orgId, registration.id, ["create_toll_free_verification", "update_toll_free_verification"], [input.idempotencyKey]);
    const now = await databaseAuthorityNow(this.database.db);
    const sensitive = this.openSensitive(row);
    const problems = validateTollFree({ ...this.tollFreeDraftOf(row), ...sensitive, customerProfileSid: row.customerProfileSid }, now);
    if (problems.length > 0) throw invalid("US_TFV_INCOMPLETE", "This toll-free verification is not complete enough to submit.", problems);
    const [profile] = await this.database.db.select({ registration: messagingRegistrations }).from(usMessagingBusinessProfiles)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, usMessagingBusinessProfiles.registrationId))
      .where(and(eq(usMessagingBusinessProfiles.orgId, orgId), eq(usMessagingBusinessProfiles.telephonyProviderAccountId, row.telephonyProviderAccountId),
        eq(usMessagingBusinessProfiles.customerProfileSid, row.customerProfileSid!))).limit(1);
    if (!profile || !registrationUsable(snapshotOf(profile.registration), now)) {
      throw new ApiError(409, "US_BUSINESS_PROFILE_APPROVAL_REQUIRED", "The business profile must be approved by the provider before a toll-free verification can be submitted.");
    }
    const context = await this.accountContext(orgId, row.telephonyProviderAccountId);
    let senderResourceId = row.senderResourceId;
    if (!senderResourceId) {
      try {
        senderResourceId = (await context.provider.findSender(context.credentials, row.tollfreeNumber))?.resourceId ?? null;
      } catch (error) {
        throw providerUnavailable(error);
      }
      if (!senderResourceId) throw new ApiError(409, "US_SENDER_NOT_IN_ACCOUNT", "The provider account does not hold this number.");
    }
    const resubmission = status === "rejected" && row.verificationSid !== null;
    const submission: TollFreeVerificationSubmission = {
      senderResourceId, customerProfileSid: row.customerProfileSid!, businessName: row.businessName!, businessWebsite: row.businessWebsite!,
      notificationEmail: sensitive.notificationEmail!, businessType: row.businessType!,
      businessRegistrationNumber: sensitive.businessRegistrationNumber, businessRegistrationAuthority: row.businessRegistrationAuthority,
      businessRegistrationCountry: row.businessRegistrationCountry, doingBusinessAs: row.doingBusinessAs,
      useCaseCategories: row.useCaseCategories, useCaseSummary: row.useCaseSummary!, productionMessageSample: row.productionMessageSample!,
      optInType: row.optInType!, optInImageUrls: row.optInImageUrls, messageVolume: row.messageVolume!,
      optInConfirmationMessage: row.optInConfirmationMessage, helpMessageSample: row.helpMessageSample, optInKeywords: row.optInKeywords,
      ageGatedContent: row.ageGatedContent, additionalInformation: row.additionalInformation,
      privacyPolicyUrl: row.privacyPolicyUrl, termsAndConditionsUrl: row.termsAndConditionsUrl,
      // Echoed back by the provider: how a submission whose answer was lost is found again.
      externalReferenceId: row.id,
    };
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: row.endpointId, provider: context.providerKey, providerAccountId: context.accountId,
      operation: resubmission ? "update_toll_free_verification" : "create_toll_free_verification", actorId: actor.actorId,
      // The request hash covers what is submitted, never the sensitive values themselves in clear.
      idempotencyKey: input.idempotencyKey, request: { ...submission, notificationEmail: null, businessRegistrationNumber: null, version: row.updatedAt.toISOString() },
    }, () => (resubmission
      ? context.provider.updateTollFreeVerification(context.credentials, row.verificationSid!, submission)
      : context.provider.createTollFreeVerification(context.credentials, submission)),
    async (tx, operation, result) => {
      if (result.type === "succeeded") await this.recordSubmittedTollFreeTx(tx, orgId, row, result.value, context);
      await this.auditTx(tx, orgId, actor, resubmission ? "messaging_us.toll_free_resubmitted" : "messaging_us.toll_free_submitted", registration.id,
        "messaging_registration", { outcome: operation.state, failureCode: operation.failureCode });
    }, (value) => value.sid);
    if (outcome.kind === "performed" && outcome.result.type === "refused") throw this.operationFailure(outcome.operation, "submitting the toll-free verification");
    return this.getTollFree(orgId, id);
  }

  async recordSubmittedTollFreeTx(tx: Transaction, orgId: string, row: TollFreeRow, provided: ProviderTollFreeVerification, context: AccountContext) {
    await tx.update(usTollFreeVerifications).set({
      verificationSid: provided.sid, senderResourceId: provided.senderResourceId ?? row.senderResourceId, editAllowed: provided.editAllowed,
      editExpiration: provided.editExpiration, providerAccountRef: context.accountRef, submittedAt: new Date(), updatedAt: new Date(),
    }).where(eq(usTollFreeVerifications.id, row.id));
    await this.registrations.applyProviderStatusTx(tx, row.registrationId, orgId, {
      status: provided.status === "draft" || provided.status === "rejected" ? "submitted" : provided.status,
      providerStatus: provided.providerStatus, errorCodes: provided.rejectionCodes, externalId: provided.sid,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------

  /**
   * Whether this Idempotency-Key already names an attempt: a replay, answered from the journal and
   * the record as they are now, before anything is checked or asked of the provider again. A key
   * used for another registration is a conflict.
   */
  private async isReplay(orgId: string, registrationId: string, idempotencyKey: string): Promise<boolean> {
    const [existing] = await this.database.db.select({ registrationId: messagingRegistrationOperations.registrationId })
      .from(messagingRegistrationOperations).where(and(
        eq(messagingRegistrationOperations.orgId, orgId),
        eq(messagingRegistrationOperations.idempotencyKeyHash, sha256Hex(`us-registration:${idempotencyKey}`)),
      )).limit(1);
    if (!existing) return false;
    if (existing.registrationId !== registrationId) {
      throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different registration action.");
    }
    return true;
  }

  /**
   * An earlier attempt whose outcome is not settled yet blocks another before anything is asked of
   * the provider: it may already have done what this one would do again.
   */
  private async assertNothingInFlight(
    orgId: string, registrationId: string, operations: readonly OperationRow["operation"][], ownKeys: readonly string[], endpointId: string | null = null,
  ) {
    // The caller's own key is a replay, which the journal answers; only someone else's attempt blocks.
    const own = ownKeys.map((value) => sha256Hex(`us-registration:${value}`));
    const [inFlight] = await this.database.db.select({ id: messagingRegistrationOperations.id }).from(messagingRegistrationOperations).where(and(
      eq(messagingRegistrationOperations.orgId, orgId), eq(messagingRegistrationOperations.registrationId, registrationId),
      inArray(messagingRegistrationOperations.operation, [...operations]), inArray(messagingRegistrationOperations.state, ["started", "outcome_unknown"]),
      ...(endpointId ? [eq(messagingRegistrationOperations.endpointId, endpointId)] : []),
      ...(own.length > 0 ? [or(isNull(messagingRegistrationOperations.idempotencyKeyHash), notInArray(messagingRegistrationOperations.idempotencyKeyHash, own))!] : []),
    )).limit(1);
    if (inFlight) {
      throw new ApiError(409, "US_REGISTRATION_OPERATION_IN_PROGRESS",
        "The same action is already in progress for this registration, or its outcome is still being confirmed with the provider.", { operationId: inFlight.id });
    }
  }

  private tollFreeEditable(status: RegistrationStatus, row: TollFreeRow): boolean {
    if (status === "draft") return true;
    return status === "rejected" && row.editAllowed === true && (row.editExpiration === null || row.editExpiration.getTime() > Date.now());
  }

  /**
   * A refusal from the provider, as a typed error. (An unknown outcome is not an error: the record is
   * returned with its last operation `outcome_unknown`, and reconciliation settles it.)
   */
  private operationFailure(operation: OperationRow, what: string): ApiError {
    return new ApiError(422, "US_REGISTRATION_PROVIDER_REFUSED", `The provider refused ${what}.`, { operationId: operation.id, failureCode: operation.failureCode });
  }

  private campaignFields(input: Partial<CampaignDraftInput>) {
    return {
      ...(input.useCase !== undefined ? { useCase: input.useCase } : {}),
      ...(input.messagingServiceSid !== undefined ? { messagingServiceSid: input.messagingServiceSid } : {}),
      description: input.description ?? null,
      messageFlow: input.messageFlow ?? null,
      messageSamples: [...(input.messageSamples ?? [])],
      hasEmbeddedLinks: input.hasEmbeddedLinks ?? null,
      hasEmbeddedPhone: input.hasEmbeddedPhone ?? null,
      optInMessage: input.optInMessage ?? null,
      optOutMessage: input.optOutMessage ?? null,
      helpMessage: input.helpMessage ?? null,
      optInKeywords: [...(input.optInKeywords ?? [])],
      optOutKeywords: [...(input.optOutKeywords ?? [])],
      helpKeywords: [...(input.helpKeywords ?? [])],
      subscriberOptIn: input.subscriberOptIn ?? null,
      ageGated: input.ageGated ?? false,
      directLending: input.directLending ?? false,
      privacyPolicyUrl: input.privacyPolicyUrl ?? null,
      termsAndConditionsUrl: input.termsAndConditionsUrl ?? null,
    };
  }

  private draftOf(campaign: CampaignRow) {
    return {
      useCase: campaign.useCase, messagingServiceSid: campaign.messagingServiceSid, description: campaign.description,
      messageFlow: campaign.messageFlow, messageSamples: campaign.messageSamples, hasEmbeddedLinks: campaign.hasEmbeddedLinks,
      hasEmbeddedPhone: campaign.hasEmbeddedPhone, optInMessage: campaign.optInMessage, optOutMessage: campaign.optOutMessage,
      helpMessage: campaign.helpMessage, optInKeywords: campaign.optInKeywords, optOutKeywords: campaign.optOutKeywords,
      helpKeywords: campaign.helpKeywords, subscriberOptIn: campaign.subscriberOptIn, ageGated: campaign.ageGated,
      directLending: campaign.directLending, privacyPolicyUrl: campaign.privacyPolicyUrl, termsAndConditionsUrl: campaign.termsAndConditionsUrl,
    };
  }

  private tollFreeFields(input: Partial<TollFreeDraftInput>) {
    return {
      businessName: input.businessName ?? null,
      businessWebsite: input.businessWebsite ?? null,
      businessType: input.businessType ?? null,
      businessRegistrationAuthority: input.businessRegistrationAuthority ?? null,
      businessRegistrationCountry: input.businessRegistrationCountry ?? null,
      doingBusinessAs: input.doingBusinessAs ?? null,
      useCaseCategories: [...(input.useCaseCategories ?? [])],
      useCaseSummary: input.useCaseSummary ?? null,
      productionMessageSample: input.productionMessageSample ?? null,
      optInType: input.optInType ?? null,
      optInImageUrls: [...(input.optInImageUrls ?? [])],
      messageVolume: input.messageVolume ?? null,
      optInConfirmationMessage: input.optInConfirmationMessage ?? null,
      helpMessageSample: input.helpMessageSample ?? null,
      optInKeywords: [...(input.optInKeywords ?? [])],
      ageGatedContent: input.ageGatedContent ?? false,
      additionalInformation: input.additionalInformation ?? null,
      privacyPolicyUrl: input.privacyPolicyUrl ?? null,
      termsAndConditionsUrl: input.termsAndConditionsUrl ?? null,
    };
  }

  private tollFreeDraftOf(row: TollFreeRow) {
    return {
      businessName: row.businessName, businessWebsite: row.businessWebsite, businessType: row.businessType,
      businessRegistrationAuthority: row.businessRegistrationAuthority, businessRegistrationCountry: row.businessRegistrationCountry,
      doingBusinessAs: row.doingBusinessAs, useCaseCategories: row.useCaseCategories, useCaseSummary: row.useCaseSummary,
      productionMessageSample: row.productionMessageSample, optInType: row.optInType, optInImageUrls: row.optInImageUrls,
      messageVolume: row.messageVolume, optInConfirmationMessage: row.optInConfirmationMessage, helpMessageSample: row.helpMessageSample,
      optInKeywords: row.optInKeywords, ageGatedContent: row.ageGatedContent, additionalInformation: row.additionalInformation,
      privacyPolicyUrl: row.privacyPolicyUrl, termsAndConditionsUrl: row.termsAndConditionsUrl,
    };
  }

  /** The registration number and notification e-mail, sealed to this organization and row. Nothing when both are empty. */
  private sealSensitive(orgId: string, id: string, values: { businessRegistrationNumber: string | null; notificationEmail: string | null }) {
    if (!values.businessRegistrationNumber && !values.notificationEmail) {
      return { sensitiveCiphertext: null, sensitiveIv: null, sensitiveTag: null, sensitiveKeyVersion: null };
    }
    const sealed = this.encryption.encrypt(JSON.stringify(values), usTollFreeSensitiveAad(orgId, id));
    return { sensitiveCiphertext: sealed.ciphertext, sensitiveIv: sealed.iv, sensitiveTag: sealed.tag, sensitiveKeyVersion: sealed.keyVersion };
  }

  private openSensitive(row: TollFreeRow): { businessRegistrationNumber: string | null; notificationEmail: string | null } {
    if (!row.sensitiveCiphertext || !row.sensitiveIv || !row.sensitiveTag || row.sensitiveKeyVersion === null) {
      return { businessRegistrationNumber: null, notificationEmail: null };
    }
    const plain = this.encryption.decrypt({
      ciphertext: row.sensitiveCiphertext, iv: row.sensitiveIv, tag: row.sensitiveTag, keyVersion: row.sensitiveKeyVersion,
    }, usTollFreeSensitiveAad(row.orgId, row.id));
    const parsed = JSON.parse(plain) as { businessRegistrationNumber?: unknown; notificationEmail?: unknown };
    return {
      businessRegistrationNumber: typeof parsed.businessRegistrationNumber === "string" ? parsed.businessRegistrationNumber : null,
      notificationEmail: typeof parsed.notificationEmail === "string" ? parsed.notificationEmail : null,
    };
  }

  private async presentCampaignRow(db: Reader, campaign: CampaignRow) {
    const registration = await this.registrationOf(db, campaign.orgId, campaign.registrationId);
    const links = await db.select().from(messagingEndpointRegistrations).where(and(
      eq(messagingEndpointRegistrations.orgId, campaign.orgId), eq(messagingEndpointRegistrations.registrationId, campaign.registrationId),
    ));
    const [operation] = await db.select().from(messagingRegistrationOperations).where(and(
      eq(messagingRegistrationOperations.orgId, campaign.orgId), eq(messagingRegistrationOperations.registrationId, campaign.registrationId),
    )).orderBy(desc(messagingRegistrationOperations.startedAt)).limit(1);
    return presentCampaign(campaign, registration, links, operation ?? null);
  }

  private async presentTollFreeRow(db: Reader, row: TollFreeRow) {
    const registration = await this.registrationOf(db, row.orgId, row.registrationId);
    const [operation] = await db.select().from(messagingRegistrationOperations).where(and(
      eq(messagingRegistrationOperations.orgId, row.orgId), eq(messagingRegistrationOperations.registrationId, row.registrationId),
    )).orderBy(desc(messagingRegistrationOperations.startedAt)).limit(1);
    return presentTollFree(row, registration, this.openSensitive(row), operation ?? null);
  }

  private async registrationOf(db: Reader, orgId: string, id: string, forUpdate = false) {
    const query = db.select().from(messagingRegistrations)
      .where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, id))).limit(1);
    const [row] = forUpdate ? await query.for("update") : await query;
    if (!row) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    return row;
  }

  private async campaignOrThrow(db: Reader, orgId: string, id: string): Promise<CampaignRow> {
    const [row] = await db.select().from(usA2pCampaigns).where(and(eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.id, id))).limit(1);
    if (!row) throw new ApiError(404, "US_A2P_CAMPAIGN_NOT_FOUND", "No such campaign in this organization.");
    return row;
  }

  private async brandOrThrow(db: Reader, orgId: string, id: string) {
    const [row] = await db.select().from(usA2pBrands).where(and(eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.id, id))).limit(1);
    if (!row) throw new ApiError(404, "US_A2P_BRAND_NOT_FOUND", "No such brand in this organization.");
    return row;
  }

  private async profileOrThrow(db: Reader, orgId: string, id: string) {
    const [row] = await db.select().from(usMessagingBusinessProfiles)
      .where(and(eq(usMessagingBusinessProfiles.orgId, orgId), eq(usMessagingBusinessProfiles.id, id))).limit(1);
    if (!row) throw new ApiError(404, "US_BUSINESS_PROFILE_NOT_FOUND", "No such business profile in this organization.");
    return row;
  }

  private async tollFreeOrThrow(db: Reader, orgId: string, id: string): Promise<TollFreeRow> {
    const [row] = await db.select().from(usTollFreeVerifications)
      .where(and(eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.id, id))).limit(1);
    if (!row) throw new ApiError(404, "US_TFV_NOT_FOUND", "No such toll-free verification in this organization.");
    return row;
  }

  /** Ids and closed codes only: never a registration number, an e-mail, sample text or a provider body. */
  private async auditTx(tx: Transaction, orgId: string, actor: UsActor, action: string, resourceId: string, resourceType: string, metadata: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType: actor.authType === "session" ? "user" : "api_key", actorId: actor.actorId,
      action, resourceType, resourceId, requestId: actor.requestId, metadata,
    });
  }
}

/** A messaging service Acalys creates, named so a lost answer can find it again. */
export function serviceName(registrationId: string): string {
  return `Acalys A2P ${registrationId}`.slice(0, 64);
}

function rank(status: RegistrationStatus): number {
  return { approved: 5, pending: 4, submitted: 3, rejected: 2, suspended: 2, action_required: 1, draft: 0, expired: 0, cancelled: 0 }[status];
}

