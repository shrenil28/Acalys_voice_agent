import { Injectable } from "@nestjs/common";
import { ProviderApi, ProviderApiError, type ProviderApiOptions } from "../../../telephony/providers/http/provider-api.js";
import { twilioCredentials } from "../../../telephony/providers/telephony-provider-specs.js";
import type {
  CampaignRef, CampaignScope, CampaignSubmission, ComplianceCredentials, ComplianceMutationResult, ComplianceProviderCapabilities,
  ComplianceProviderRequirements, MessagingComplianceProvider, ProviderAccountIdentity, ProviderBrand, ProviderBusinessProfile,
  ProviderCampaign, ProviderMessagingService, ProviderSender, ProviderTollFreeVerification, SenderAssignmentState,
  TollFreeVerificationSubmission,
} from "../../compliance/compliance-provider.js";
import type { RegistrationStatus, RegistrationType } from "../../compliance/registration-domain.js";
import {
  TWILIO_TOLL_FREE_ENUMS, twilioBrandStatus, twilioCampaignStatus, twilioComplianceRefusal, twilioProfileStatus, twilioTollFreeStatus,
} from "./twilio-compliance-vocabulary.js";

/**
 * Twilio's US messaging compliance APIs, behind the provider-neutral compliance contract (SMS
 * phase 3A). Separate from `TwilioSmsProviderAdapter` on purpose: that one carries texts; this one
 * reads and writes registrations.
 *
 * Account model. Acalys organizations bring their own, independent Twilio accounts. Twilio's ISV
 * API (Secondary Customer Profile, TrustProduct, BrandRegistration created by the ISV) needs the
 * ISV's Primary Business Profile to be assignable from the customer's account -- "from the same
 * account or the parent account" -- which an independent account cannot satisfy, and Twilio
 * documents Brand registration for a business's own account through its Console. So: business
 * profiles and brands are DISCOVERED here (read-only); campaigns, sender assignment and toll-free
 * verification are written through Twilio's generic APIs.
 *
 * Every request uses the credentials of the account the resource lives in, handed in per call.
 * No response body, header or credential is ever logged or kept beyond the normalized result.
 * Twilio asks that Brand and Campaign requests be rate limited to one per second; this provider is
 * only ever driven by explicit customer actions and a slow reconciliation sweep.
 */

type Json = Record<string, unknown>;

const SID = {
  account: /^AC[0-9a-fA-F]{32}$/,
  bundle: /^BU[0-9a-fA-F]{32}$/,
  brand: /^BN[0-9a-fA-F]{32}$/,
  service: /^MG[0-9a-fA-F]{32}$/,
  campaign: /^QE[0-9a-fA-F]{32}$/,
  phoneNumber: /^PN[0-9a-fA-F]{32}$/,
  tollFree: /^HH[0-9a-fA-F]{32}$/,
} as const;

/** Bounded list reads: far above what one business holds, and never an unbounded walk. */
const PAGE_SIZE = "200";

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const sid = (value: unknown, pattern: RegExp): string | null => (typeof value === "string" && pattern.test(value) ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The items of a Twilio list answer, by its documented key. */
function items(answer: unknown, key: string): Json[] {
  const list = (answer as Json | null)?.[key];
  return Array.isArray(list) ? list.filter((item): item is Json => typeof item === "object" && item !== null) : [];
}

/**
 * A list whose key Twilio's reference does not state (Tollfree Verifications): the documented-style
 * key when present, else the answer's only array property -- never a guess between two.
 */
function itemsOf(answer: unknown, likelyKey: string): Json[] {
  const known = items(answer, likelyKey);
  if (known.length > 0 || !answer || typeof answer !== "object") return known;
  const arrays = Object.entries(answer as Json).filter(([key, value]) => key !== "meta" && Array.isArray(value));
  return arrays.length === 1 ? items(answer, arrays[0]![0]) : [];
}

/** Codes only, from an `errors` / `rejection_reasons` array; never the provider's text, which can quote the request. */
function codes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const code = typeof item === "object" && item !== null ? ((item as Json).code ?? (item as Json).error_code) : item;
    return (typeof code === "number" && Number.isInteger(code)) || (typeof code === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(code))
      ? [String(code)] : [];
  }).slice(0, 16);
}

function normalized(map: (word: string) => RegistrationStatus | null, word: unknown, fallback: RegistrationStatus): { status: RegistrationStatus; providerStatus: string } {
  const raw = typeof word === "string" ? word.slice(0, 64) : "";
  return { status: map(raw) ?? fallback, providerStatus: raw === "" ? "unknown" : raw };
}

export const TWILIO_COMPLIANCE_CAPABILITIES: ComplianceProviderCapabilities = {
  businessProfile: "discover",
  brandRegistration: "console_only",
  soleProprietorVerification: "not_supported",
  campaignRegistration: "api",
  // A campaign is registered on a Messaging Service, and a sender is registered by joining it.
  campaignContainer: "messaging_service",
  // One campaign per service: the service is how a lost campaign answer is found again.
  campaignReference: "none",
  campaignTermsAcknowledgement: false,
  senderAssignment: "api",
  tollFreeVerification: "api",
  // A verification names the business's approved Primary Customer Profile.
  tollFreeBusinessIdentity: "business_profile",
  // ExternalReferenceId is echoed back on the verification.
  tollFreeReference: "external_reference_id",
  shortCode: "not_supported",
};

export const TWILIO_COMPLIANCE_REQUIREMENTS: ComplianceProviderRequirements = {
  tollFree: {
    useCaseCategories: { values: TWILIO_TOLL_FREE_ENUMS.useCaseCategories, min: 1, max: 14 },
    optIn: { kind: "type", values: TWILIO_TOLL_FREE_ENUMS.optInType },
    messageVolume: null,
    businessRegistrationAuthority: TWILIO_TOLL_FREE_ENUMS.businessRegistrationAuthority,
    businessRegistrationRequired: "except_sole_proprietor",
    notificationEmailRequired: true,
    additionalInformationRequired: false,
    fieldMaxLength: { useCaseSummary: 2048, productionMessageSample: 1024, additionalInformation: 2048 },
  },
  // Brands are registered in Twilio's Console and discovered.
  brand: null,
  campaign: { sampleCount: { min: 2, max: 5 } },
};

@Injectable()
export class TwilioMessagingComplianceProvider implements MessagingComplianceProvider {
  readonly provider = "twilio";
  readonly capabilities = TWILIO_COMPLIANCE_CAPABILITIES;
  readonly requirements = TWILIO_COMPLIANCE_REQUIREMENTS;

  /** Replaceable in tests with a fake of Twilio's APIs; production calls Twilio over HTTPS. */
  apiOptions: ProviderApiOptions = {};

  supportedRegistrationTypes(): readonly RegistrationType[] {
    return ["us_business_profile", "us_a2p_brand", "us_a2p_campaign", "us_toll_free"];
  }

  private clients(credentials: ComplianceCredentials) {
    const { accountSid, authToken } = twilioCredentials(credentials);
    const auth = { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`, "utf8").toString("base64")}` };
    const options = { timeoutMs: 15_000, ...this.apiOptions };
    return {
      accountSid,
      core: new ProviderApi(auth, "https://api.twilio.com", options),
      trustHub: new ProviderApi(auth, "https://trusthub.twilio.com", options),
      // Version 1.2 returns the privacy policy and terms URLs on campaigns.
      messaging: new ProviderApi({ ...auth, "x-twilio-api-version": "v1.2" }, "https://messaging.twilio.com", options),
    };
  }

  async accountIdentity(credentials: ComplianceCredentials): Promise<ProviderAccountIdentity> {
    const { core, accountSid } = this.clients(credentials);
    const answer = await core.request("GET", `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}.json`) as Json | null;
    const owner = sid(answer?.owner_account_sid, SID.account);
    return { accountId: accountSid, parentAccountId: owner !== null && owner !== accountSid ? owner : null };
  }

  async listBusinessProfiles(credentials: ComplianceCredentials): Promise<ProviderBusinessProfile[]> {
    const answer = await this.clients(credentials).trustHub.request("GET", "/v1/CustomerProfiles", { query: { PageSize: PAGE_SIZE } });
    return items(answer, "results").flatMap((item) => this.profile(item) ?? []);
  }

  async getBusinessProfile(credentials: ComplianceCredentials, profileSid: string): Promise<ProviderBusinessProfile | null> {
    if (!SID.bundle.test(profileSid)) return null;
    return this.fetchOrNull(() => this.clients(credentials).trustHub.request("GET", `/v1/CustomerProfiles/${profileSid}`), (item) => this.profile(item));
  }

  async listBrands(credentials: ComplianceCredentials): Promise<ProviderBrand[]> {
    const answer = await this.clients(credentials).messaging.request("GET", "/v1/a2p/BrandRegistrations", { query: { PageSize: PAGE_SIZE } });
    return items(answer, "data").flatMap((item) => this.brand(item) ?? []);
  }

  async getBrand(credentials: ComplianceCredentials, brandSid: string): Promise<ProviderBrand | null> {
    if (!SID.brand.test(brandSid)) return null;
    return this.fetchOrNull(() => this.clients(credentials).messaging.request("GET", `/v1/a2p/BrandRegistrations/${brandSid}`), (item) => this.brand(item));
  }

  async listMessagingServices(credentials: ComplianceCredentials): Promise<ProviderMessagingService[]> {
    const answer = await this.clients(credentials).messaging.request("GET", "/v1/Services", { query: { PageSize: PAGE_SIZE } });
    return items(answer, "services").flatMap((item) => this.service(item) ?? []);
  }

  async getMessagingService(credentials: ComplianceCredentials, serviceSid: string): Promise<ProviderMessagingService | null> {
    if (!SID.service.test(serviceSid)) return null;
    return this.fetchOrNull(() => this.clients(credentials).messaging.request("GET", `/v1/Services/${serviceSid}`), (item) => this.service(item));
  }

  async listCampaigns(credentials: ComplianceCredentials, scope: CampaignScope): Promise<ProviderCampaign[]> {
    // Twilio lists campaigns by the service they are registered on.
    const serviceSid = "messagingServiceSid" in scope ? scope.messagingServiceSid : "";
    if (!SID.service.test(serviceSid)) return [];
    const answer = await this.clients(credentials).messaging.request("GET", `/v1/Services/${serviceSid}/Compliance/Usa2p`, { query: { PageSize: PAGE_SIZE } });
    return items(answer, "compliance").flatMap((item) => this.campaign(item, serviceSid) ?? []);
  }

  async getCampaign(credentials: ComplianceCredentials, ref: CampaignRef): Promise<ProviderCampaign | null> {
    const serviceSid = ref.messagingServiceSid ?? "";
    const campaignSid = ref.sid;
    if (!SID.service.test(serviceSid) || !SID.campaign.test(campaignSid)) return null;
    return this.fetchOrNull(
      () => this.clients(credentials).messaging.request("GET", `/v1/Services/${serviceSid}/Compliance/Usa2p/${campaignSid}`),
      (item) => this.campaign(item, serviceSid),
    );
  }

  async listCampaignUseCases(credentials: ComplianceCredentials, input: { brandSid: string; messagingServiceSid: string | null }): Promise<string[]> {
    const serviceSid = input.messagingServiceSid ?? "";
    const brandSid = input.brandSid;
    if (!SID.service.test(serviceSid) || !SID.brand.test(brandSid)) return [];
    const answer = await this.clients(credentials).messaging.request(
      "GET", `/v1/Services/${serviceSid}/Compliance/Usa2p/Usecases`, { query: { BrandRegistrationSid: brandSid } },
    );
    return items(answer, "us_app_to_person_usecases")
      .flatMap((item) => (typeof item.code === "string" && /^[A-Z0-9_]{2,64}$/.test(item.code) ? [item.code] : []));
  }

  async findSender(credentials: ComplianceCredentials, address: string): Promise<ProviderSender | null> {
    if (!/^\+[1-9][0-9]{6,14}$/.test(address)) return null;
    const { core, accountSid } = this.clients(credentials);
    const answer = await core.request("GET", `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/IncomingPhoneNumbers.json`, {
      query: { PhoneNumber: address, PageSize: "2" },
    });
    const matches = items(answer, "incoming_phone_numbers");
    // A number held twice on one account (in two subaccounts) is a decision for a person.
    if (matches.length !== 1) return null;
    const resourceId = sid(matches[0]!.sid, SID.phoneNumber);
    if (!resourceId || matches[0]!.phone_number !== address) return null;
    // A messaging application in front of the number takes its texts whatever its SmsUrl says.
    const application = str(matches[0]!.sms_application_sid);
    return { resourceId, address, inboundRouteRef: application ? `application:${application}` : str(matches[0]!.sms_url) };
  }

  /** The senders in the campaign's messaging service. */
  async listCampaignSenders(credentials: ComplianceCredentials, ref: CampaignRef): Promise<string[]> {
    const serviceSid = ref.messagingServiceSid ?? "";
    if (!SID.service.test(serviceSid)) return [];
    const answer = await this.clients(credentials).messaging.request("GET", `/v1/Services/${serviceSid}/PhoneNumbers`, { query: { PageSize: PAGE_SIZE } });
    return items(answer, "phone_numbers").flatMap((item) => sid(item.sid, SID.phoneNumber) ?? []);
  }

  /** In the campaign's service, or not: Twilio has no assignment in between. */
  async senderAssignment(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<SenderAssignmentState> {
    const pooled = await this.listCampaignSenders(credentials, ref);
    return pooled.includes(sender.resourceId) ? { state: "assigned" } : { state: "absent" };
  }

  async listTollFreeVerifications(
    credentials: ComplianceCredentials, filter: { senderResourceId?: string; tollfreeNumber?: string },
  ): Promise<ProviderTollFreeVerification[]> {
    const query: Record<string, string> = { PageSize: PAGE_SIZE };
    if (filter.senderResourceId) {
      if (!SID.phoneNumber.test(filter.senderResourceId)) return [];
      query.TollfreePhoneNumberSid = filter.senderResourceId;
    }
    const answer = await this.clients(credentials).messaging.request("GET", "/v1/Tollfree/Verifications", { query });
    const found = itemsOf(answer, "verifications").flatMap((item) => this.tollFree(item) ?? []);
    // Twilio filters by the number's sid itself; only without one is the number matched here.
    return filter.tollfreeNumber && !filter.senderResourceId
      ? found.filter((verification) => verification.tollfreeNumber === filter.tollfreeNumber)
      : found;
  }

  async getTollFreeVerification(credentials: ComplianceCredentials, verificationSid: string): Promise<ProviderTollFreeVerification | null> {
    if (!SID.tollFree.test(verificationSid)) return null;
    return this.fetchOrNull(() => this.clients(credentials).messaging.request("GET", `/v1/Tollfree/Verifications/${verificationSid}`), (item) => this.tollFree(item));
  }

  async createMessagingService(credentials: ComplianceCredentials, input: { friendlyName: string }): Promise<ComplianceMutationResult<ProviderMessagingService>> {
    // Each sender's own webhook keeps receiving its texts: Acalys' inbound route is per number.
    return this.mutate(async () => this.service(await this.clients(credentials).messaging.request("POST", "/v1/Services", {
      form: { FriendlyName: input.friendlyName.slice(0, 64), UseInboundWebhookOnNumber: "true" },
    }) as Json));
  }

  async createCampaign(credentials: ComplianceCredentials, input: CampaignSubmission): Promise<ComplianceMutationResult<ProviderCampaign>> {
    const serviceSid = input.messagingServiceSid ?? "";
    if (!SID.service.test(serviceSid) || !SID.brand.test(input.brandSid)) {
      return { type: "refused", code: "invalid_reference", retryable: false };
    }
    const form: Array<[string, string]> = [
      ["BrandRegistrationSid", input.brandSid],
      ["UsAppToPersonUsecase", input.useCase],
      ["Description", input.description],
      ["MessageFlow", input.messageFlow],
      ["HasEmbeddedLinks", String(input.hasEmbeddedLinks)],
      ["HasEmbeddedPhone", String(input.hasEmbeddedPhone)],
      ["AgeGated", String(input.ageGated)],
      ["DirectLending", String(input.directLending)],
      ...input.messageSamples.map((sample): [string, string] => ["MessageSamples", sample]),
      ...input.optInKeywords.map((keyword): [string, string] => ["OptInKeywords", keyword]),
      ...input.optOutKeywords.map((keyword): [string, string] => ["OptOutKeywords", keyword]),
      ...input.helpKeywords.map((keyword): [string, string] => ["HelpKeywords", keyword]),
    ];
    if (input.optInMessage) form.push(["OptInMessage", input.optInMessage]);
    if (input.optOutMessage) form.push(["OptOutMessage", input.optOutMessage]);
    if (input.helpMessage) form.push(["HelpMessage", input.helpMessage]);
    if (input.subscriberOptIn !== null) form.push(["SubscriberOptIn", String(input.subscriberOptIn)]);
    if (input.privacyPolicyUrl) form.push(["PrivacyPolicyUrl", input.privacyPolicyUrl]);
    if (input.termsAndConditionsUrl) form.push(["TermsAndConditionsUrl", input.termsAndConditionsUrl]);
    return this.mutate(async () => this.campaign(await this.clients(credentials).messaging.request(
      "POST", `/v1/Services/${serviceSid}/Compliance/Usa2p`, { form },
    ) as Json, serviceSid));
  }

  /** Put the sender in the campaign's messaging service. */
  async assignSender(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>> {
    const serviceSid = ref.messagingServiceSid ?? "";
    const senderResourceId = sender.resourceId;
    if (!SID.service.test(serviceSid) || !SID.phoneNumber.test(senderResourceId)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => {
      await this.clients(credentials).messaging.request("POST", `/v1/Services/${serviceSid}/PhoneNumbers`, { form: { PhoneNumberSid: senderResourceId } });
      return null;
    }, true);
  }

  /** Take the sender out of the campaign's messaging service. */
  async unassignSender(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>> {
    const serviceSid = ref.messagingServiceSid ?? "";
    const senderResourceId = sender.resourceId;
    if (!SID.service.test(serviceSid) || !SID.phoneNumber.test(senderResourceId)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => {
      await this.clients(credentials).messaging.request("DELETE", `/v1/Services/${serviceSid}/PhoneNumbers/${senderResourceId}`);
      return null;
    }, true);
  }

  async createTollFreeVerification(
    credentials: ComplianceCredentials,
    input: TollFreeVerificationSubmission,
  ): Promise<ComplianceMutationResult<ProviderTollFreeVerification>> {
    if (!SID.phoneNumber.test(input.senderResourceId) || !SID.bundle.test(input.customerProfileSid ?? "")) {
      return { type: "refused", code: "invalid_reference", retryable: false };
    }
    return this.mutate(async () => this.tollFree(await this.clients(credentials).messaging.request(
      "POST", "/v1/Tollfree/Verifications", { form: [["TollfreePhoneNumberSid", input.senderResourceId], ...this.tollFreeForm(input)] },
    ) as Json));
  }

  async updateTollFreeVerification(
    credentials: ComplianceCredentials,
    verificationSid: string,
    input: TollFreeVerificationSubmission,
  ): Promise<ComplianceMutationResult<ProviderTollFreeVerification>> {
    if (!SID.tollFree.test(verificationSid)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => this.tollFree(await this.clients(credentials).messaging.request(
      "POST", `/v1/Tollfree/Verifications/${verificationSid}`, { form: this.tollFreeForm(input) },
    ) as Json));
  }

  private tollFreeForm(input: TollFreeVerificationSubmission): Array<[string, string]> {
    const form: Array<[string, string]> = [
      ["CustomerProfileSid", input.customerProfileSid ?? ""],
      ["BusinessName", input.businessName],
      ["BusinessWebsite", input.businessWebsite],
      ["NotificationEmail", input.notificationEmail ?? ""],
      ["BusinessType", input.businessType],
      ["UseCaseSummary", input.useCaseSummary],
      ["ProductionMessageSample", input.productionMessageSample],
      ["OptInType", input.optInType ?? ""],
      ["MessageVolume", input.messageVolume],
      ["AgeGatedContent", String(input.ageGatedContent)],
      ["ExternalReferenceId", input.externalReferenceId],
      ...input.useCaseCategories.map((category): [string, string] => ["UseCaseCategories", category]),
      ...input.optInImageUrls.map((url): [string, string] => ["OptInImageUrls", url]),
      ...input.optInKeywords.map((keyword): [string, string] => ["OptInKeywords", keyword]),
    ];
    const optional: Array<[string, string | null]> = [
      ["BusinessRegistrationNumber", input.businessRegistrationNumber],
      ["BusinessRegistrationAuthority", input.businessRegistrationAuthority],
      ["BusinessRegistrationCountry", input.businessRegistrationCountry],
      ["DoingBusinessAs", input.doingBusinessAs],
      ["OptInConfirmationMessage", input.optInConfirmationMessage],
      ["HelpMessageSample", input.helpMessageSample],
      ["AdditionalInformation", input.additionalInformation],
      ["PrivacyPolicyUrl", input.privacyPolicyUrl],
      ["TermsAndConditionsUrl", input.termsAndConditionsUrl],
    ];
    for (const [name, value] of optional) if (value) form.push([name, value]);
    return form;
  }

  /** A read that is null for a resource the account does not have; anything else throws. */
  private async fetchOrNull<T>(read: () => Promise<unknown>, map: (item: Json) => T | null): Promise<T | null> {
    try {
      const answer = await read();
      return answer && typeof answer === "object" ? map(answer as Json) : null;
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * A mutation, classified: a 4xx (other than a timeout) means Twilio did not act; no answer, a 5xx,
   * a timeout or an answer that cannot be read means it may have. Never retried here.
   */
  private async mutate<T>(call: () => Promise<T | null>, noBody = false): Promise<ComplianceMutationResult<T>> {
    try {
      const value = await call();
      // Accepted, but with an answer that names no resource: it may exist. Reconcile, never repeat.
      if (value === null && !noBody) return { type: "outcome_unknown" };
      return { type: "succeeded", value: value as T };
    } catch (error) {
      if (error instanceof ProviderApiError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 408) {
        return { type: "refused", ...twilioComplianceRefusal(error.status, error.carrierCode) };
      }
      return { type: "outcome_unknown" };
    }
  }

  private profile(item: Json): ProviderBusinessProfile | null {
    const profileSid = sid(item.sid, SID.bundle);
    if (!profileSid) return null;
    return { sid: profileSid, friendlyName: str(item.friendly_name)?.slice(0, 200) ?? null, errorCodes: codes(item.errors), ...normalized(twilioProfileStatus, item.status, "pending") };
  }

  private brand(item: Json): ProviderBrand | null {
    const brandSid = sid(item.sid, SID.brand);
    if (!brandSid) return null;
    const score = typeof item.brand_score === "number" && Number.isInteger(item.brand_score) ? item.brand_score : null;
    return {
      sid: brandSid,
      customerProfileSid: sid(item.customer_profile_bundle_sid, SID.bundle),
      trustProductSid: sid(item.a2p_profile_bundle_sid, SID.bundle),
      brandType: str(item.brand_type)?.slice(0, 32) ?? null,
      identityStatus: str(item.identity_status)?.slice(0, 32) ?? null,
      tcrBrandId: str(item.tcr_id)?.slice(0, 64) ?? null,
      brandScore: score,
      errorCodes: codes(item.errors),
      ...normalized(twilioBrandStatus, item.status, "pending"),
    };
  }

  private service(item: Json | null): ProviderMessagingService | null {
    const serviceSid = sid(item?.sid, SID.service);
    if (!item || !serviceSid) return null;
    return {
      sid: serviceSid,
      friendlyName: str(item.friendly_name)?.slice(0, 200) ?? null,
      useInboundWebhookOnNumber: bool(item.use_inbound_webhook_on_number) === true,
      hasRegisteredCampaign: bool(item.us_app_to_person_registered) === true,
    };
  }

  private campaign(item: Json, serviceSid: string): ProviderCampaign | null {
    const campaignSid = sid(item.sid, SID.campaign);
    if (!campaignSid) return null;
    return {
      sid: campaignSid,
      messagingServiceSid: sid(item.messaging_service_sid, SID.service) ?? serviceSid,
      brandSid: sid(item.brand_registration_sid, SID.brand),
      useCase: str(item.us_app_to_person_usecase)?.slice(0, 64) ?? null,
      tcrCampaignId: str(item.campaign_id)?.slice(0, 64) ?? null,
      description: str(item.description)?.slice(0, 4096) ?? null,
      messageFlow: str(item.message_flow)?.slice(0, 2048) ?? null,
      messageSamples: strings(item.message_samples).slice(0, 5).map((sample) => sample.slice(0, 1024)),
      hasEmbeddedLinks: bool(item.has_embedded_links),
      hasEmbeddedPhone: bool(item.has_embedded_phone),
      privacyPolicyUrl: str(item.privacy_policy_url)?.slice(0, 2048) ?? null,
      termsAndConditionsUrl: str(item.terms_and_conditions_url)?.slice(0, 2048) ?? null,
      errorCodes: codes(item.errors),
      ...normalized(twilioCampaignStatus, item.campaign_status, "pending"),
    };
  }

  private tollFree(item: Json | null): ProviderTollFreeVerification | null {
    const verificationSid = sid(item?.sid, SID.tollFree);
    if (!item || !verificationSid) return null;
    const expiration = str(item.edit_expiration);
    const rejection = [...codes(item.rejection_reasons), ...(typeof item.error_code === "number" ? [String(item.error_code)] : [])];
    return {
      sid: verificationSid,
      senderResourceId: sid(item.tollfree_phone_number_sid, SID.phoneNumber),
      tollfreeNumber: typeof item.tollfree_phone_number === "string" && /^\+[1-9][0-9]{6,14}$/.test(item.tollfree_phone_number) ? item.tollfree_phone_number : null,
      customerProfileSid: sid(item.customer_profile_sid, SID.bundle),
      editAllowed: bool(item.edit_allowed),
      editExpiration: expiration && Number.isFinite(Date.parse(expiration)) ? new Date(expiration) : null,
      rejectionCodes: [...new Set(rejection)].slice(0, 16),
      externalReferenceId: str(item.external_reference_id)?.slice(0, 128) ?? null,
      ...normalized(twilioTollFreeStatus, item.status, "pending"),
    };
  }
}
