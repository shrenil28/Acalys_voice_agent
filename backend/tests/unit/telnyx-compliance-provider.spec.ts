import { describe, expect, it } from "vitest";
import { bindingRouteRef, type CampaignSubmission, type TollFreeVerificationSubmission } from "../../src/modules/messaging/compliance/compliance-provider.js";
import { TelnyxMessagingComplianceProvider } from "../../src/modules/messaging/providers/telnyx/telnyx-compliance.provider.js";
import { telnyxBrandStatus, telnyxCampaignStatus, telnyxTollFreeStatus } from "../../src/modules/messaging/providers/telnyx/telnyx-compliance-vocabulary.js";
import { FakeTelnyx, telnyxKeyPair } from "../helpers/fake-telnyx.js";

/**
 * SMS phase 3B: Telnyx's 10DLC and toll-free verification APIs behind the compliance contract,
 * against a fake of Telnyx's API. Approval read strictly, Acalys' own reference on every campaign,
 * assignment as Telnyx reports it, lost answers never read as "nothing happened".
 */

const credentials = { apiKey: `KEY${"b".repeat(40)}`, publicKey: telnyxKeyPair().publicKey };

function provider() {
  const fake = new FakeTelnyx();
  const telnyx = new TelnyxMessagingComplianceProvider();
  telnyx.apiOptions = { fetch: fake.fetch };
  return { telnyx, fake };
}

const campaign = (brandSid: string): CampaignSubmission => ({
  messagingServiceSid: null, brandSid, useCase: "ACCOUNT_NOTIFICATION", description: "d".repeat(40), messageFlow: "f".repeat(40),
  messageSamples: ["Your order 123 has shipped.", "Your appointment is tomorrow."], hasEmbeddedLinks: false, hasEmbeddedPhone: false,
  optInMessage: null, optOutMessage: "You are unsubscribed. Reply START to resubscribe.", helpMessage: null,
  optInKeywords: ["START"], optOutKeywords: ["STOP", "QUIT"], helpKeywords: [], subscriberOptIn: true, ageGated: false, directLending: false,
  privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
  referenceId: "usca_00000000000000000000000001", providerTermsAccepted: true,
});

describe("Telnyx compliance: statuses, read strictly", () => {
  it("approves a brand only when registered AND identity-verified", () => {
    expect(telnyxBrandStatus("OK", "VERIFIED")).toBe("approved");
    expect(telnyxBrandStatus("OK", "VETTED_VERIFIED")).toBe("approved");
    expect(telnyxBrandStatus("OK", "SELF_DECLARED")).toBe("pending");
    expect(telnyxBrandStatus("OK", "PENDING")).toBe("pending");
    expect(telnyxBrandStatus("OK", "UNVERIFIED")).toBe("rejected");
    expect(telnyxBrandStatus("REGISTRATION_PENDING", "VERIFIED")).toBe("pending");
    expect(telnyxBrandStatus("REGISTRATION_FAILED", "VERIFIED")).toBe("rejected");
    expect(telnyxBrandStatus("SOMETHING_NEW", "")).toBeNull();
  });

  it("never reads a campaign's ACTIVE status as approval: only carrier provisioning is", () => {
    const status = (campaignStatus: string, extra: Partial<{ status: string; submissionStatus: string; tMobileSuspended: boolean }> = {}) =>
      telnyxCampaignStatus({ campaignStatus, submissionStatus: "", status: "ACTIVE", tMobileSuspended: false, ...extra });
    expect(status("TCR_PENDING")).toBe("submitted");
    for (const pending of ["TCR_ACCEPTED", "TELNYX_ACCEPTED", "MNO_PENDING", "MNO_ACCEPTED"]) expect(status(pending)).toBe("pending");
    expect(status("MNO_PROVISIONED")).toBe("approved");
    for (const rejected of ["TCR_FAILED", "TELNYX_FAILED", "MNO_REJECTED", "MNO_PROVISIONING_FAILED"]) expect(status(rejected)).toBe("rejected");
    expect(status("TCR_SUSPENDED")).toBe("suspended");
    expect(status("MNO_PROVISIONED", { status: "EXPIRED" })).toBe("expired");
    expect(status("MNO_PROVISIONED", { tMobileSuspended: true })).toBe("suspended");
    expect(status("", { submissionStatus: "FAILED" })).toBe("rejected");
    expect(status("", { submissionStatus: "CREATED" })).toBe("submitted");
    expect(status("")).toBeNull();
  });

  it("reads a toll-free verification's words, asking the business to act where Telnyx waits on it", () => {
    expect(["Verified", "Rejected", "Waiting For Customer", "Waiting For Vendor", "Waiting For Telnyx", "In Progress", "New"].map(telnyxTollFreeStatus))
      .toEqual(["approved", "rejected", "action_required", "pending", "pending", "pending", null]);
  });
});

describe("Telnyx compliance: brands and sole proprietors", () => {
  it("registers a brand with only what was given, and reads its status back", async () => {
    const { telnyx, fake } = provider();
    const result = await telnyx.createBrand(credentials, {
      entityType: "PRIVATE_PROFIT", displayName: "Example Clinic", companyName: "Example Clinic LLC", firstName: null, lastName: null, ein: "12-3456789",
      phone: "+14155550100", mobilePhone: null, street: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "US",
      email: "ops@example.com", businessContactEmail: null, website: "https://example.com", vertical: "HEALTHCARE", stockSymbol: null, stockExchange: null,
      altBusinessId: null, altBusinessIdType: null,
    });
    expect(result).toMatchObject({ type: "succeeded", value: { status: "pending", providerStatus: "REGISTRATION_PENDING/SELF_DECLARED", displayName: "Example Clinic" } });
    expect(fake.calls[0]!.body).not.toHaveProperty("firstName");
    expect(fake.calls[0]!.body).toMatchObject({ entityType: "PRIVATE_PROFIT", ein: "12-3456789", country: "US" });
    const brandId = (result as { value: { sid: string } }).value.sid;
    fake.brands[0]!.status = "OK";
    fake.brands[0]!.identityStatus = "VERIFIED";
    expect(await telnyx.getBrand(credentials, brandId)).toMatchObject({ status: "approved" });
    expect(await telnyx.listBrands(credentials)).toHaveLength(1);
    expect(await telnyx.getBrand(credentials, "00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  it("verifies a sole proprietor by the PIN Telnyx texts, never taking the PIN's text as its own", async () => {
    const { telnyx, fake } = provider();
    const brand = await telnyx.createBrand(credentials, {
      entityType: "SOLE_PROPRIETOR", displayName: "Jane Smith Consulting", companyName: null, firstName: "Jane", lastName: "Smith", ein: null,
      phone: "+12025551234", mobilePhone: "+12025559876", street: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "US",
      email: "jane@example.com", businessContactEmail: null, website: null, vertical: "PROFESSIONAL", stockSymbol: null, stockExchange: null,
      altBusinessId: null, altBusinessIdType: null,
    });
    const sid = (brand as { value: { sid: string } }).value.sid;
    expect(await telnyx.requestBrandOtp(credentials, sid)).toEqual({ type: "succeeded", value: { referenceId: "OTP1" } });
    expect(String(fake.calls.at(-1)!.body!.pinSms)).toContain("@OTP_PIN@");
    expect(await telnyx.brandOtpStatus(credentials, sid)).toMatchObject({ deliveryStatus: "DELIVERED_HANDSET", verified: false });
    expect(await telnyx.verifyBrandOtp(credentials, sid, "000000")).toEqual({ type: "refused", code: "provider_validation_failed", retryable: false });
    expect(await telnyx.verifyBrandOtp(credentials, sid, "123456")).toEqual({ type: "succeeded", value: null });
    expect(await telnyx.brandOtpStatus(credentials, sid)).toMatchObject({ deliveryStatus: "VERIFIED", verified: true });
    expect(await telnyx.getBrand(credentials, sid)).toMatchObject({ status: "approved" });
    expect(await telnyx.verifyBrandOtp(credentials, sid, "12 34")).toMatchObject({ type: "refused", code: "invalid_reference" });
  });
});

describe("Telnyx compliance: campaigns and number assignment", () => {
  async function brandAndCampaign() {
    const { telnyx, fake } = provider();
    fake.brands.push({ brandId: "b1", status: "OK", identityStatus: "VERIFIED", entityType: "PRIVATE_PROFIT", displayName: "Example" });
    const created = await telnyx.createCampaign(credentials, campaign("b1"));
    return { telnyx, fake, created };
  }

  it("submits a campaign with Acalys' reference, every sample, comma keywords, both links and the business's acceptance", async () => {
    const { fake, created } = await brandAndCampaign();
    expect(created).toMatchObject({ type: "succeeded", value: { status: "submitted", referenceId: "usca_00000000000000000000000001", messagingServiceSid: null } });
    expect(fake.calls[0]).toMatchObject({ method: "POST", path: "/10dlc/campaignBuilder" });
    expect(fake.calls[0]!.body).toMatchObject({
      brandId: "b1", usecase: "ACCOUNT_NOTIFICATION", sample1: "Your order 123 has shipped.", sample2: "Your appointment is tomorrow.",
      optoutKeywords: "STOP,QUIT", optinKeywords: "START", subscriberOptout: true, subscriberHelp: false, subscriberOptin: true,
      privacyPolicyLink: "https://example.com/privacy", termsAndConditionsLink: "https://example.com/terms", termsAndConditions: true,
      referenceId: "usca_00000000000000000000000001", numberPool: false,
    });
    expect(fake.calls[0]!.body).not.toHaveProperty("autoRenewal");
    expect(fake.calls[0]!.body).not.toHaveProperty("helpKeywords");
  });

  it("finds a campaign again by the reference, and refuses a second with the same one", async () => {
    const { telnyx, fake } = await brandAndCampaign();
    expect((await telnyx.listCampaigns(credentials, { brandSid: "b1" })).map((found) => found.referenceId)).toEqual(["usca_00000000000000000000000001"]);
    expect(await telnyx.listCampaigns(credentials, { messagingServiceSid: "MG1" })).toEqual([]);
    expect(await telnyx.createCampaign(credentials, campaign("b1"))).toMatchObject({ type: "refused", code: "provider_validation_failed" });
    expect(fake.campaigns).toHaveLength(1);
  });

  it("reports a number's assignment as Telnyx does: assigned, pending, failed, on another campaign, or absent", async () => {
    const { telnyx, fake, created } = await brandAndCampaign();
    const ref = { sid: (created as { value: { sid: string } }).value.sid, messagingServiceSid: null };
    const sender = { resourceId: "+14155550177", address: "+14155550177", inboundRouteRef: null };
    fake.numbers.push({ id: "100", phone_number: "+14155550177", messaging_profile_id: "p1" });
    expect(await telnyx.senderAssignment(credentials, ref, sender)).toEqual({ state: "absent" });
    fake.assignmentMode = "pending";
    expect(await telnyx.assignSender(credentials, ref, sender)).toEqual({ type: "succeeded", value: null });
    expect(await telnyx.senderAssignment(credentials, ref, sender)).toEqual({ state: "pending" });
    expect(await telnyx.listCampaignSenders(credentials, ref)).toEqual([]);
    fake.assignments[0]!.assignmentStatus = "ASSIGNED";
    expect(await telnyx.senderAssignment(credentials, ref, sender)).toEqual({ state: "assigned" });
    expect(await telnyx.listCampaignSenders(credentials, ref)).toEqual(["+14155550177"]);
    fake.assignments[0]!.assignmentStatus = "FAILED_ASSIGNMENT";
    expect(await telnyx.senderAssignment(credentials, ref, sender)).toEqual({ state: "failed", code: "assignment_failed" });
    fake.assignments[0]!.campaignId = "another";
    fake.assignments[0]!.telnyxCampaignId = "another";
    expect(await telnyx.senderAssignment(credentials, ref, sender)).toEqual({ state: "elsewhere" });
    // Another campaign's number is not Acalys' to take off.
    expect(await telnyx.unassignSender(credentials, ref, sender)).toMatchObject({ type: "refused", code: "provider_resource_not_found" });
    expect(fake.assignments).toHaveLength(1);
  });

  it("reads a sender's inbound route as its messaging profile", async () => {
    const { telnyx, fake } = provider();
    fake.numbers.push({ id: "100", phone_number: "+14155550177", messaging_profile_id: "p1" });
    expect(await telnyx.findSender(credentials, "+14155550177")).toEqual({ resourceId: "+14155550177", address: "+14155550177", inboundRouteRef: bindingRouteRef("p1") });
    fake.numbers[0]!.messaging_profile_id = null;
    expect(await telnyx.findSender(credentials, "+14155550177")).toMatchObject({ inboundRouteRef: null });
    expect(await telnyx.findSender(credentials, "+14155550199")).toBeNull();
  });

  it("reads Telnyx's use-case list in its documented shapes", async () => {
    const { telnyx } = provider();
    expect(await telnyx.listCampaignUseCases(credentials)).toEqual(expect.arrayContaining(["2FA", "MIXED"]));
    const objects = new TelnyxMessagingComplianceProvider();
    objects.apiOptions = { fetch: async () => new Response(JSON.stringify([{ usecase: "MARKETING" }, { name: "bad name" }]), { status: 200 }) };
    expect(await objects.listCampaignUseCases(credentials)).toEqual(["MARKETING"]);
    const keyed = new TelnyxMessagingComplianceProvider();
    keyed.apiOptions = { fetch: async () => new Response(JSON.stringify({ CUSTOMER_CARE: {}, MIXED: {} }), { status: 200 }) };
    expect(await keyed.listCampaignUseCases(credentials)).toEqual(["CUSTOMER_CARE", "MIXED"]);
  });

  it("never reads a lost answer as 'nothing happened'", async () => {
    for (const failure of [{ performed: true, kind: "503" as const }, { performed: false, kind: "throw" as const }]) {
      const { telnyx, fake } = provider();
      fake.brands.push({ brandId: "b1", status: "OK", identityStatus: "VERIFIED" });
      fake.failNext = failure;
      expect(await telnyx.createCampaign(credentials, campaign("b1"))).toEqual({ type: "outcome_unknown" });
    }
    const unreadable = new TelnyxMessagingComplianceProvider();
    unreadable.apiOptions = { fetch: async () => new Response("{\"unexpected\":true}", { status: 200 }) };
    expect(await unreadable.createCampaign(credentials, campaign("b1"))).toEqual({ type: "outcome_unknown" });
  });

  it("refuses to treat a list longer than its bound as complete", async () => {
    const endless = new TelnyxMessagingComplianceProvider();
    endless.apiOptions = { fetch: async () => new Response(JSON.stringify({ records: Array.from({ length: 500 }, (_, index) => ({ brandId: `b${index}` })), totalRecords: 99_999 }), { status: 200 }) };
    await expect(endless.listBrands(credentials)).rejects.toThrow();
  });
});

describe("Telnyx compliance: toll-free verification", () => {
  const submission: TollFreeVerificationSubmission = {
    senderResourceId: "+18005550123", tollfreeNumber: "+18005550123", customerProfileSid: null, businessName: "Example Clinic",
    businessWebsite: "https://example.com", notificationEmail: null, businessType: "PRIVATE_PROFIT", businessRegistrationNumber: "12-3456789",
    businessRegistrationAuthority: "EIN", businessRegistrationCountry: "US", doingBusinessAs: null, useCaseCategories: ["Appointments"],
    useCaseSummary: "Appointment reminders.", productionMessageSample: "Your appointment is tomorrow at 3pm.", optInType: null,
    optInWorkflow: "Patients opt in on the booking form.", optInImageUrls: ["https://example.com/optin.png"], messageVolume: "1,000",
    optInConfirmationMessage: null, helpMessageSample: null, optInKeywords: [], ageGatedContent: false, additionalInformation: "Clinic reminders only.",
    privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
    contact: { contactFirstName: "Ada", contactLastName: "Lovelace", contactEmail: "ada@example.com", contactPhone: "+14155550100",
      addressLine1: "1 Main St", addressLine2: null, city: "Austin", state: "Texas", postalCode: "78701" },
    externalReferenceId: "ustf_1",
  };

  it("submits the business's own contact and address, one use case and the opt-in described", async () => {
    const { telnyx, fake } = provider();
    expect(await telnyx.createTollFreeVerification(credentials, submission)).toMatchObject({ type: "succeeded", value: { status: "pending", tollfreeNumber: "+18005550123" } });
    expect(fake.calls[0]!.body).toMatchObject({
      businessName: "Example Clinic", corporateWebsite: "https://example.com", businessAddr1: "1 Main St", businessState: "Texas", businessZip: "78701",
      businessContactFirstName: "Ada", businessContactEmail: "ada@example.com", businessContactPhone: "+14155550100",
      phoneNumbers: [{ phoneNumber: "+18005550123" }], useCase: "Appointments", optInWorkflow: "Patients opt in on the booking form.",
      optInWorkflowImageURLs: [{ url: "https://example.com/optin.png" }], additionalInformation: "Clinic reminders only.",
      businessRegistrationNumber: "12-3456789", businessRegistrationType: "EIN", businessRegistrationCountry: "US",
      privacyPolicyURL: "https://example.com/privacy", termsAndConditionURL: "https://example.com/terms", entityType: "PRIVATE_PROFIT",
    });
    expect(fake.calls[0]!.body).not.toHaveProperty("businessAddr2");
    expect(await telnyx.createTollFreeVerification(credentials, { ...submission, contact: null })).toMatchObject({ type: "refused", code: "invalid_reference" });
  });

  it("lists every page and filters by number here, reading a rejection as correctable and never keeping its text", async () => {
    const { telnyx, fake } = provider();
    await telnyx.createTollFreeVerification(credentials, submission);
    await telnyx.createTollFreeVerification(credentials, { ...submission, tollfreeNumber: "+18885550123" });
    fake.verifications[0]!.verificationStatus = "Rejected";
    fake.verifications[0]!.reason = "quotes the business";
    const found = await telnyx.listTollFreeVerifications(credentials, { tollfreeNumber: "+18005550123" });
    expect(found).toEqual([expect.objectContaining({ status: "rejected", editAllowed: true, rejectionCodes: [] })]);
    expect(JSON.stringify(found)).not.toContain("quotes");
    const updated = await telnyx.updateTollFreeVerification(credentials, found[0]!.sid, submission);
    expect(updated).toMatchObject({ type: "succeeded", value: { status: "pending" } });
  });
});
