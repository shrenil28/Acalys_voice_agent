import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, notInArray, or } from "drizzle-orm";
import { EncryptionService } from "../../../../common/crypto/encryption.service.js";
import { databaseAuthorityNow } from "../../../../common/db/authority-time.js";
import { Database } from "../../../../common/db/database.js";
import { isPostgresConstraint } from "../../../../common/db/postgres-error.js";
import {
  auditEvents, messagingEndpointRegistrations, messagingEndpoints, messagingProviderBindings, messagingRegistrationOperations,
  messagingRegistrations, phoneNumbers, telephonyProviderAccounts, usA2pBrands, usA2pCampaigns, usMessagingBusinessProfiles,
  usTollFreeVerifications,
} from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { sha256Hex } from "../../../../common/security/hashing.js";
import { newId } from "../../../../common/security/ids.js";
import { TelephonyCarrierCredentialResolver } from "../../../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { ProviderApiError } from "../../../telephony/providers/http/provider-api.js";
import { telephonyCredentialSpec } from "../../../telephony/providers/telephony-provider-specs.js";
import { endpointById, endpointCapabilities, endpointCountry, endpointRef } from "../../messaging-endpoints.js";
import { SmsProviderRegistry } from "../../sms-provider-registry.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
import { MessagingComplianceProviderRegistry } from "../compliance-provider-registry.js";
import {
  bindingRouteRef,
  type BrandSubmission, type CampaignRef, type ComplianceCredentials, type MessagingComplianceProvider, type ProviderBrand,
  type ProviderBusinessProfile, type ProviderCampaign, type ProviderMessagingService, type ProviderSender,
  type ProviderTollFreeVerification, type SenderAssignmentState, type TollFreeBusinessContact, type TollFreeVerificationSubmission,
} from "../compliance-provider.js";
import { MessagingRegistrationService } from "../messaging-registration.service.js";
import { registrationUsable, type RegistrationStatus } from "../registration-domain.js";
import { snapshotOf } from "../messaging-registration.service.js";
import { presentBrand, presentBusinessProfile, presentCampaign, presentTollFree } from "./us-presenters.js";
import { resolveUnknownOperationTx, runRegistrationOperation, type OperationRow } from "./us-registration-operations.js";
import { usBrandSensitiveAad, usTollFreeSensitiveAad } from "./us-toll-free-aad.js";
import {
  validateBrand, validateCampaign, validateTollFree, type BrandDraftFacts, type TollFreeContactDraft, type ValidationProblem,
} from "./us-registration-validation.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Reader = Pick<Database["db"], "select">;
type CampaignRow = typeof usA2pCampaigns.$inferSelect;
type TollFreeRow = typeof usTollFreeVerifications.$inferSelect;
type BrandRow = typeof usA2pBrands.$inferSelect;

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
  readonly optInWorkflow?: string | null | undefined;
  readonly optInImageUrls?: readonly string[] | undefined;
  readonly messageVolume?: string | null | undefined;
  readonly optInConfirmationMessage?: string | null | undefined;
  readonly helpMessageSample?: string | null | undefined;
  readonly optInKeywords?: readonly string[] | undefined;
  readonly ageGatedContent?: boolean | undefined;
  readonly additionalInformation?: string | null | undefined;
  readonly privacyPolicyUrl?: string | null | undefined;
  readonly termsAndConditionsUrl?: string | null | undefined;
  readonly contact?: TollFreeContactDraft | null | undefined;
};

/** A brand drafted for a provider that takes brands by API. */
export type BrandDraftInput = {
  readonly providerAccountId: string;
  readonly entityType: string;
  readonly displayName: string;
} & { readonly [K in Exclude<keyof BrandDraftFacts, "entityType" | "displayName">]?: string | null | undefined };

/** What a drafted brand keeps encrypted: tax ids, the owner's and contact's names, e-mails, phones and address. */
type BrandSensitive = Pick<BrandDraftFacts,
  "ein" | "firstName" | "lastName" | "phone" | "mobilePhone" | "email" | "businessContactEmail" | "street" | "city" | "state" | "postalCode" | "altBusinessId">;
const BRAND_SENSITIVE_KEYS: readonly (keyof BrandSensitive)[] = [
  "ein", "firstName", "lastName", "phone", "mobilePhone", "email", "businessContactEmail", "street", "city", "state", "postalCode", "altBusinessId",
];

/** What a toll-free verification keeps encrypted. */
type TollFreeSensitive = { businessRegistrationNumber: string | null; notificationEmail: string | null; contact: TollFreeContactDraft | null };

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
    private readonly smsProviders: SmsProviderRegistry,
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
    const capabilities = provider.capabilities;
    let profiles: ProviderBusinessProfile[];
    let brands: ProviderBrand[];
    // Every campaign the account shows, with its container (when the provider keeps one) and the senders assigned to it.
    const found: Array<{ campaign: ProviderCampaign; service: ProviderMessagingService | null; senders: string[] }> = [];
    try {
      profiles = capabilities.businessProfile === "discover" ? await provider.listBusinessProfiles(credentials) : [];
      brands = await provider.listBrands(credentials);
      if (capabilities.campaignContainer === "messaging_service") {
        const services = await this.containers(provider).listMessagingServices!(credentials);
        for (const service of services) {
          for (const campaign of await provider.listCampaigns(credentials, { messagingServiceSid: service.sid })) {
            found.push({ campaign, service, senders: await provider.listCampaignSenders(credentials, campaignRefOf(campaign)) });
          }
        }
      } else {
        for (const brand of brands) {
          for (const campaign of await provider.listCampaigns(credentials, { brandSid: brand.sid })) {
            found.push({ campaign, service: null, senders: await provider.listCampaignSenders(credentials, campaignRefOf(campaign)) });
          }
        }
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
          tollFreeByEndpoint.set(endpoint.id, await provider.listTollFreeVerifications(credentials, {
            senderResourceId: sender.resourceId, tollfreeNumber: endpoint.address,
          }));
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
      for (const { campaign, service, senders: assigned } of found) {
        const brandId = campaign.brandSid ? brandIds.get(campaign.brandSid) : undefined;
        // A campaign on a brand this account does not have is not this business's to rely on.
        if (!brandId) { summary.campaignsSkipped += 1; continue; }
        const campaignRow = await this.upsertCampaignTx(tx, orgId, context, service, campaign, brandId, actor);
        summary.campaigns += 1;
        for (const endpoint of endpoints) {
          const resourceId = senders.get(endpoint.id);
          if (!resourceId || !assigned.includes(resourceId)) continue;
          if (await this.confirmSenderTx(tx, orgId, endpoint, campaignRow.registrationId, resourceId, actor)) summary.sendersConfirmed += 1;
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
      // A brand drafted here keeps what the business entered; the provider's facts are added beside it.
      await tx.update(usA2pBrands).set({
        ...(existing.origin === "acalys" ? { identityStatus: brand.identityStatus, tcrBrandId: brand.tcrBrandId, brandScore: brand.brandScore } : fields),
        updatedAt: new Date(),
      }).where(eq(usA2pBrands.id, existing.id));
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

  /**
   * A campaign the provider shows, recorded or refreshed. The same campaign as a local row: the
   * draft submitted on that container (a provider that keeps campaigns in one), the row with that
   * campaign id, or the draft whose reference the provider echoes back.
   */
  async upsertCampaignTx(
    tx: Transaction, orgId: string, context: AccountContext, service: ProviderMessagingService | null, campaign: ProviderCampaign, brandId: string,
    actor: UsActor,
  ): Promise<CampaignRow> {
    const provided = {
      campaignSid: campaign.sid, messagingServiceSid: campaign.messagingServiceSid, serviceUsesSenderWebhook: service?.useInboundWebhookOnNumber ?? null,
      tcrCampaignId: campaign.tcrCampaignId, providerAccountRef: context.accountRef,
    };
    const sameAccount = [eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.telephonyProviderAccountId, context.accountId)];
    const [existing] = await tx.select().from(usA2pCampaigns).where(and(...sameAccount, or(
      ...(campaign.messagingServiceSid ? [eq(usA2pCampaigns.messagingServiceSid, campaign.messagingServiceSid)] : []),
      eq(usA2pCampaigns.campaignSid, campaign.sid),
      ...(campaign.referenceId && /^usca_[0-9a-z]{26}$/.test(campaign.referenceId) ? [and(eq(usA2pCampaigns.id, campaign.referenceId), isNull(usA2pCampaigns.campaignSid))] : []),
    ))).limit(1);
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
      campaignContainer: context.provider.capabilities.campaignContainer,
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
    const rows = await this.database.db.select().from(usA2pBrands)
      .where(eq(usA2pBrands.orgId, orgId)).orderBy(desc(usA2pBrands.createdAt)).limit(200);
    return { items: await Promise.all(rows.map((brand) => this.presentBrandRow(this.database.db, brand))) };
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
    if (!brand.brandRegistrationSid) throw new ApiError(409, "US_A2P_BRAND_NOT_SUBMITTED", "Submit the brand before choosing a use case.");
    const context = await this.accountContext(orgId, brand.telephonyProviderAccountId);
    let codes: string[];
    try {
      let messagingServiceSid: string | null = null;
      if (context.provider.capabilities.campaignContainer === "messaging_service") {
        const services = await this.containers(context.provider).listMessagingServices!(context.credentials);
        if (services.length === 0) {
          throw new ApiError(409, "US_USE_CASES_UNAVAILABLE", "The provider lists use cases through a messaging service, and this account has none yet.");
        }
        messagingServiceSid = services[0]!.sid;
      }
      codes = await context.provider.listCampaignUseCases(context.credentials, { brandSid: brand.brandRegistrationSid, messagingServiceSid });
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
    // A provider with no compliance integration cannot register anything: refused with its typed error.
    const container = this.providers.get(brand.provider).capabilities.campaignContainer;
    if (container !== "messaging_service" && input.messagingServiceSid) {
      throw new ApiError(422, "US_A2P_SERVICE_NOT_APPLICABLE", "This provider keeps no messaging service for a campaign; leave it empty.");
    }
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
          campaignContainer: container, ...this.campaignFields(input), useCase: input.useCase,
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
      if (campaign.campaignContainer !== "messaging_service" && input.messagingServiceSid) {
        throw new ApiError(422, "US_A2P_SERVICE_NOT_APPLICABLE", "This provider keeps no messaging service for a campaign; leave it empty.");
      }
      const [updated] = await tx.update(usA2pCampaigns).set({ ...this.campaignFields({ ...this.draftOf(campaign), ...input }), updatedAt: new Date() })
        .where(eq(usA2pCampaigns.id, campaign.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_us.campaign_draft_updated", registration.id, "messaging_registration", {});
      return this.presentCampaignRow(tx, updated!);
    });
  }

  /**
   * Submit a draft campaign to the provider -- a paid, reviewed registration, so only on an explicit
   * request that acknowledges the fees (and the provider's campaign terms, where it asks), with an
   * Idempotency-Key. Upstream must be ready first (an approved brand by a verified source), and the
   * draft must be complete under the rules in force now and the provider's own. For a provider that
   * keeps campaigns in a messaging service, one is created first when the draft names none, set so
   * each sender's own inbound webhook keeps receiving its texts. Where the provider takes Acalys'
   * own reference, the campaign row id goes with it, so a lost answer is found again exactly.
   */
  async submitCampaign(
    orgId: string, id: string, input: { idempotencyKey: string; acknowledgeFees: boolean; acknowledgeProviderTerms?: boolean | undefined }, actor: UsActor,
  ) {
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
    if (!brand.brandRegistrationSid || !registrationUsable(snapshotOf(brandRegistration), now)) {
      throw new ApiError(409, "US_A2P_BRAND_APPROVAL_REQUIRED", "The brand must be approved by the provider before a campaign can be submitted.", {
        brandStatus: brandRegistration.status,
      });
    }
    const providerIntegration = this.providers.get(campaign.provider);
    const problems = validateCampaign({ ...this.draftOf(campaign), messageSamples: campaign.messageSamples }, now, providerIntegration.requirements);
    if (problems.length > 0) throw invalid("US_A2P_CAMPAIGN_INCOMPLETE", "This campaign is not complete enough to submit.", problems);
    if (!input.acknowledgeFees) {
      throw new ApiError(422, "US_REGISTRATION_FEES_NOT_ACKNOWLEDGED", "Submitting a campaign incurs the provider's registration fees; acknowledge them to submit.");
    }
    if (providerIntegration.capabilities.campaignTermsAcknowledgement && input.acknowledgeProviderTerms !== true) {
      throw new ApiError(422, "US_PROVIDER_TERMS_NOT_ACKNOWLEDGED", "The provider asks the business to accept its campaign terms; acknowledge them to submit.");
    }
    const context = await this.accountContext(orgId, campaign.telephonyProviderAccountId);

    let serviceSid = campaign.messagingServiceSid;
    if (campaign.campaignContainer === "messaging_service") {
      const containers = this.containers(context.provider);
      if (!serviceSid) {
        const outcome = await runRegistrationOperation(this.database.db, {
          orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
          operation: "create_messaging_service", actorId: actor.actorId, idempotencyKey: `${input.idempotencyKey}:service`, request: { id },
        }, () => containers.createMessagingService!(context.credentials, { friendlyName: serviceName(registration.id) }),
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
          service = await containers.getMessagingService!(context.credentials, serviceSid);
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
    }

    const current = await this.campaignOrThrow(this.database.db, orgId, id);
    const submission = {
      messagingServiceSid: current.campaignContainer === "messaging_service" ? serviceSid : null,
      brandSid: brand.brandRegistrationSid, useCase: current.useCase, description: current.description!,
      messageFlow: current.messageFlow!, messageSamples: current.messageSamples, hasEmbeddedLinks: current.hasEmbeddedLinks!,
      hasEmbeddedPhone: current.hasEmbeddedPhone!, optInMessage: current.optInMessage, optOutMessage: current.optOutMessage,
      helpMessage: current.helpMessage, optInKeywords: current.optInKeywords, optOutKeywords: current.optOutKeywords,
      helpKeywords: current.helpKeywords, subscriberOptIn: current.subscriberOptIn, ageGated: current.ageGated,
      directLending: current.directLending, privacyPolicyUrl: current.privacyPolicyUrl, termsAndConditionsUrl: current.termsAndConditionsUrl,
      referenceId: current.id, providerTermsAccepted: input.acknowledgeProviderTerms === true,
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
      campaignSid: provided.sid,
      ...(campaign.campaignContainer === "messaging_service" ? { messagingServiceSid: provided.messagingServiceSid } : {}),
      tcrCampaignId: provided.tcrCampaignId, providerAccountRef: context.accountRef, submittedAt: new Date(), updatedAt: new Date(),
    }).where(eq(usA2pCampaigns.id, campaign.id));
    // The customer's submission is now the provider's record: its status is the provider's word.
    await this.registrations.applyProviderStatusTx(tx, campaign.registrationId, orgId, {
      status: provided.status === "draft" ? "submitted" : provided.status, providerStatus: provided.providerStatus,
      errorCodes: provided.errorCodes, externalId: provided.sid,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Senders: assign a 10DLC sender to its campaign, and confirm it by read-back
  // ---------------------------------------------------------------------------------------------

  /**
   * Assign a sender to its campaign -- a change on the provider, so explicit and idempotent: into the
   * campaign's messaging service (a provider that keeps one), or to the campaign directly. The sender
   * must be this organization's US long code on the campaign's own provider account, in no other
   * campaign (one sender, one campaign), and its inbound texts must already reach Acalys. Confirmed
   * only once read back from the provider -- and only while that inbound route is still Acalys'.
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
    const ref = campaignRefOfRow(campaign);
    if (!ref || !["submitted", "pending", "approved"].includes(registration.status)) {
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
    const expected = await this.expectedInboundRoute(endpoint);
    if (expected.kind === "unconfirmed") {
      throw new ApiError(409, "US_SENDER_INBOUND_ROUTE_NOT_READY",
        "This sender is not confirmed on Acalys' messaging route yet, so replies such as STOP might not reach Acalys. Wait for it, then attach it.");
    }
    let sender: ProviderSender | null;
    let service: ProviderMessagingService | null = null;
    try {
      sender = await context.provider.findSender(context.credentials, endpoint.address);
      if (ref.messagingServiceSid) service = await this.containers(context.provider).getMessagingService!(context.credentials, ref.messagingServiceSid);
    } catch (error) {
      throw providerUnavailable(error);
    }
    if (!sender) throw new ApiError(409, "US_SENDER_NOT_IN_ACCOUNT", "The provider account does not hold this number.");
    if (ref.messagingServiceSid && !service) throw new ApiError(409, "US_A2P_SERVICE_NOT_FOUND", "The campaign's messaging service is not on this provider account.");
    if (service && !service.useInboundWebhookOnNumber) {
      throw new ApiError(409, "US_A2P_SERVICE_OVERRIDES_INBOUND",
        "The campaign's messaging service sends inbound texts to its own webhook, which would stop texts reaching Acalys. Set it to use each sender's webhook.");
    }
    const found = sender;

    await this.database.db.insert(messagingEndpointRegistrations).values({
      orgId, endpointId: endpoint.id, registrationId: registration.id, registrationType: "us_a2p_campaign", createdBy: actor.actorId,
      assignmentStatus: "pending", assignmentResourceId: found.resourceId,
    }).onConflictDoUpdate({
      target: [messagingEndpointRegistrations.endpointId, messagingEndpointRegistrations.registrationId],
      set: { assignmentStatus: "pending", assignmentResourceId: found.resourceId, assignmentFailureCode: null },
    });
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: endpoint.id, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "attach_sender", actorId: actor.actorId, idempotencyKey: input.idempotencyKey, request: { endpointId: endpoint.id },
    }, () => context.provider.assignSender(context.credentials, ref, found), async (tx, operation, result) => {
      if (result.type === "refused") {
        await this.setAssignmentTx(tx, endpoint.id, registration.id, "failed", result.code);
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.sender_attached", registration.id, "messaging_registration", {
        endpointId: endpoint.id, outcome: operation.state, failureCode: operation.failureCode,
      });
    }, () => found.resourceId);
    if (outcome.kind === "performed" && outcome.result.type !== "refused") {
      const observed = await this.verifyAssignment(orgId, context, endpoint, registration.id, ref, found);
      // A lost answer whose effect the read-back proves (assigned, or accepted and pending) is no longer unknown.
      if (outcome.result.type === "outcome_unknown" && (observed === "assigned" || observed === "pending")) {
        await this.database.db.transaction((tx) => resolveUnknownOperationTx(tx, outcome.operation.id, { resourceId: found.resourceId }));
      }
    }
    return this.getCampaign(orgId, campaignId);
  }

  /**
   * The inbound route a sender must still show for Acalys to receive its texts: the binding Acalys
   * confirmed it on (a provider that routes by binding), or the URL Acalys wrote on the number, or
   * nothing to compare (a number whose route Acalys never wrote).
   */
  async expectedInboundRoute(endpoint: MessagingEndpointRef): Promise<{ kind: "route"; ref: string | null } | { kind: "unconfirmed" }> {
    if (endpoint.providerBindingId || endpointCapabilities(this.smsProviders, endpoint).inboundRouting === "provider_binding") {
      if (endpoint.inboundRouteStatus !== "confirmed" || !endpoint.providerBindingId) return { kind: "unconfirmed" };
      const [binding] = await this.database.db.select({ remoteId: messagingProviderBindings.remoteId }).from(messagingProviderBindings)
        .where(and(eq(messagingProviderBindings.orgId, endpoint.orgId), eq(messagingProviderBindings.id, endpoint.providerBindingId))).limit(1);
      return binding?.remoteId ? { kind: "route", ref: bindingRouteRef(binding.remoteId) } : { kind: "unconfirmed" };
    }
    if (!endpoint.phoneNumberId) return { kind: "route", ref: null };
    const [number] = await this.database.db.select({ ownedSmsUrl: phoneNumbers.carrierOwnedSmsUrl }).from(phoneNumbers)
      .where(and(eq(phoneNumbers.orgId, endpoint.orgId), eq(phoneNumbers.id, endpoint.phoneNumberId))).limit(1);
    return { kind: "route", ref: number?.ownedSmsUrl ?? null };
  }

  /**
   * Read back where the sender is: assigned to the campaign (in its service, or directly), and still
   * answering inbound texts at Acalys' route. Only then confirmed; accepted but not yet in place
   * stays pending; refused by the provider, or on another campaign, fails.
   */
  async verifyAssignment(
    orgId: string, context: AccountContext, endpoint: MessagingEndpointRef, registrationId: string, ref: CampaignRef, sender: ProviderSender,
  ): Promise<SenderAssignmentState["state"] | null> {
    let state: SenderAssignmentState;
    let current: ProviderSender | null;
    let service: ProviderMessagingService | null = null;
    try {
      state = await context.provider.senderAssignment(context.credentials, ref, sender);
      current = await context.provider.findSender(context.credentials, endpoint.address);
      if (ref.messagingServiceSid) service = await this.containers(context.provider).getMessagingService!(context.credentials, ref.messagingServiceSid);
    } catch {
      return null; // Left pending; reconciliation confirms it.
    }
    const expected = await this.expectedInboundRoute(endpoint);
    const inboundIntact = expected.kind === "route"
      && (expected.ref === null || (current !== null && current.inboundRouteRef === expected.ref && (ref.messagingServiceSid === null || service?.useInboundWebhookOnNumber === true)));
    const [status, failure] = assignmentOutcome(state, inboundIntact);
    await this.database.db.transaction((tx) => this.setAssignmentTx(tx, endpoint.id, registrationId, status, failure));
    return state.state;
  }

  async setAssignmentTx(tx: Transaction, endpointId: string, registrationId: string, status: "pending" | "confirmed" | "failed" | "removed", failureCode: string | null) {
    await tx.update(messagingEndpointRegistrations).set({ assignmentStatus: status, assignmentFailureCode: failureCode, assignmentCheckedAt: new Date() })
      .where(and(eq(messagingEndpointRegistrations.endpointId, endpointId), eq(messagingEndpointRegistrations.registrationId, registrationId)));
  }

  /** Take a sender off its campaign (out of its service, or unassigned), then unlink it. */
  async detachSender(orgId: string, campaignId: string, input: { endpointId: string; idempotencyKey: string }, actor: UsActor) {
    const campaign = await this.campaignOrThrow(this.database.db, orgId, campaignId);
    const [link] = await this.database.db.select().from(messagingEndpointRegistrations).where(and(
      eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, input.endpointId),
      eq(messagingEndpointRegistrations.registrationId, campaign.registrationId),
    )).limit(1);
    if (!link) throw new ApiError(404, "US_A2P_SENDER_NOT_ATTACHED", "This sender is not linked to the campaign.");
    const ref = campaignRefOfRow(campaign);
    const endpoint = await endpointById(this.database.db, orgId, input.endpointId);
    if (link.assignmentResourceId && ref && endpoint) {
      const context = await this.accountContext(orgId, campaign.telephonyProviderAccountId);
      const sender: ProviderSender = { resourceId: link.assignmentResourceId, address: endpoint.address, inboundRouteRef: null };
      const outcome = await runRegistrationOperation(this.database.db, {
        orgId, registrationId: campaign.registrationId, endpointId: input.endpointId, provider: context.providerKey,
        providerAccountId: context.accountId, operation: "detach_sender", actorId: actor.actorId, idempotencyKey: input.idempotencyKey,
        request: { endpointId: input.endpointId },
      }, () => context.provider.unassignSender(context.credentials, ref, sender), async () => {}, () => null);
      // Not assigned already is the outcome asked for.
      if (outcome.kind === "performed" && outcome.result.type === "refused" && outcome.result.code !== "provider_resource_not_found") {
        throw this.operationFailure(outcome.operation, "detaching the sender");
      }
      // Unknown: the link stays until reconciliation sees whether the sender left the campaign.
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
    const integration = this.providers.get(endpoint.provider);
    if (integration.capabilities.tollFreeBusinessIdentity !== "business_profile" && input.businessProfileId) {
      throw new ApiError(422, "US_BUSINESS_PROFILE_NOT_APPLICABLE", "This provider takes the business's contact and address on the verification, not a business profile.");
    }
    if (integration.capabilities.tollFreeBusinessIdentity === "business_profile" && input.contact) {
      throw new ApiError(422, "US_TFV_CONTACT_NOT_APPLICABLE", "This provider takes the business's details from its business profile.");
    }
    this.assertOffered(integration, { ...this.tollFreeFields(input), businessRegistrationNumber: null, notificationEmail: null, customerProfileSid: null });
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
        ...this.sealSensitive(orgId, id, {
          businessRegistrationNumber: input.businessRegistrationNumber ?? null, notificationEmail: input.notificationEmail ?? null, contact: input.contact ?? null,
        }),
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
        throw new ApiError(409, "US_REGISTRATION_NOT_EDITABLE", "Only a draft, or a verification the provider sent back and allows to be corrected, can be changed.");
      }
      const sensitive = this.openSensitive(row);
      const integration = this.providers.get(row.provider);
      if (integration.capabilities.tollFreeBusinessIdentity !== "business_profile" && input.businessProfileId) {
        throw new ApiError(422, "US_BUSINESS_PROFILE_NOT_APPLICABLE", "This provider takes the business's contact and address on the verification, not a business profile.");
      }
      if (integration.capabilities.tollFreeBusinessIdentity === "business_profile" && input.contact) {
        throw new ApiError(422, "US_TFV_CONTACT_NOT_APPLICABLE", "This provider takes the business's details from its business profile.");
      }
      const fields = this.tollFreeFields({ ...this.tollFreeDraftOf(row), ...input });
      this.assertOffered(integration, { ...fields, businessRegistrationNumber: null, notificationEmail: null, customerProfileSid: null });
      const profile = input.businessProfileId ? await this.profileOrThrow(tx, orgId, input.businessProfileId) : null;
      if (profile && profile.telephonyProviderAccountId !== row.telephonyProviderAccountId) {
        throw new ApiError(422, "US_REGISTRATION_ACCOUNT_MISMATCH", "That business profile is on another provider account than this number.");
      }
      const [updated] = await tx.update(usTollFreeVerifications).set({
        ...fields,
        ...(profile ? { customerProfileSid: profile.customerProfileSid } : {}),
        ...this.sealSensitive(orgId, row.id, {
          businessRegistrationNumber: input.businessRegistrationNumber !== undefined ? input.businessRegistrationNumber : sensitive.businessRegistrationNumber,
          notificationEmail: input.notificationEmail !== undefined ? input.notificationEmail : sensitive.notificationEmail,
          contact: input.contact !== undefined ? (input.contact ? { ...sensitive.contact, ...input.contact } : null) : sensitive.contact,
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
    const integration = this.providers.get(row.provider);
    const problems = validateTollFree({ ...this.tollFreeDraftOf(row), ...sensitive, customerProfileSid: row.customerProfileSid }, now, integration);
    if (problems.length > 0) throw invalid("US_TFV_INCOMPLETE", "This toll-free verification is not complete enough to submit.", problems);
    if (integration.capabilities.tollFreeBusinessIdentity === "business_profile") {
      const [profile] = await this.database.db.select({ registration: messagingRegistrations }).from(usMessagingBusinessProfiles)
        .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, usMessagingBusinessProfiles.registrationId))
        .where(and(eq(usMessagingBusinessProfiles.orgId, orgId), eq(usMessagingBusinessProfiles.telephonyProviderAccountId, row.telephonyProviderAccountId),
          eq(usMessagingBusinessProfiles.customerProfileSid, row.customerProfileSid!))).limit(1);
      if (!profile || !registrationUsable(snapshotOf(profile.registration), now)) {
        throw new ApiError(409, "US_BUSINESS_PROFILE_APPROVAL_REQUIRED", "The business profile must be approved by the provider before a toll-free verification can be submitted.");
      }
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
    const resubmission = (status === "rejected" || status === "action_required") && row.verificationSid !== null;
    const optIn = integration.requirements.tollFree.optIn.kind;
    const submission: TollFreeVerificationSubmission = {
      senderResourceId, tollfreeNumber: row.tollfreeNumber,
      customerProfileSid: integration.capabilities.tollFreeBusinessIdentity === "business_profile" ? row.customerProfileSid : null,
      businessName: row.businessName!, businessWebsite: row.businessWebsite!,
      notificationEmail: sensitive.notificationEmail, businessType: row.businessType!,
      businessRegistrationNumber: sensitive.businessRegistrationNumber, businessRegistrationAuthority: row.businessRegistrationAuthority,
      businessRegistrationCountry: row.businessRegistrationCountry, doingBusinessAs: row.doingBusinessAs,
      useCaseCategories: row.useCaseCategories, useCaseSummary: row.useCaseSummary!, productionMessageSample: row.productionMessageSample!,
      optInType: optIn === "type" ? row.optInType : null, optInWorkflow: optIn === "workflow" ? row.optInWorkflow : null,
      optInImageUrls: row.optInImageUrls, messageVolume: row.messageVolume!,
      optInConfirmationMessage: row.optInConfirmationMessage, helpMessageSample: row.helpMessageSample, optInKeywords: row.optInKeywords,
      ageGatedContent: row.ageGatedContent, additionalInformation: row.additionalInformation,
      privacyPolicyUrl: row.privacyPolicyUrl, termsAndConditionsUrl: row.termsAndConditionsUrl,
      contact: integration.capabilities.tollFreeBusinessIdentity === "contact_and_address" ? completeContact(sensitive.contact) : null,
      // Echoed back by a provider that takes it: how a submission whose answer was lost is found again.
      externalReferenceId: row.id,
    };
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: row.endpointId, provider: context.providerKey, providerAccountId: context.accountId,
      operation: resubmission ? "update_toll_free_verification" : "create_toll_free_verification", actorId: actor.actorId,
      // The request hash covers what is submitted, never the sensitive values themselves in clear.
      idempotencyKey: input.idempotencyKey, request: { ...submission, notificationEmail: null, businessRegistrationNumber: null, contact: null, version: row.updatedAt.toISOString() },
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
      status: provided.status === "draft" || provided.status === "rejected" || provided.status === "action_required" ? "submitted" : provided.status,
      providerStatus: provided.providerStatus, errorCodes: provided.rejectionCodes, externalId: provided.sid,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Brands drafted here, for a provider that takes brands by API; sole-proprietor PIN verification
  // ---------------------------------------------------------------------------------------------

  /**
   * Draft a brand on one of the organization's provider accounts -- no side effect anywhere. Only for
   * a provider whose brands are registered by API; elsewhere brands are made in the provider's
   * console and discovered. Contact, address and tax identifiers are sealed to the organization and
   * row.
   */
  async createBrandDraft(orgId: string, input: BrandDraftInput, actor: UsActor) {
    const context = await this.accountContext(orgId, input.providerAccountId);
    const requirements = this.brandRequirements(context.provider);
    if (!requirements.entityTypes.includes(input.entityType)) {
      throw invalid("US_A2P_BRAND_VALUE_NOT_OFFERED", "This provider does not offer that entity type.", [{ field: "entityType", code: "not_offered_by_provider" }]);
    }
    return this.database.db.transaction(async (tx) => {
      const [registration] = await tx.insert(messagingRegistrations).values({
        id: newId("messagingRegistration"), orgId, registrationType: "us_a2p_brand", jurisdiction: "US",
        label: `Brand ${input.displayName}`.slice(0, 120), provider: context.providerKey, telephonyProviderAccountId: context.accountId,
        status: "draft", source: "external_portal", createdBy: actor.actorId,
      }).returning();
      const id = newId("usA2pBrand");
      const [row] = await tx.insert(usA2pBrands).values({
        id, orgId, registrationId: registration!.id, provider: context.providerKey, telephonyProviderAccountId: context.accountId,
        providerAccountRef: context.accountRef, origin: "acalys", brandType: input.entityType,
        ...this.brandFields(input), ...this.sealBrand(orgId, id, this.brandSensitiveOf(input)),
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_us.brand_drafted", registration!.id, "messaging_registration", { entityType: input.entityType });
      return this.presentBrandRow(tx, row!);
    });
  }

  async updateBrandDraft(orgId: string, id: string, input: Partial<Omit<BrandDraftInput, "providerAccountId" | "entityType">>, actor: UsActor) {
    return this.database.db.transaction(async (tx) => {
      const brand = await this.brandOrThrow(tx, orgId, id);
      const registration = await this.registrationOf(tx, orgId, brand.registrationId, true);
      if (brand.origin !== "acalys" || registration.status !== "draft") {
        throw new ApiError(409, "US_REGISTRATION_NOT_EDITABLE", "Only a brand drafted here, and not yet submitted, can be changed.");
      }
      const current = { ...this.brandDraftOf(brand), ...this.openBrand(brand) };
      const merged = { ...current, ...input };
      const [updated] = await tx.update(usA2pBrands).set({
        ...this.brandFields(merged), ...this.sealBrand(orgId, brand.id, this.brandSensitiveOf(merged)), updatedAt: new Date(),
      }).where(eq(usA2pBrands.id, brand.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_us.brand_draft_updated", registration.id, "messaging_registration", {});
      return this.presentBrandRow(tx, updated!);
    });
  }

  async getBrand(orgId: string, id: string) {
    return this.presentBrandRow(this.database.db, await this.brandOrThrow(this.database.db, orgId, id));
  }

  /**
   * Register a drafted brand with the provider -- a paid registration (the provider's brand fee), so
   * only on an explicit request that acknowledges the fees, with an Idempotency-Key, journaled before
   * the provider is asked and never repeated on a lost answer. A sole proprietor's brand then waits
   * for its owner's one-time PIN.
   */
  async submitBrand(orgId: string, id: string, input: { idempotencyKey: string; acknowledgeFees: boolean }, actor: UsActor) {
    const brand = await this.brandOrThrow(this.database.db, orgId, id);
    const registration = await this.registrationOf(this.database.db, orgId, brand.registrationId);
    if (brand.origin !== "acalys" || registration.status !== "draft" || brand.brandRegistrationSid) return this.getBrand(orgId, id);
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getBrand(orgId, id);
    await this.assertNothingInFlight(orgId, registration.id, ["create_brand"], [input.idempotencyKey]);
    const context = await this.accountContext(orgId, brand.telephonyProviderAccountId);
    const requirements = this.brandRequirements(context.provider);
    const facts = { ...this.brandDraftOf(brand), ...this.openBrand(brand) };
    const problems = validateBrand(facts, requirements);
    if (problems.length > 0) throw invalid("US_A2P_BRAND_INCOMPLETE", "This brand is not complete enough to submit.", problems);
    if (!input.acknowledgeFees) {
      throw new ApiError(422, "US_REGISTRATION_FEES_NOT_ACKNOWLEDGED", "Registering a brand incurs the provider's brand fee; acknowledge it to submit.");
    }
    const submission: BrandSubmission = {
      entityType: facts.entityType!, displayName: facts.displayName!, companyName: facts.companyName, firstName: facts.firstName,
      lastName: facts.lastName, ein: facts.ein, phone: facts.phone, mobilePhone: facts.mobilePhone, street: facts.street, city: facts.city,
      state: facts.state, postalCode: facts.postalCode, country: facts.country!, email: facts.email!, businessContactEmail: facts.businessContactEmail,
      website: facts.website, vertical: facts.vertical, stockSymbol: facts.stockSymbol, stockExchange: facts.stockExchange,
      altBusinessId: facts.altBusinessId, altBusinessIdType: facts.altBusinessIdType,
    };
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "create_brand", actorId: actor.actorId, idempotencyKey: input.idempotencyKey,
      // The journal's request hash never sees the sensitive values in clear.
      request: { id, entityType: submission.entityType, displayName: submission.displayName, version: brand.updatedAt.toISOString() },
    }, () => context.provider.createBrand!(context.credentials, submission), async (tx, operation, result) => {
      if (result.type === "succeeded") await this.recordSubmittedBrandTx(tx, orgId, brand, result.value, context);
      await this.auditTx(tx, orgId, actor, "messaging_us.brand_submitted", registration.id, "messaging_registration", {
        outcome: operation.state, failureCode: operation.failureCode,
      });
    }, (value) => value.sid);
    if (outcome.kind === "performed" && outcome.result.type === "refused") throw this.operationFailure(outcome.operation, "registering the brand");
    return this.getBrand(orgId, id);
  }

  async recordSubmittedBrandTx(tx: Transaction, orgId: string, brand: BrandRow, provided: ProviderBrand, context: AccountContext) {
    await tx.update(usA2pBrands).set({
      brandRegistrationSid: provided.sid, identityStatus: provided.identityStatus, tcrBrandId: provided.tcrBrandId, brandScore: provided.brandScore,
      providerAccountRef: context.accountRef, submittedAt: new Date(), updatedAt: new Date(),
    }).where(eq(usA2pBrands.id, brand.id));
    await this.registrations.applyProviderStatusTx(tx, brand.registrationId, orgId, {
      status: provided.status === "draft" ? "submitted" : provided.status, providerStatus: provided.providerStatus,
      errorCodes: provided.errorCodes, externalId: provided.sid,
    });
  }

  /**
   * Ask the provider to text the sole proprietor's one-time PIN to the owner's mobile. Each request
   * sends a text, so it is explicit and idempotent like any other provider action.
   */
  async requestBrandOtp(orgId: string, id: string, input: { idempotencyKey: string }, actor: UsActor) {
    const brand = await this.soleProprietorBrand(orgId, id);
    const registration = await this.registrationOf(this.database.db, orgId, brand.registrationId);
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getBrand(orgId, id);
    await this.assertNothingInFlight(orgId, registration.id, ["request_brand_otp", "verify_brand_otp"], [input.idempotencyKey]);
    const context = await this.accountContext(orgId, brand.telephonyProviderAccountId);
    if (context.provider.capabilities.soleProprietorVerification !== "otp" || !context.provider.requestBrandOtp) {
      throw new ApiError(409, "US_BRAND_OTP_NOT_SUPPORTED", "This provider does not verify sole proprietors by a texted PIN.");
    }
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "request_brand_otp", actorId: actor.actorId, idempotencyKey: input.idempotencyKey, request: { id },
    }, () => context.provider.requestBrandOtp!(context.credentials, brand.brandRegistrationSid!), async (tx, operation, result) => {
      if (result.type === "succeeded") {
        await tx.update(usA2pBrands).set({ otpReferenceId: result.value.referenceId.slice(0, 64), otpRequestedAt: new Date(), otpStatus: "PENDING", updatedAt: new Date() })
          .where(eq(usA2pBrands.id, brand.id));
      }
      await this.auditTx(tx, orgId, actor, "messaging_us.brand_otp_requested", registration.id, "messaging_registration", {
        outcome: operation.state, failureCode: operation.failureCode,
      });
    }, (value) => value.referenceId);
    if (outcome.kind === "performed" && outcome.result.type === "refused") throw this.operationFailure(outcome.operation, "sending the verification PIN");
    return this.getBrand(orgId, id);
  }

  /**
   * Hand the PIN the owner received to the provider. The PIN is never stored, logged, audited or
   * echoed -- not even hashed (a few digits are trivially reversed). The brand's own status is read
   * back afterwards: verification is the provider's word, never this call's answer.
   */
  async verifyBrandOtp(orgId: string, id: string, input: { pin: string; idempotencyKey: string }, actor: UsActor) {
    const brand = await this.soleProprietorBrand(orgId, id);
    const registration = await this.registrationOf(this.database.db, orgId, brand.registrationId);
    if (await this.isReplay(orgId, registration.id, input.idempotencyKey)) return this.getBrand(orgId, id);
    await this.assertNothingInFlight(orgId, registration.id, ["request_brand_otp", "verify_brand_otp"], [input.idempotencyKey]);
    if (!brand.otpRequestedAt) throw new ApiError(409, "US_BRAND_OTP_NOT_REQUESTED", "Send the PIN to the owner's mobile first.");
    const context = await this.accountContext(orgId, brand.telephonyProviderAccountId);
    if (context.provider.capabilities.soleProprietorVerification !== "otp" || !context.provider.verifyBrandOtp) {
      throw new ApiError(409, "US_BRAND_OTP_NOT_SUPPORTED", "This provider does not verify sole proprietors by a texted PIN.");
    }
    const outcome = await runRegistrationOperation(this.database.db, {
      orgId, registrationId: registration.id, endpointId: null, provider: context.providerKey, providerAccountId: context.accountId,
      operation: "verify_brand_otp", actorId: actor.actorId, idempotencyKey: input.idempotencyKey,
      request: { id, requestedAt: brand.otpRequestedAt.toISOString() },
    }, () => context.provider.verifyBrandOtp!(context.credentials, brand.brandRegistrationSid!, input.pin), async (tx, operation, result) => {
      if (result.type === "succeeded") await tx.update(usA2pBrands).set({ otpStatus: "VERIFIED", updatedAt: new Date() }).where(eq(usA2pBrands.id, brand.id));
      await this.auditTx(tx, orgId, actor, "messaging_us.brand_otp_submitted", registration.id, "messaging_registration", {
        outcome: operation.state, failureCode: operation.failureCode,
      });
    }, () => null);
    if (outcome.kind === "performed" && outcome.result.type === "refused") {
      throw new ApiError(422, "US_BRAND_OTP_REJECTED", "The provider did not accept that PIN. Check it, or send a new one.", { operationId: outcome.operation.id });
    }
    return this.getBrand(orgId, id);
  }

  private async soleProprietorBrand(orgId: string, id: string): Promise<BrandRow> {
    const brand = await this.brandOrThrow(this.database.db, orgId, id);
    if (brand.brandType !== "SOLE_PROPRIETOR") {
      throw new ApiError(409, "US_BRAND_OTP_NOT_APPLICABLE", "Only a sole proprietor's brand is verified by a texted PIN.");
    }
    if (!brand.brandRegistrationSid) throw new ApiError(409, "US_A2P_BRAND_NOT_SUBMITTED", "Submit the brand first.");
    const registration = await this.registrationOf(this.database.db, orgId, brand.registrationId);
    if (registration.status === "approved") throw new ApiError(409, "US_BRAND_ALREADY_VERIFIED", "This brand is already verified.");
    return brand;
  }

  private brandRequirements(provider: MessagingComplianceProvider) {
    if (provider.capabilities.brandRegistration !== "api" || !provider.requirements.brand || !provider.createBrand) {
      throw new ApiError(409, "US_BRAND_REGISTRATION_NOT_SUPPORTED",
        "This provider registers brands in its own console; Acalys discovers them when you sync the account.");
    }
    return provider.requirements.brand;
  }

  private brandFields(input: Partial<BrandDraftFacts>) {
    return {
      entityType: input.entityType ?? null,
      displayName: input.displayName ?? null,
      companyName: input.companyName ?? null,
      vertical: input.vertical ?? null,
      website: input.website ?? null,
      country: input.country ?? null,
      stockSymbol: input.stockSymbol ?? null,
      stockExchange: input.stockExchange ?? null,
      altBusinessIdType: input.altBusinessIdType ?? null,
    };
  }

  private brandDraftOf(brand: BrandRow) {
    return {
      entityType: brand.entityType, displayName: brand.displayName, companyName: brand.companyName, vertical: brand.vertical,
      website: brand.website, country: brand.country, stockSymbol: brand.stockSymbol, stockExchange: brand.stockExchange,
      altBusinessIdType: brand.altBusinessIdType,
    };
  }

  private brandSensitiveOf(input: Partial<BrandDraftFacts>): BrandSensitive {
    return Object.fromEntries(BRAND_SENSITIVE_KEYS.map((key) => [key, input[key] ?? null])) as BrandSensitive;
  }

  private sealBrand(orgId: string, id: string, values: BrandSensitive) {
    if (Object.values(values).every((value) => value === null || value === "")) {
      return { sensitiveCiphertext: null, sensitiveIv: null, sensitiveTag: null, sensitiveKeyVersion: null };
    }
    const sealed = this.encryption.encrypt(JSON.stringify(values), usBrandSensitiveAad(orgId, id));
    return { sensitiveCiphertext: sealed.ciphertext, sensitiveIv: sealed.iv, sensitiveTag: sealed.tag, sensitiveKeyVersion: sealed.keyVersion };
  }

  private openBrand(brand: BrandRow): BrandSensitive {
    if (!brand.sensitiveCiphertext || !brand.sensitiveIv || !brand.sensitiveTag || brand.sensitiveKeyVersion === null) {
      return this.brandSensitiveOf({});
    }
    const parsed = JSON.parse(this.encryption.decrypt({
      ciphertext: brand.sensitiveCiphertext, iv: brand.sensitiveIv, tag: brand.sensitiveTag, keyVersion: brand.sensitiveKeyVersion,
    }, usBrandSensitiveAad(brand.orgId, brand.id))) as Record<string, unknown>;
    return Object.fromEntries(BRAND_SENSITIVE_KEYS.map((key) => [key, typeof parsed[key] === "string" ? parsed[key] : null])) as BrandSensitive;
  }

  private async presentBrandRow(db: Reader, brand: BrandRow) {
    const registration = await this.registrationOf(db, brand.orgId, brand.registrationId);
    const [operation] = await db.select().from(messagingRegistrationOperations).where(and(
      eq(messagingRegistrationOperations.orgId, brand.orgId), eq(messagingRegistrationOperations.registrationId, brand.registrationId),
    )).orderBy(desc(messagingRegistrationOperations.startedAt)).limit(1);
    return presentBrand(brand, registration, brand.origin === "acalys" ? this.openBrand(brand) : null, operation ?? null);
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

  /** A provider that keeps campaigns in a messaging service, and the operations on it -- or a programming error. */
  private containers(provider: MessagingComplianceProvider): Required<Pick<MessagingComplianceProvider, "listMessagingServices" | "getMessagingService" | "createMessagingService">> {
    if (provider.capabilities.campaignContainer !== "messaging_service" || !provider.listMessagingServices || !provider.getMessagingService || !provider.createMessagingService) {
      throw new Error(`Compliance provider "${provider.provider}" declares no messaging-service container.`);
    }
    return provider as Required<MessagingComplianceProvider>;
  }

  /**
   * A draft, or one the provider sent back for correction -- rejected, or waiting on the business --
   * that it allows to be corrected (and before the provider's deadline, where it sets one).
   */
  private tollFreeEditable(status: RegistrationStatus, row: TollFreeRow): boolean {
    if (status === "draft") return true;
    return (status === "rejected" || status === "action_required") && row.editAllowed === true
      && (row.editExpiration === null || row.editExpiration.getTime() > Date.now());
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
      optInWorkflow: input.optInWorkflow ?? null,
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
      productionMessageSample: row.productionMessageSample, optInType: row.optInType, optInWorkflow: row.optInWorkflow, optInImageUrls: row.optInImageUrls,
      messageVolume: row.messageVolume, optInConfirmationMessage: row.optInConfirmationMessage, helpMessageSample: row.helpMessageSample,
      optInKeywords: row.optInKeywords, ageGatedContent: row.ageGatedContent, additionalInformation: row.additionalInformation,
      privacyPolicyUrl: row.privacyPolicyUrl, termsAndConditionsUrl: row.termsAndConditionsUrl,
    };
  }

  /**
   * The registration number, notification e-mail and (for a provider that takes them) the business's
   * contact and address, sealed to this organization and row. Nothing when all are empty.
   */
  private sealSensitive(orgId: string, id: string, values: TollFreeSensitive) {
    const contact = values.contact && Object.values(values.contact).some((value) => typeof value === "string" && value !== "") ? values.contact : null;
    if (!values.businessRegistrationNumber && !values.notificationEmail && !contact) {
      return { sensitiveCiphertext: null, sensitiveIv: null, sensitiveTag: null, sensitiveKeyVersion: null };
    }
    const sealed = this.encryption.encrypt(JSON.stringify({ ...values, contact }), usTollFreeSensitiveAad(orgId, id));
    return { sensitiveCiphertext: sealed.ciphertext, sensitiveIv: sealed.iv, sensitiveTag: sealed.tag, sensitiveKeyVersion: sealed.keyVersion };
  }

  private openSensitive(row: TollFreeRow): TollFreeSensitive {
    if (!row.sensitiveCiphertext || !row.sensitiveIv || !row.sensitiveTag || row.sensitiveKeyVersion === null) {
      return { businessRegistrationNumber: null, notificationEmail: null, contact: null };
    }
    const plain = this.encryption.decrypt({
      ciphertext: row.sensitiveCiphertext, iv: row.sensitiveIv, tag: row.sensitiveTag, keyVersion: row.sensitiveKeyVersion,
    }, usTollFreeSensitiveAad(row.orgId, row.id));
    const parsed = JSON.parse(plain) as { businessRegistrationNumber?: unknown; notificationEmail?: unknown; contact?: unknown };
    return {
      businessRegistrationNumber: typeof parsed.businessRegistrationNumber === "string" ? parsed.businessRegistrationNumber : null,
      notificationEmail: typeof parsed.notificationEmail === "string" ? parsed.notificationEmail : null,
      contact: contactOf(parsed.contact),
    };
  }

  /** A value a provider does not offer is refused when saved, not only when submitted. */
  private assertOffered(integration: MessagingComplianceProvider, facts: Parameters<typeof validateTollFree>[0]) {
    const problems = validateTollFree(facts, new Date(0), integration).filter((problem) => problem.code === "not_offered_by_provider");
    if (problems.length > 0) throw invalid("US_TFV_VALUE_NOT_OFFERED", "This provider does not offer one of these values; see its requirements.", problems);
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

/** Where a campaign the provider showed is. */
export function campaignRefOf(campaign: Pick<ProviderCampaign, "sid" | "messagingServiceSid">): CampaignRef {
  return { sid: campaign.sid, messagingServiceSid: campaign.messagingServiceSid };
}

/** Where a recorded campaign is on the provider, or null when it is not submitted yet. */
export function campaignRefOfRow(campaign: CampaignRow): CampaignRef | null {
  if (!campaign.campaignSid) return null;
  if (campaign.campaignContainer === "messaging_service") {
    return campaign.messagingServiceSid ? { sid: campaign.campaignSid, messagingServiceSid: campaign.messagingServiceSid } : null;
  }
  return { sid: campaign.campaignSid, messagingServiceSid: null };
}

/**
 * A read-back as the link's assignment state: assigned and still receiving at Acalys' route is
 * confirmed; assigned but receiving elsewhere fails (its STOPs would not reach Acalys); accepted and
 * not in place yet is pending; on another campaign, or refused, fails; not there is pending until
 * reconciliation says otherwise.
 */
export function assignmentOutcome(state: SenderAssignmentState, inboundIntact: boolean): ["pending" | "confirmed" | "failed", string | null] {
  switch (state.state) {
    case "assigned": return inboundIntact ? ["confirmed", null] : ["failed", "inbound_route_changed"];
    case "pending": return ["pending", null];
    case "failed": return ["failed", state.code];
    case "elsewhere": return ["failed", "sender_in_other_campaign"];
    case "absent": return ["pending", null];
  }
}

const CONTACT_KEYS = ["contactFirstName", "contactLastName", "contactEmail", "contactPhone", "addressLine1", "addressLine2", "city", "state", "postalCode"] as const;

function contactOf(value: unknown): TollFreeContactDraft | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const contact = Object.fromEntries(CONTACT_KEYS.map((key) => [key, typeof record[key] === "string" ? record[key] : null])) as TollFreeContactDraft;
  return Object.values(contact).some((field) => field !== null) ? contact : null;
}

/** A contact validation has passed, as the provider needs it. */
function completeContact(contact: TollFreeContactDraft | null): TollFreeBusinessContact | null {
  if (!contact) return null;
  return {
    contactFirstName: contact.contactFirstName!, contactLastName: contact.contactLastName!, contactEmail: contact.contactEmail!,
    contactPhone: contact.contactPhone!, addressLine1: contact.addressLine1!, addressLine2: contact.addressLine2 ?? null,
    city: contact.city!, state: contact.state!, postalCode: contact.postalCode!,
  };
}
