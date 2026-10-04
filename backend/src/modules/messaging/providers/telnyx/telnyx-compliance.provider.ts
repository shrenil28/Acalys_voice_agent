import { Injectable } from "@nestjs/common";
import { ProviderApiError } from "../../../telephony/providers/http/provider-api.js";
import { telnyxCredentials } from "../../../telephony/providers/telephony-provider-specs.js";
import { TelnyxApi, telnyxList, type TelnyxApiOptions } from "../../../telephony/providers/telnyx/telnyx-api.js";
import { telnyxAccountIdentifier } from "../../../telephony/providers/telnyx/telnyx-credentials.js";
import {
  bindingRouteRef,
  type BrandOtpStatus, type BrandSubmission, type CampaignRef, type CampaignScope, type CampaignSubmission, type ComplianceCredentials,
  type ComplianceMutationResult, type ComplianceProviderCapabilities, type ComplianceProviderRequirements, type MessagingComplianceProvider,
  type ProviderAccountIdentity, type ProviderBrand, type ProviderBusinessProfile, type ProviderCampaign, type ProviderSender,
  type ProviderTollFreeVerification, type SenderAssignmentState, type TollFreeVerificationSubmission,
} from "../../compliance/compliance-provider.js";
import type { RegistrationStatus, RegistrationType } from "../../compliance/registration-domain.js";
import {
  TELNYX_BRAND_ENUMS, TELNYX_TOLL_FREE_ENUMS, telnyxBrandStatus, telnyxCampaignStatus, telnyxComplianceRefusal, telnyxTollFreeStatus,
} from "./telnyx-compliance-vocabulary.js";

/**
 * Telnyx's US messaging compliance APIs (10DLC and toll-free verification) behind the
 * provider-neutral compliance contract (SMS phase 3B). Separate from `TelnyxSmsProviderAdapter`:
 * that one carries texts; this one reads and writes registrations.
 *
 * Account model. Each organization's own Telnyx account, with the credential it already holds for
 * Call Control (no second credential). Telnyx takes brands, campaigns, number assignments and
 * toll-free verifications by API from the account itself, so all of them are submitted here -- on
 * an explicit, fee-acknowledged request -- and none is ever submitted on a page load, a sync or a
 * test.
 *
 * Shape (declared in `capabilities`, never inferred elsewhere): campaigns stand alone and senders
 * are assigned to them directly; a campaign carries Acalys' own `referenceId` (Telnyx: "must be
 * unique across all submitted campaigns. Can be used to prevent duplicate campaign registrations"),
 * so a lost answer is found exactly; a brand and a toll-free verification take no reference, so a
 * lost one is found by what it was submitted as and when, or left for a person when that is
 * ambiguous; a toll-free verification carries the business's contact and address itself.
 *
 * Telnyx's 10DLC and verification references return the record at the top level while its guides
 * show it under `data`; both are read. No response text, header or credential is kept beyond the
 * normalized result.
 */

type Json = Record<string, unknown>;

/** Bounded list walks: far above what one business holds, never unbounded. */
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const TFV_PAGE_SIZE = 100;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** What the provider texts a sole proprietor; Telnyx replaces `@OTP_PIN@` with the PIN. */
const OTP_PIN_SMS = "Your verification PIN for text messaging registration is @OTP_PIN@. It expires in 24 hours.";
const OTP_SUCCESS_SMS = "Your business is verified for text messaging registration.";

const str = (value: unknown, max = 256): string | null => (typeof value === "string" && value !== "" ? value.slice(0, max) : null);
const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const id = (value: unknown): string | null => (typeof value === "string" && ID.test(value) ? value : null);
const date = (value: unknown): Date | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value) : null);

/** The record, whether Telnyx put it under `data` or at the top level. */
function record(body: unknown, key: string): Json | null {
  if (!body || typeof body !== "object") return null;
  const data = (body as Json).data;
  if (data && typeof data === "object" && !Array.isArray(data) && key in (data as Json)) return data as Json;
  return key in (body as Json) ? body as Json : null;
}

/** A 10DLC list page: `records` (and `totalRecords`), or a `data` array. */
function page(body: unknown): { records: Json[]; total: number | null } {
  const value = body as Json | null;
  const list = Array.isArray(value?.records) ? value!.records : Array.isArray(value?.data) ? value!.data : [];
  const total = typeof value?.totalRecords === "number" ? value.totalRecords : typeof value?.total_records === "number" ? value.total_records : null;
  return { records: (list as unknown[]).filter((item): item is Json => typeof item === "object" && item !== null), total };
}

/** Codes only, from a failure list; never the provider's text, which can quote the request. */
function codes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const code = typeof item === "object" && item !== null ? (item as Json).code : null;
    return (typeof code === "number" && Number.isInteger(code)) || (typeof code === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(code)) ? [String(code)] : [];
  }).slice(0, 16);
}

function normalized(status: RegistrationStatus | null, word: string, fallback: RegistrationStatus) {
  return { status: status ?? fallback, providerStatus: word === "" ? "unknown" : word.slice(0, 64) };
}

/** Drop absent values: Telnyx validates what it is sent, so nothing empty is sent. */
function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null && value !== undefined && value !== ""));
}

export const TELNYX_COMPLIANCE_CAPABILITIES: ComplianceProviderCapabilities = {
  businessProfile: "not_supported",
  brandRegistration: "api",
  soleProprietorVerification: "otp",
  campaignRegistration: "api",
  campaignContainer: "none",
  campaignReference: "reference_id",
  // `termsAndConditions`: "Is terms and conditions accepted?" -- the business's, never assumed.
  campaignTermsAcknowledgement: true,
  senderAssignment: "api",
  tollFreeVerification: "api",
  tollFreeBusinessIdentity: "contact_and_address",
  tollFreeReference: "none",
  shortCode: "not_supported",
};

export const TELNYX_COMPLIANCE_REQUIREMENTS: ComplianceProviderRequirements = {
  tollFree: {
    // One use case per verification.
    useCaseCategories: { values: TELNYX_TOLL_FREE_ENUMS.useCase, min: 1, max: 1 },
    optIn: { kind: "workflow", maxLength: 500 },
    messageVolume: TELNYX_TOLL_FREE_ENUMS.messageVolume,
    // Free text ("EIN", "CRA", ...); bounded by Acalys to 32 characters.
    businessRegistrationAuthority: null,
    // Required of every new submission since 2026-02-17 (Telnyx toll-free verification guide).
    businessRegistrationRequired: "always",
    notificationEmailRequired: false,
    additionalInformationRequired: true,
    fieldMaxLength: { useCaseSummary: 500, productionMessageSample: 1000, additionalInformation: 500 },
  },
  brand: {
    entityTypes: TELNYX_BRAND_ENUMS.entityTypes,
    stockExchanges: TELNYX_BRAND_ENUMS.stockExchanges,
    altBusinessIdTypes: TELNYX_BRAND_ENUMS.altBusinessIdTypes,
  },
  campaign: { sampleCount: { min: 1, max: 5 } },
};

@Injectable()
export class TelnyxMessagingComplianceProvider implements MessagingComplianceProvider {
  readonly provider = "telnyx";
  readonly capabilities = TELNYX_COMPLIANCE_CAPABILITIES;
  readonly requirements = TELNYX_COMPLIANCE_REQUIREMENTS;

  /** Replaceable in tests with a fake of Telnyx's APIs; production calls Telnyx over HTTPS. */
  apiOptions: TelnyxApiOptions = {};

  supportedRegistrationTypes(): readonly RegistrationType[] {
    return ["us_a2p_brand", "us_a2p_campaign", "us_toll_free"];
  }

  private api(credentials: ComplianceCredentials): TelnyxApi {
    return new TelnyxApi(telnyxCredentials(credentials).apiKey, { timeoutMs: 15_000, ...this.apiOptions });
  }

  /** Telnyx events carry no account id; the account is its signing key, as for Call Control. */
  async accountIdentity(credentials: ComplianceCredentials): Promise<ProviderAccountIdentity> {
    return { accountId: telnyxAccountIdentifier(telnyxCredentials(credentials)), parentAccountId: null };
  }

  async listBusinessProfiles(): Promise<ProviderBusinessProfile[]> {
    return [];
  }

  async getBusinessProfile(): Promise<ProviderBusinessProfile | null> {
    return null;
  }

  async listBrands(credentials: ComplianceCredentials): Promise<ProviderBrand[]> {
    const rows = await this.walk(credentials, "/10dlc/brand", {});
    return rows.flatMap((item) => this.brand(item) ?? []);
  }

  async getBrand(credentials: ComplianceCredentials, brandSid: string): Promise<ProviderBrand | null> {
    if (!ID.test(brandSid)) return null;
    return this.fetchOrNull(() => this.api(credentials).request("GET", `/10dlc/brand/${encodeURIComponent(brandSid)}`), (body) => this.brand(record(body, "brandId")));
  }

  async listCampaigns(credentials: ComplianceCredentials, scope: CampaignScope): Promise<ProviderCampaign[]> {
    // Telnyx campaigns belong to a brand; there is no container to list by.
    if (!("brandSid" in scope) || !ID.test(scope.brandSid)) return [];
    const rows = await this.walk(credentials, "/10dlc/campaign", { brandId: scope.brandSid });
    return rows.flatMap((item) => this.campaign(item) ?? []);
  }

  async getCampaign(credentials: ComplianceCredentials, ref: CampaignRef): Promise<ProviderCampaign | null> {
    if (!ID.test(ref.sid)) return null;
    return this.fetchOrNull(() => this.api(credentials).request("GET", `/10dlc/campaign/${encodeURIComponent(ref.sid)}`), (body) => this.campaign(record(body, "campaignId")));
  }

  /** Telnyx's use-case enumeration (`/10dlc/enum/usecase`), in whatever of its documented shapes it answers. */
  async listCampaignUseCases(credentials: ComplianceCredentials): Promise<string[]> {
    const body = await this.api(credentials).request("GET", "/10dlc/enum/usecase");
    const candidates: unknown[] = Array.isArray(body) ? body
      : Array.isArray((body as Json | null)?.records) ? (body as Json).records as unknown[]
        : body && typeof body === "object" ? Object.keys(body as Json) : [];
    const found = candidates.flatMap((item) => {
      if (typeof item === "string") return [item];
      if (item && typeof item === "object") {
        const value = (item as Json).usecase ?? (item as Json).name ?? (item as Json).code ?? (item as Json).id;
        return typeof value === "string" ? [value] : [];
      }
      return [];
    });
    return [...new Set(found.filter((code) => /^[A-Z0-9_]{2,64}$/.test(code)))];
  }

  /**
   * The number on the account, and the messaging profile its inbound texts go to. Telnyx's 10DLC
   * APIs identify a number by itself, so its E.164 address is its resource id here.
   */
  async findSender(credentials: ComplianceCredentials, address: string): Promise<ProviderSender | null> {
    if (!E164.test(address)) return null;
    const api = this.api(credentials);
    const listed = telnyxList(await api.request("GET", "/phone_numbers", {
      query: { "filter[phone_number]": address.replace(/^\+/, ""), "page[size]": "250" },
    })).filter((entry) => entry.phone_number === address);
    // A number listed twice on one account is a decision for a person.
    if (listed.length !== 1) return null;
    const numberId = typeof listed[0]!.id === "string" || typeof listed[0]!.id === "number" ? String(listed[0]!.id) : "";
    if (numberId === "") return null;
    const settings = await this.fetchOrNull(() => api.request("GET", `/phone_numbers/${encodeURIComponent(numberId)}/messaging`), (body) => record(body, "phone_number"));
    if (!settings || settings.phone_number !== address) return null;
    const profile = str(settings.messaging_profile_id, 128);
    return { resourceId: address, address, inboundRouteRef: profile ? bindingRouteRef(profile) : null };
  }

  /** The numbers Telnyx shows assigned (not merely requested) to the campaign. */
  async listCampaignSenders(credentials: ComplianceCredentials, ref: CampaignRef): Promise<string[]> {
    if (!ID.test(ref.sid)) return [];
    const rows = await this.walk(credentials, "/10dlc/phone_number_campaigns", { "filter[telnyx_campaign_id]": ref.sid });
    return rows.filter((row) => this.sameCampaign(row, ref) && row.assignmentStatus === "ASSIGNED")
      .flatMap((row) => (typeof row.phoneNumber === "string" && E164.test(row.phoneNumber) ? [row.phoneNumber] : []));
  }

  async senderAssignment(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<SenderAssignmentState> {
    if (!E164.test(sender.resourceId)) return { state: "absent" };
    const row = await this.fetchOrNull(
      () => this.api(credentials).request("GET", `/10dlc/phone_number_campaigns/${encodeURIComponent(sender.resourceId)}`),
      (body) => record(body, "phoneNumber"),
    );
    if (!row || row.phoneNumber !== sender.resourceId) return { state: "absent" };
    if (!this.sameCampaign(row, ref)) return { state: "elsewhere" };
    switch (row.assignmentStatus) {
      case "ASSIGNED": return { state: "assigned" };
      // An unassignment that failed leaves it where it was.
      case "FAILED_UNASSIGNMENT": return { state: "assigned" };
      case "PENDING_ASSIGNMENT": return { state: "pending" };
      case "FAILED_ASSIGNMENT": return { state: "failed", code: "assignment_failed" };
      // On its way off: no longer to be relied on.
      case "PENDING_UNASSIGNMENT": return { state: "absent" };
      default: return { state: "pending" };
    }
  }

  async listTollFreeVerifications(
    credentials: ComplianceCredentials, filter: { senderResourceId?: string; tollfreeNumber?: string },
  ): Promise<ProviderTollFreeVerification[]> {
    // Walked whole and filtered here: a filter Acalys misread would make absence look proven.
    const api = this.api(credentials);
    const found: ProviderTollFreeVerification[] = [];
    for (let number = 1; number <= MAX_PAGES; number += 1) {
      const body = await api.request("GET", "/messaging_tollfree/verification/requests", { query: { page: String(number), page_size: String(TFV_PAGE_SIZE) } });
      const { records, total } = page(body);
      found.push(...records.flatMap((item) => this.tollFree(item) ?? []));
      if (records.length < TFV_PAGE_SIZE || (total !== null && number * TFV_PAGE_SIZE >= total)) {
        const wanted = filter.tollfreeNumber ?? filter.senderResourceId ?? null;
        return wanted ? found.filter((verification) => verification.tollfreeNumber === wanted) : found;
      }
    }
    // More than the bound: not a complete answer, so not one to prove anything with.
    throw new ProviderApiError(null);
  }

  async getTollFreeVerification(credentials: ComplianceCredentials, verificationSid: string): Promise<ProviderTollFreeVerification | null> {
    if (!ID.test(verificationSid)) return null;
    return this.fetchOrNull(
      () => this.api(credentials).request("GET", `/messaging_tollfree/verification/requests/${encodeURIComponent(verificationSid)}`),
      (body) => this.tollFree(record(body, "verificationStatus")),
    );
  }

  async createCampaign(credentials: ComplianceCredentials, input: CampaignSubmission): Promise<ComplianceMutationResult<ProviderCampaign>> {
    if (!ID.test(input.brandSid)) return { type: "refused", code: "invalid_reference", retryable: false };
    const samples = Object.fromEntries(input.messageSamples.slice(0, 5).map((sample, index) => [`sample${index + 1}`, sample]));
    const body = compact({
      brandId: input.brandSid,
      usecase: input.useCase,
      description: input.description,
      messageFlow: input.messageFlow,
      ...samples,
      embeddedLink: input.hasEmbeddedLinks,
      embeddedPhone: input.hasEmbeddedPhone,
      ageGated: input.ageGated,
      directLending: input.directLending,
      numberPool: false,
      // Acalys honours STOP for every sender; HELP is answered only where the business wrote a reply.
      subscriberOptout: true,
      subscriberHelp: input.helpMessage !== null,
      ...(input.subscriberOptIn !== null ? { subscriberOptin: input.subscriberOptIn } : {}),
      optinMessage: input.optInMessage,
      optoutMessage: input.optOutMessage,
      helpMessage: input.helpMessage,
      // Telnyx takes keywords comma-separated without spaces.
      optinKeywords: input.optInKeywords.join(","),
      optoutKeywords: input.optOutKeywords.join(","),
      helpKeywords: input.helpKeywords.join(","),
      privacyPolicyLink: input.privacyPolicyUrl,
      termsAndConditionsLink: input.termsAndConditionsUrl,
      termsAndConditions: input.providerTermsAccepted,
      // `autoRenewal` is left to the provider's default: whether a campaign keeps billing is the business's choice, not Acalys'.
      referenceId: input.referenceId,
    });
    return this.mutate(async () => this.campaign(record(await this.api(credentials).request("POST", "/10dlc/campaignBuilder", { body }), "campaignId")));
  }

  /** Assign the number to the campaign (`POST /10dlc/phone_number_campaigns`); Telnyx then provisions it with the carriers. */
  async assignSender(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>> {
    if (!ID.test(ref.sid) || !E164.test(sender.resourceId)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => {
      await this.api(credentials).request("POST", "/10dlc/phone_number_campaigns", { body: { phoneNumber: sender.resourceId, campaignId: ref.sid } });
      return null;
    }, true);
  }

  async unassignSender(credentials: ComplianceCredentials, ref: CampaignRef, sender: ProviderSender): Promise<ComplianceMutationResult<null>> {
    if (!ID.test(ref.sid) || !E164.test(sender.resourceId)) return { type: "refused", code: "invalid_reference", retryable: false };
    // Only this campaign's assignment is removed; a number on another campaign is not Acalys' to take off.
    const current = await this.senderAssignment(credentials, ref, sender).catch(() => null);
    if (current?.state === "elsewhere") return { type: "refused", code: "provider_resource_not_found", retryable: false };
    return this.mutate(async () => {
      await this.api(credentials).request("DELETE", `/10dlc/phone_number_campaigns/${encodeURIComponent(sender.resourceId)}`);
      return null;
    }, true);
  }

  async createTollFreeVerification(
    credentials: ComplianceCredentials, input: TollFreeVerificationSubmission,
  ): Promise<ComplianceMutationResult<ProviderTollFreeVerification>> {
    if (!E164.test(input.tollfreeNumber) || !input.contact) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => this.tollFree(record(await this.api(credentials).request(
      "POST", "/messaging_tollfree/verification/requests", { body: this.tollFreeBody(input) },
    ), "verificationStatus")));
  }

  async updateTollFreeVerification(
    credentials: ComplianceCredentials, verificationSid: string, input: TollFreeVerificationSubmission,
  ): Promise<ComplianceMutationResult<ProviderTollFreeVerification>> {
    if (!ID.test(verificationSid) || !input.contact) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => this.tollFree(record(await this.api(credentials).request(
      "PATCH", `/messaging_tollfree/verification/requests/${encodeURIComponent(verificationSid)}`, { body: this.tollFreeBody(input) },
    ), "verificationStatus")));
  }

  async createBrand(credentials: ComplianceCredentials, input: BrandSubmission): Promise<ComplianceMutationResult<ProviderBrand>> {
    const body = compact({
      entityType: input.entityType,
      displayName: input.displayName,
      companyName: input.companyName,
      firstName: input.firstName,
      lastName: input.lastName,
      ein: input.ein,
      phone: input.phone,
      mobilePhone: input.mobilePhone,
      street: input.street,
      city: input.city,
      state: input.state,
      postalCode: input.postalCode,
      country: input.country,
      email: input.email,
      businessContactEmail: input.businessContactEmail,
      website: input.website,
      vertical: input.vertical,
      stockSymbol: input.stockSymbol,
      stockExchange: input.stockExchange,
      altBusinessId: input.altBusinessId,
      altBusinessIdType: input.altBusinessIdType,
    });
    return this.mutate(async () => this.brand(record(await this.api(credentials).request("POST", "/10dlc/brand", { body }), "brandId")));
  }

  async requestBrandOtp(credentials: ComplianceCredentials, brandSid: string): Promise<ComplianceMutationResult<{ referenceId: string }>> {
    if (!ID.test(brandSid)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => {
      const answer = record(await this.api(credentials).request("POST", `/10dlc/brand/${encodeURIComponent(brandSid)}/smsOtp`, {
        body: { pinSms: OTP_PIN_SMS, successSms: OTP_SUCCESS_SMS },
      }), "referenceId");
      const reference = str(answer?.referenceId, 64);
      return reference ? { referenceId: reference } : null;
    });
  }

  async brandOtpStatus(credentials: ComplianceCredentials, brandSid: string): Promise<BrandOtpStatus | null> {
    if (!ID.test(brandSid)) return null;
    return this.fetchOrNull(() => this.api(credentials).request("GET", `/10dlc/brand/${encodeURIComponent(brandSid)}/smsOtp`), (body) => {
      const status = record(body, "deliveryStatus");
      const word = str(status?.deliveryStatus, 32);
      if (!status || !word) return null;
      return { deliveryStatus: word, requestedAt: date(status.requestDate), verified: word === "VERIFIED" || date(status.verifyDate) !== null };
    });
  }

  async verifyBrandOtp(credentials: ComplianceCredentials, brandSid: string, pin: string): Promise<ComplianceMutationResult<null>> {
    if (!ID.test(brandSid) || !/^[0-9A-Za-z]{4,10}$/.test(pin)) return { type: "refused", code: "invalid_reference", retryable: false };
    return this.mutate(async () => {
      await this.api(credentials).request("PUT", `/10dlc/brand/${encodeURIComponent(brandSid)}/smsOtp`, { body: { otpPin: pin } });
      return null;
    }, true);
  }

  private tollFreeBody(input: TollFreeVerificationSubmission) {
    const contact = input.contact!;
    return compact({
      businessName: input.businessName,
      corporateWebsite: input.businessWebsite,
      businessAddr1: contact.addressLine1,
      businessAddr2: contact.addressLine2,
      businessCity: contact.city,
      businessState: contact.state,
      businessZip: contact.postalCode,
      businessContactFirstName: contact.contactFirstName,
      businessContactLastName: contact.contactLastName,
      businessContactEmail: contact.contactEmail,
      businessContactPhone: contact.contactPhone,
      messageVolume: input.messageVolume,
      phoneNumbers: [{ phoneNumber: input.tollfreeNumber }],
      useCase: input.useCaseCategories[0],
      useCaseSummary: input.useCaseSummary,
      productionMessageContent: input.productionMessageSample,
      optInWorkflow: input.optInWorkflow,
      optInWorkflowImageURLs: input.optInImageUrls.map((url) => ({ url })),
      additionalInformation: input.additionalInformation,
      businessRegistrationNumber: input.businessRegistrationNumber,
      businessRegistrationType: input.businessRegistrationAuthority,
      businessRegistrationCountry: input.businessRegistrationCountry,
      doingBusinessAs: input.doingBusinessAs,
      entityType: input.businessType,
      optInConfirmationResponse: input.optInConfirmationMessage,
      helpMessageResponse: input.helpMessageSample,
      privacyPolicyURL: input.privacyPolicyUrl,
      termsAndConditionURL: input.termsAndConditionsUrl,
      ageGatedContent: input.ageGatedContent,
      optInKeywords: input.optInKeywords.length > 0 ? input.optInKeywords.join(",") : null,
    });
  }

  private sameCampaign(row: Json, ref: CampaignRef): boolean {
    return row.campaignId === ref.sid || row.telnyxCampaignId === ref.sid;
  }

  /** Every page of a 10DLC list, bounded; more than the bound is refused rather than truncated. */
  private async walk(credentials: ComplianceCredentials, path: string, query: Record<string, string>): Promise<Json[]> {
    const api = this.api(credentials);
    const rows: Json[] = [];
    for (let number = 1; number <= MAX_PAGES; number += 1) {
      const { records, total } = page(await api.request("GET", path, { query: { ...query, page: String(number), recordsPerPage: String(PAGE_SIZE) } }));
      rows.push(...records);
      if (records.length < PAGE_SIZE || (total !== null && rows.length >= total)) return rows;
    }
    throw new ProviderApiError(null);
  }

  /** A read that is null for a resource the account does not have; anything else throws. */
  private async fetchOrNull<T>(read: () => Promise<unknown>, map: (body: unknown) => T | null): Promise<T | null> {
    try {
      return map(await read());
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * A mutation, classified: a 4xx (other than a timeout) means Telnyx did not act; no answer, a 5xx,
   * a timeout or an answer that cannot be read means it may have. Never retried here.
   */
  private async mutate<T>(call: () => Promise<T | null>, noBody = false): Promise<ComplianceMutationResult<T>> {
    try {
      const value = await call();
      if (value === null && !noBody) return { type: "outcome_unknown" };
      return { type: "succeeded", value: value as T };
    } catch (error) {
      if (error instanceof ProviderApiError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 408) {
        return { type: "refused", ...telnyxComplianceRefusal(error.status) };
      }
      return { type: "outcome_unknown" };
    }
  }

  private brand(item: Json | null): ProviderBrand | null {
    const brandSid = id(item?.brandId);
    if (!item || !brandSid) return null;
    const status = str(item.status, 32) ?? "";
    const identity = str(item.identityStatus, 32) ?? "";
    return {
      sid: brandSid,
      customerProfileSid: null,
      trustProductSid: null,
      brandType: str(item.entityType, 32),
      identityStatus: identity || null,
      tcrBrandId: str(item.tcrBrandId, 64),
      brandScore: null,
      errorCodes: codes(item.failureReasons),
      displayName: str(item.displayName, 100),
      entityType: str(item.entityType, 32),
      createdAt: date(item.createdAt),
      ...normalized(telnyxBrandStatus(status, identity), [status, identity].filter(Boolean).join("/"), "pending"),
    };
  }

  private campaign(item: Json | null): ProviderCampaign | null {
    const campaignSid = id(item?.campaignId);
    if (!item || !campaignSid) return null;
    const campaignStatus = str(item.campaignStatus, 32) ?? "";
    const submissionStatus = str(item.submissionStatus, 32) ?? "";
    const samples = [item.sample1, item.sample2, item.sample3, item.sample4, item.sample5]
      .filter((sample): sample is string => typeof sample === "string" && sample !== "").map((sample) => sample.slice(0, 1024));
    const mapped = telnyxCampaignStatus({
      campaignStatus, submissionStatus, status: str(item.status, 32) ?? "", tMobileSuspended: item.isTMobileSuspended === true,
    });
    return {
      sid: campaignSid,
      messagingServiceSid: null,
      brandSid: id(item.brandId),
      useCase: str(item.usecase, 64),
      tcrCampaignId: str(item.tcrCampaignId, 64),
      description: str(item.description, 4096),
      messageFlow: str(item.messageFlow, 2048),
      messageSamples: samples,
      hasEmbeddedLinks: bool(item.embeddedLink),
      hasEmbeddedPhone: bool(item.embeddedPhone),
      privacyPolicyUrl: str(item.privacyPolicyLink, 2048),
      termsAndConditionsUrl: str(item.termsAndConditionsLink, 2048),
      errorCodes: codes(item.failureReasons),
      referenceId: str(item.referenceId, 128),
      ...normalized(mapped, campaignStatus || submissionStatus, "submitted"),
    };
  }

  private tollFree(item: Json | null): ProviderTollFreeVerification | null {
    const verificationSid = id(item?.id);
    if (!item || !verificationSid) return null;
    const word = str(item.verificationStatus, 64) ?? "";
    const numbers = Array.isArray(item.phoneNumbers) ? item.phoneNumbers as Json[] : [];
    const first = numbers.map((entry) => entry?.phoneNumber).find((value): value is string => typeof value === "string" && E164.test(value)) ?? null;
    const editable = word === "Rejected" || word === "Waiting For Customer";
    return {
      sid: verificationSid,
      senderResourceId: first,
      tollfreeNumber: first,
      customerProfileSid: null,
      editAllowed: editable,
      editExpiration: null,
      // Telnyx gives a rejection as text (`reason`), never as a code: nothing of it is kept.
      rejectionCodes: [],
      externalReferenceId: null,
      createdAt: date(item.createdAt),
      ...normalized(telnyxTollFreeStatus(word), word, "pending"),
    };
  }
}
