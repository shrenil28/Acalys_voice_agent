import { describe, expect, it } from "vitest";
import { TwilioMessagingComplianceProvider } from "../../src/modules/messaging/providers/twilio/twilio-compliance.provider.js";
import type { CampaignSubmission, TollFreeVerificationSubmission } from "../../src/modules/messaging/compliance/compliance-provider.js";

/**
 * SMS phase 3A: Twilio's compliance APIs behind the provider-neutral contract, against a scripted
 * fake of Twilio's HTTP API. Request mapping, status normalization, refusals, the outcomes that
 * must never be read as "nothing happened", and credentials that never leave the request.
 */

const ACCOUNT = `AC${"1".repeat(32)}`;
const TOKEN = "tok3n-secret-0000000000000000000000";
const CREDENTIALS = { accountSid: ACCOUNT, authToken: TOKEN } as never;
const BN = `BN${"a".repeat(32)}`;
const MG = `MG${"b".repeat(32)}`;
const QE = `QE${"c".repeat(32)}`;
const PN = `PN${"d".repeat(32)}`;
const HH = `HH${"e".repeat(32)}`;
const BU = `BU${"f".repeat(32)}`;

type Call = { method: string; url: URL; headers: Record<string, string>; body: URLSearchParams | null };

function fake(script: Array<{ status?: number; json?: unknown; throws?: boolean }>) {
  const calls: Call[] = [];
  const provider = new TwilioMessagingComplianceProvider();
  provider.apiOptions = {
    fetch: async (input, init) => {
      calls.push({
        method: String(init.method), url: new URL(input), headers: init.headers as Record<string, string>,
        body: typeof init.body === "string" ? new URLSearchParams(init.body) : null,
      });
      const next = script.shift() ?? { status: 500 };
      if (next.throws) throw new Error("socket hang up");
      return new Response(next.json === undefined ? "" : JSON.stringify(next.json), { status: next.status ?? 200, headers: { "content-type": "application/json" } });
    },
  };
  return { provider, calls };
}

const submission: CampaignSubmission = {
  messagingServiceSid: MG, brandSid: BN, useCase: "ACCOUNT_NOTIFICATION", description: "d".repeat(40), messageFlow: "f".repeat(40),
  messageSamples: ["sample one is long enough", "sample two is long enough"], hasEmbeddedLinks: false, hasEmbeddedPhone: true,
  optInMessage: null, optOutMessage: null, helpMessage: null, optInKeywords: [], optOutKeywords: [], helpKeywords: [],
  subscriberOptIn: null, ageGated: false, directLending: false,
  privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
  referenceId: "usca_1", providerTermsAccepted: false,
};

const REF = { sid: QE, messagingServiceSid: MG };
const SENDER = { resourceId: PN, address: "+14155550100", inboundRouteRef: null };

describe("Twilio compliance: reads", () => {
  it("authenticates as the account it is handed, and reads an independent account as having no parent", async () => {
    const { provider, calls } = fake([{ json: { sid: ACCOUNT, owner_account_sid: ACCOUNT } }, { json: { sid: ACCOUNT, owner_account_sid: `AC${"9".repeat(32)}` } }]);
    expect(await provider.accountIdentity(CREDENTIALS)).toEqual({ accountId: ACCOUNT, parentAccountId: null });
    expect(await provider.accountIdentity(CREDENTIALS)).toEqual({ accountId: ACCOUNT, parentAccountId: `AC${"9".repeat(32)}` });
    expect(calls[0]!.url.toString()).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}.json`);
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`${ACCOUNT}:${TOKEN}`).toString("base64")}`);
  });

  it("normalizes profiles, brands, campaigns and verifications, keeping the provider's word beside them", async () => {
    const { provider } = fake([
      { json: { results: [{ sid: BU, status: "twilio-approved", friendly_name: "Acme" }, { sid: "BUbad", status: "draft" }] } },
      { json: { data: [{ sid: BN, status: "IN_REVIEW", customer_profile_bundle_sid: BU, a2p_profile_bundle_sid: BU, brand_type: "STANDARD", tcr_id: "B123", brand_score: 42, errors: [{ code: 30794, description: "quotes the request" }] }] } },
      { json: { compliance: [{ sid: QE, campaign_status: "VERIFIED", brand_registration_sid: BN, us_app_to_person_usecase: "2FA", message_samples: ["a", "b"] }] } },
      { json: { verifications: [{ sid: HH, status: "TWILIO_REJECTED", tollfree_phone_number_sid: PN, edit_allowed: true, rejection_reasons: [{ code: 30513, reason: "text" }] }] } },
    ]);
    expect(await provider.listBusinessProfiles(CREDENTIALS)).toEqual([{ sid: BU, friendlyName: "Acme", errorCodes: [], status: "approved", providerStatus: "twilio-approved" }]);
    expect(await provider.listBrands(CREDENTIALS)).toEqual([expect.objectContaining({ sid: BN, status: "pending", providerStatus: "IN_REVIEW", tcrBrandId: "B123", brandScore: 42, errorCodes: ["30794"] })]);
    expect(await provider.listCampaigns(CREDENTIALS, { messagingServiceSid: MG })).toEqual([expect.objectContaining({ sid: QE, status: "approved", providerStatus: "VERIFIED", useCase: "2FA", messagingServiceSid: MG })]);
    expect(await provider.listTollFreeVerifications(CREDENTIALS, { senderResourceId: PN })).toEqual([expect.objectContaining({ sid: HH, status: "rejected", editAllowed: true, rejectionCodes: ["30513"] })]);
  });

  it("asks for use cases per brand on a service, and reads a sender's inbound route", async () => {
    const { provider, calls } = fake([
      { json: { us_app_to_person_usecases: [{ code: "2FA" }, { code: "MARKETING" }, { code: "bad code" }] } },
      { json: { incoming_phone_numbers: [{ sid: PN, phone_number: "+14155550100", sms_url: "https://acalys.example/carrier/twilio/sms/pn_1", sms_application_sid: null }] } },
    ]);
    expect(await provider.listCampaignUseCases(CREDENTIALS, { messagingServiceSid: MG, brandSid: BN })).toEqual(["2FA", "MARKETING"]);
    expect(calls[0]!.url.searchParams.get("BrandRegistrationSid")).toBe(BN);
    expect(await provider.findSender(CREDENTIALS, "+14155550100")).toEqual({ resourceId: PN, address: "+14155550100", inboundRouteRef: "https://acalys.example/carrier/twilio/sms/pn_1" });
  });

  it("treats a record the account does not have as absent, and an unknown status word as no news", async () => {
    const { provider } = fake([{ status: 404 }, { json: { sid: BN, status: "SOMETHING_NEW" } }]);
    expect(await provider.getBrand(CREDENTIALS, BN)).toBeNull();
    expect(await provider.getBrand(CREDENTIALS, BN)).toMatchObject({ status: "pending", providerStatus: "SOMETHING_NEW" });
  });
});

describe("Twilio compliance: mutations", () => {
  it("creates a messaging service that keeps each sender's own inbound webhook", async () => {
    const { provider, calls } = fake([{ status: 201, json: { sid: MG, use_inbound_webhook_on_number: true } }]);
    expect(await provider.createMessagingService(CREDENTIALS, { friendlyName: "Acalys A2P mreg_1" }))
      .toEqual({ type: "succeeded", value: { sid: MG, friendlyName: null, useInboundWebhookOnNumber: true, hasRegisteredCampaign: false } });
    expect(calls[0]!.body!.get("UseInboundWebhookOnNumber")).toBe("true");
  });

  it("submits a campaign with every sample, both policy URLs, and the API version that returns them", async () => {
    const { provider, calls } = fake([{ status: 201, json: { sid: QE, campaign_status: "IN_PROGRESS", brand_registration_sid: BN } }]);
    expect(await provider.createCampaign(CREDENTIALS, submission)).toMatchObject({ type: "succeeded", value: { sid: QE, status: "pending" } });
    const call = calls[0]!;
    expect(call.url.toString()).toBe(`https://messaging.twilio.com/v1/Services/${MG}/Compliance/Usa2p`);
    expect(call.headers["x-twilio-api-version"]).toBe("v1.2");
    expect(call.body!.getAll("MessageSamples")).toEqual(submission.messageSamples);
    expect(call.body!.get("PrivacyPolicyUrl")).toBe("https://example.com/privacy");
    expect(call.body!.get("TermsAndConditionsUrl")).toBe("https://example.com/terms");
    expect(call.body!.get("BrandRegistrationSid")).toBe(BN);
    expect(call.body!.get("HasEmbeddedPhone")).toBe("true");
  });

  it("never reads a lost or unreadable answer as 'nothing happened'", async () => {
    const { provider } = fake([{ status: 503 }, { throws: true }, { status: 201, json: { unexpected: true } }, { status: 408 }]);
    expect(await provider.createCampaign(CREDENTIALS, submission)).toEqual({ type: "outcome_unknown" });
    expect(await provider.createCampaign(CREDENTIALS, submission)).toEqual({ type: "outcome_unknown" });
    expect(await provider.createCampaign(CREDENTIALS, submission)).toEqual({ type: "outcome_unknown" });
    expect(await provider.createCampaign(CREDENTIALS, submission)).toEqual({ type: "outcome_unknown" });
  });

  it("maps refusals to closed codes, by the documented error numbers", async () => {
    const { provider } = fake([
      { status: 400, json: { code: 21712, message: "quotes the request" } },
      { status: 400, json: { code: 30933 } },
      { status: 401 },
      { status: 429 },
    ]);
    expect(await provider.assignSender(CREDENTIALS, REF, SENDER)).toEqual({ type: "refused", code: "sender_in_other_service", retryable: false });
    expect(await provider.createCampaign(CREDENTIALS, submission)).toEqual({ type: "refused", code: "privacy_policy_url_required", retryable: false });
    expect(await provider.assignSender(CREDENTIALS, REF, SENDER)).toEqual({ type: "refused", code: "provider_authentication_failed", retryable: false });
    expect(await provider.assignSender(CREDENTIALS, REF, SENDER)).toEqual({ type: "refused", code: "provider_rate_limited", retryable: true });
  });

  it("refuses malformed references before calling anyone", async () => {
    const { provider, calls } = fake([]);
    expect(await provider.assignSender(CREDENTIALS, { ...REF, messagingServiceSid: "MGnope" }, SENDER)).toEqual({ type: "refused", code: "invalid_reference", retryable: false });
    expect(await provider.createCampaign(CREDENTIALS, { ...submission, brandSid: "x" })).toMatchObject({ type: "refused" });
    expect(calls).toEqual([]);
  });

  it("submits a toll-free verification with its profile, categories, both URLs and a reference to find it again", async () => {
    const input: TollFreeVerificationSubmission = {
      senderResourceId: PN, tollfreeNumber: "+18005550100", customerProfileSid: BU, optInWorkflow: null, contact: null, businessName: "Acme", businessWebsite: "https://acme.example", notificationEmail: "ops@acme.example",
      businessType: "PRIVATE_PROFIT", businessRegistrationNumber: "12-3456789", businessRegistrationAuthority: "EIN", businessRegistrationCountry: "US",
      doingBusinessAs: null, useCaseCategories: ["ACCOUNT_NOTIFICATIONS", "CUSTOMER_CARE"], useCaseSummary: "Reminders", productionMessageSample: "Your order shipped.",
      optInType: "WEB_FORM", optInImageUrls: ["https://acme.example/optin.png"], messageVolume: "1,000", optInConfirmationMessage: null,
      helpMessageSample: null, optInKeywords: [], ageGatedContent: false, additionalInformation: null,
      privacyPolicyUrl: "https://acme.example/privacy", termsAndConditionsUrl: "https://acme.example/terms", externalReferenceId: "ustf_1",
    };
    const { provider, calls } = fake([{ status: 201, json: { sid: HH, status: "PENDING_REVIEW", external_reference_id: "ustf_1" } }]);
    expect(await provider.createTollFreeVerification(CREDENTIALS, input)).toMatchObject({ type: "succeeded", value: { sid: HH, status: "submitted", externalReferenceId: "ustf_1" } });
    const body = calls[0]!.body!;
    expect(body.get("TollfreePhoneNumberSid")).toBe(PN);
    expect(body.get("CustomerProfileSid")).toBe(BU);
    expect(body.getAll("UseCaseCategories")).toEqual(["ACCOUNT_NOTIFICATIONS", "CUSTOMER_CARE"]);
    expect(body.get("PrivacyPolicyUrl")).toBe("https://acme.example/privacy");
    expect(body.get("TermsAndConditionsUrl")).toBe("https://acme.example/terms");
    expect(body.get("ExternalReferenceId")).toBe("ustf_1");
  });

  it("keeps the credentials out of every error it surfaces", async () => {
    const { provider } = fake([{ status: 500 }]);
    const error = await provider.listBrands(CREDENTIALS).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error) + String(error) + ((error as Error).stack ?? "")).not.toContain(TOKEN);
  });
});
