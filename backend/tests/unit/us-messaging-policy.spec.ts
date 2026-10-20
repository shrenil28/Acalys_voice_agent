import { describe, expect, it } from "vitest";
import { SMS_NOT_IMPLEMENTED, type SmsProviderCapabilities } from "../../src/modules/messaging/sms-capabilities.js";
import type { MessagingEndpointRef } from "../../src/modules/messaging/sms-domain.js";
import type { MessagingComplianceContext } from "../../src/modules/messaging/compliance/compliance-domain.js";
import { deriveConsentState, type ConsentEvent } from "../../src/modules/messaging/compliance/consent-ledger.js";
import { JurisdictionPolicyRegistry } from "../../src/modules/messaging/compliance/jurisdiction-policy.js";
import { defaultPolicyRegistry, MessagingComplianceEngine } from "../../src/modules/messaging/compliance/messaging-compliance.engine.js";
import { complianceError } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { UsMessagingPolicy, usRoute } from "../../src/modules/messaging/compliance/policies/us-messaging-policy.js";
import { requirementInEffect, US_MESSAGING_POLICY_SOURCES, US_REQUIREMENT } from "../../src/modules/messaging/compliance/policies/us-policy-sources.js";
import { a2pUseCaseCompatibility, tollFreeUseCaseCompatibility } from "../../src/modules/messaging/compliance/policies/us-use-cases.js";
import { transitionPath, type RegistrationSnapshot } from "../../src/modules/messaging/compliance/registration-domain.js";
import { validateCampaign, validateTollFree } from "../../src/modules/messaging/compliance/us/us-registration-validation.js";

/**
 * SMS phase 3A: the enforced United States policy. 10DLC and toll-free are separate routes with
 * separate registrations; approval counts only from a verified source, on the sender's own account;
 * a sender must be confirmed in its campaign; grace for senders that predate enforcement covers
 * what is not done yet, never what the provider refused; and rules apply only from their sources'
 * effective dates.
 */

const NOW = new Date("2026-10-03T12:00:00Z");
const CAN_SEND: SmsProviderCapabilities = { ...SMS_NOT_IMPLEMENTED, implemented: true, outbound: true, inbound: true, twoWay: true, evidence: "test" };
const TEN_DLC: MessagingEndpointRef = {
  id: "msep_10dlc", orgId: "org_1", kind: "e164", address: "+14155550199", country: "US", provider: "fakesms",
  providerAccountId: "acct_1", providerResourceId: null, phoneNumberId: "pn_1", senderClass: "long_code", active: true, complianceGrandfatheredAt: null,
};
const TOLL_FREE: MessagingEndpointRef = { ...TEN_DLC, id: "msep_tf", address: "+18005550199", senderClass: "toll_free" };
const NO_CONSENT = deriveConsentState([], { purpose: "unknown", now: NOW });

const reg = (id: string, values: Partial<RegistrationSnapshot>): RegistrationSnapshot => ({
  id, type: "us_a2p_campaign", jurisdiction: "US", status: "approved", source: "provider_api", provider: "fakesms", expiresAt: null,
  providerAccountId: "acct_1", parentId: null, assignment: null, useCases: [], coversAddress: null, ...values,
});
const brand = (values: Partial<RegistrationSnapshot> = {}) => reg("mreg_brand", { type: "us_a2p_brand", ...values });
const campaign = (values: Partial<RegistrationSnapshot> = {}) =>
  reg("mreg_campaign", { parentId: "mreg_brand", assignment: "confirmed", useCases: ["MIXED"], ...values });
const tfv = (values: Partial<RegistrationSnapshot> = {}) =>
  reg("mreg_tfv", { type: "us_toll_free", coversAddress: TOLL_FREE.address, useCases: ["ACCOUNT_NOTIFICATIONS"], ...values });

function context(values: Partial<MessagingComplianceContext> = {}): MessagingComplianceContext {
  const endpoint = values.endpoint ?? TEN_DLC;
  return {
    organizationId: "org_1", recipient: "+14155550100", endpoint, provider: endpoint.provider, senderClass: endpoint.senderClass,
    destinationCountry: "US", senderCountry: "US", purpose: "unknown", content: { body: "Your order shipped.", template: null }, consentEvents: [], jurisdictionFacts: {}, transportPreflight: false, capabilities: CAN_SEND,
    consent: NO_CONSENT, registrations: [], stage: "admission", now: NOW, ...values,
  };
}

const engine = new MessagingComplianceEngine(defaultPolicyRegistry());
const decide = async (values: Partial<MessagingComplianceContext>) => {
  const decision = await engine.evaluateOutbound(context(values));
  return { code: decision.code, reasons: decision.reasons.map((reason) => reason.code), policy: decision.policy.id };
};

describe("US routes", () => {
  it("classifies by the sender's class and country and the recipient's country, never the provider", () => {
    expect(usRoute(TEN_DLC, "US", "US")).toBe("10dlc");
    expect(usRoute({ ...TEN_DLC, senderClass: "10dlc" }, "US", "US")).toBe("10dlc");
    expect(usRoute(TEN_DLC, "US", "GB")).toBe("not_applicable");
    expect(usRoute(TOLL_FREE, "US", "US")).toBe("toll_free");
    expect(usRoute(TOLL_FREE, "US", "CA")).toBe("toll_free");
    expect(usRoute(TOLL_FREE, "US", "GB")).toBe("not_applicable");
    // A toll-free number is never 10DLC, whatever the endpoint row says its class is.
    expect(usRoute({ ...TOLL_FREE, senderClass: "long_code" }, "US", "US")).toBe("toll_free");
    expect(usRoute({ ...TEN_DLC, senderClass: "unknown" }, "US", "US")).toBe("unknown_sender_class");
  });
});

describe("the enforced US policy", () => {
  const cases: Array<[string, Partial<MessagingComplianceContext>, string, string[]]> = [
    ["10DLC with no brand or campaign", {}, "REGISTRATION_REQUIRED", ["us_a2p_campaign_missing"]],
    ["10DLC whose brand is pending", { registrations: [brand({ status: "pending" }), campaign()] }, "REGISTRATION_PENDING", ["registration_pending"]],
    ["10DLC whose brand is approved but has no campaign", { registrations: [brand()] }, "REGISTRATION_REQUIRED", ["us_a2p_campaign_missing"]],
    ["10DLC whose campaign is pending", { registrations: [brand(), campaign({ status: "pending" })] }, "REGISTRATION_PENDING", ["registration_pending"]],
    ["10DLC whose campaign is rejected", { registrations: [brand(), campaign({ status: "rejected" })] }, "REGISTRATION_REJECTED", ["registration_rejected"]],
    ["10DLC whose campaign is suspended", { registrations: [brand(), campaign({ status: "suspended" })] }, "REGISTRATION_SUSPENDED", ["registration_suspended"]],
    ["10DLC approved but the sender is not attached", { registrations: [brand(), campaign({ assignment: "unverified" })] }, "POLICY_ACTION_REQUIRED", ["us_a2p_endpoint_assignment_pending"]],
    ["10DLC approved but the sender was removed from the service", { registrations: [brand(), campaign({ assignment: "removed" })] }, "POLICY_ACTION_REQUIRED", ["us_a2p_endpoint_assignment_removed"]],
    ["10DLC approved and attached", { registrations: [brand(), campaign()] }, "ALLOW", ["us_route_ready", "us_purpose_unverified"]],
    ["10DLC whose campaign approval only the customer claims", { registrations: [brand(), campaign({ source: "external_portal" })] }, "REGISTRATION_PENDING", ["registration_unverified"]],
    ["10DLC on another provider account's campaign", { registrations: [brand(), campaign({ providerAccountId: "acct_2" })] }, "REGISTRATION_REQUIRED", ["us_registration_account_mismatch"]],
    ["10DLC on another account's brand", { registrations: [brand({ providerAccountId: "acct_2" }), campaign()] }, "REGISTRATION_REQUIRED", ["us_registration_account_mismatch"]],
    ["10DLC on another provider's campaign", { registrations: [brand(), campaign({ provider: "other" })] }, "REGISTRATION_REQUIRED", ["us_registration_account_mismatch"]],
    ["10DLC whose campaign hangs from no brand", { registrations: [campaign({ parentId: null })] }, "REGISTRATION_REQUIRED", ["us_a2p_brand_missing"]],
    ["10DLC with only a toll-free verification", { registrations: [tfv({ coversAddress: TEN_DLC.address })] }, "REGISTRATION_REQUIRED", ["us_a2p_campaign_missing"]],
    ["toll-free with no verification", { endpoint: TOLL_FREE }, "REGISTRATION_REQUIRED", ["us_tfv_missing"]],
    ["toll-free whose verification is pending", { endpoint: TOLL_FREE, registrations: [tfv({ status: "submitted" })] }, "REGISTRATION_PENDING", ["registration_pending"]],
    ["toll-free whose verification is rejected", { endpoint: TOLL_FREE, registrations: [tfv({ status: "rejected" })] }, "REGISTRATION_REJECTED", ["registration_rejected"]],
    ["toll-free approved", { endpoint: TOLL_FREE, registrations: [tfv()] }, "ALLOW", ["us_route_ready", "us_purpose_unverified"]],
    ["toll-free with only an A2P campaign", { endpoint: TOLL_FREE, registrations: [brand(), campaign()] }, "REGISTRATION_REQUIRED", ["us_tfv_missing"]],
    ["toll-free with another number's verification", { endpoint: TOLL_FREE, registrations: [tfv({ coversAddress: "+18885550100" })] }, "REGISTRATION_REQUIRED", ["us_tfv_number_mismatch"]],
    ["toll-free to Canada still needs its verification", { endpoint: TOLL_FREE, destinationCountry: "CA" }, "REGISTRATION_REQUIRED", ["us_tfv_missing"]],
    ["a US sender of unknown class", { endpoint: { ...TEN_DLC, senderClass: "unknown" } }, "POLICY_ACTION_REQUIRED", ["us_sender_class_unknown"]],
    ["a short code (no transport)", { capabilities: SMS_NOT_IMPLEMENTED, endpoint: { ...TEN_DLC, kind: "short_code", address: "12345", senderClass: "short_code" } }, "ENDPOINT_NOT_ELIGIBLE", ["endpoint_outbound_unsupported"]],
    // The recipient's country decides first (the default policy here); the US policy finds nothing of its own to require.
    ["a US long code texting abroad", { destinationCountry: "GB" }, "ALLOW", ["legacy_policy"]],
  ];

  it.each(cases)("%s", async (_name, values, code, reasons) => {
    expect(await decide(values)).toMatchObject({ code, reasons });
  });

  it("decides US routes under the US policy and names it", async () => {
    expect((await decide({}))).toMatchObject({ policy: "us-sms" });
    const decision = await engine.evaluateOutbound(context({}));
    expect(decision.policiesEvaluated).toEqual(["acalys-platform@2026-10-03", "us-sms@2026-10-03.1"]);
    expect(complianceError(decision, "mcd_1")).toMatchObject({ statusCode: 409, code: "SMS_REGISTRATION_REQUIRED", details: { requirement: "US_A2P_CAMPAIGN_REQUIRED", policyId: "us-sms" } });
    const pending = await engine.evaluateOutbound(context({ registrations: [brand(), campaign({ status: "pending" })] }));
    expect(complianceError(pending, null).details).toMatchObject({ requirement: "US_A2P_CAMPAIGN_PENDING" });
    const brandPending = await engine.evaluateOutbound(context({ registrations: [brand({ status: "submitted" }), campaign()] }));
    expect(complianceError(brandPending, null).details).toMatchObject({ requirement: "US_A2P_BRAND_PENDING" });
    const tfvRejected = await engine.evaluateOutbound(context({ endpoint: TOLL_FREE, registrations: [tfv({ status: "rejected" })] }));
    expect(complianceError(tfvRejected, null).details).toMatchObject({ requirement: "US_TFV_REJECTED" });
  });

  it("puts suppression first: a recipient who said STOP is refused whatever is registered", async () => {
    const stop = deriveConsentState([event("revoked")], { now: NOW });
    expect(await decide({ consent: stop, registrations: [brand(), campaign()] })).toMatchObject({ code: "RECIPIENT_SUPPRESSED", policy: "acalys-platform" });
  });
});

let sequence = 0;
function event(kind: ConsentEvent["kind"], values: Partial<ConsentEvent> = {}): ConsentEvent {
  const at = new Date(NOW.getTime() - 60_000 + sequence++);
  return {
    id: `mcev_${sequence}`, orgId: "org_1", recipient: "+14155550100", channel: "sms", purpose: null, kind, source: "inbound_keyword",
    actorType: "recipient", actorId: null, endpointId: null, campaignId: null, sourceMessageId: null, keyword: null, evidenceType: null,
    evidenceReference: null, disclosureVersion: null, supersedesEventId: null, occurredAt: at, effectiveAt: at, expiresAt: null, recordedAt: at,
    metadata: {}, ...values,
  };
}

describe("US purpose and consent", () => {
  const ready = { registrations: [brand(), campaign({ useCases: ["2FA"] })] };

  it("refuses a purpose the registered use case does not cover, and never reinterprets an unknown one", async () => {
    expect(await decide({ ...ready, purpose: "otp" })).toMatchObject({ code: "ALLOW", reasons: ["us_route_ready"] });
    expect(await decide({ ...ready, purpose: "transactional" })).toMatchObject({ code: "PURPOSE_UNSUPPORTED", reasons: ["us_use_case_incompatible"] });
    expect(await decide({ ...ready, purpose: "unknown" })).toMatchObject({ code: "ALLOW", reasons: ["us_route_ready", "us_purpose_unverified"] });
    expect(await decide({ registrations: [brand(), campaign({ useCases: ["SOMETHING_NEW"] })], purpose: "otp" }))
      .toMatchObject({ code: "POLICY_ACTION_REQUIRED", reasons: ["us_use_case_unmapped"] });
  });

  it("needs a recorded grant for marketing to US recipients, and START is not one", async () => {
    const marketing = { registrations: [brand(), campaign({ useCases: ["MARKETING"] })], purpose: "marketing" as const };
    expect(await decide(marketing)).toMatchObject({ code: "CONSENT_UNKNOWN", reasons: ["us_marketing_consent_required"] });
    const resubscribed = deriveConsentState([event("revoked"), event("resubscribed")], { purpose: "marketing", now: NOW });
    expect(await decide({ ...marketing, consent: resubscribed })).toMatchObject({ code: "CONSENT_REQUIRED" });
    const granted = deriveConsentState([event("granted", { purpose: "marketing", source: "web_form", actorType: "organization_user", evidenceType: "web_form", evidenceReference: "f1" })], { purpose: "marketing", now: NOW });
    expect(await decide({ ...marketing, consent: granted })).toMatchObject({ code: "ALLOW" });
    // Informational purposes are not gated on a grant.
    expect(await decide({ registrations: [brand(), campaign({ useCases: ["ACCOUNT_NOTIFICATION"] })], purpose: "transactional" })).toMatchObject({ code: "ALLOW" });
  });

  it("keeps a revocation to its purpose: revoke-all is not in effect today", async () => {
    // Pinned to the sources: if this flips, a new policy version is needed, not an edit.
    expect(requirementInEffect(US_REQUIREMENT.revokeAllUnrelated, NOW)).toBe(false);
    expect(requirementInEffect(US_REQUIREMENT.revokeAllUnrelated, new Date("2027-02-01T00:00:00Z"))).toBe(false);
    const marketingRevoked = [event("revoked", { purpose: "marketing", source: "dashboard", actorType: "organization_user" })];
    const ready2 = { registrations: [brand(), campaign({ useCases: ["MIXED"] })] };
    expect(await decide({ ...ready2, purpose: "transactional", consent: deriveConsentState(marketingRevoked, { purpose: "transactional", now: NOW }) }))
      .toMatchObject({ code: "ALLOW" });
    expect(await decide({ ...ready2, purpose: "marketing", consent: deriveConsentState(marketingRevoked, { purpose: "marketing", now: NOW }) }))
      .toMatchObject({ code: "RECIPIENT_SUPPRESSED", reasons: ["recipient_revoked_purpose"] });
    const revokeAll = US_MESSAGING_POLICY_SOURCES.find((source) => source.requirementIds.includes(US_REQUIREMENT.revokeAllUnrelated) && source.id.includes("delay"))!;
    expect(revokeAll).toMatchObject({ status: "uncertain", effectiveFrom: new Date("2027-01-31T00:00:00Z") });
  });

  it("cites only sources in effect, and dates the URL rules by submission", () => {
    expect(requirementInEffect(US_REQUIREMENT.a2pCampaignPolicyUrls, new Date("2026-06-29T00:00:00Z"))).toBe(false);
    expect(requirementInEffect(US_REQUIREMENT.a2pCampaignPolicyUrls, new Date("2026-06-30T00:00:00Z"))).toBe(true);
    expect(requirementInEffect(US_REQUIREMENT.tollFreePolicyUrls, new Date("2026-09-14T23:59:59Z"))).toBe(false);
    expect(requirementInEffect(US_REQUIREMENT.tollFreePolicyUrls, new Date("2026-09-15T00:00:00Z"))).toBe(true);
    // The order adopted 2026-09-30 is not published: never in effect yet.
    expect(US_MESSAGING_POLICY_SOURCES.find((source) => source.id === "fcc.revocation.order_2026_09_30")).toMatchObject({ status: "future", effectiveFrom: null });
  });
});

describe("senders that existed before enforcement", () => {
  const grandfathered = { ...TEN_DLC, complianceGrandfatheredAt: new Date("2026-10-01T00:00:00Z") };
  const graceEngine = (until: Date | null) => new MessagingComplianceEngine(new JurisdictionPolicyRegistry([
    defaultPolicyRegistry().resolve("*", NOW)!, new UsMessagingPolicy({ grandfatheredUntil: until }),
  ]));

  it("may send unregistered inside the grace period, every decision saying what is missing", async () => {
    const decision = await graceEngine(null).evaluateOutbound(context({ endpoint: grandfathered }));
    expect(decision).toMatchObject({ code: "ALLOW", reasons: [{ code: "us_registration_grace" }, { code: "us_a2p_campaign_missing" }] });
    const pending = await graceEngine(new Date("2026-12-31T00:00:00Z")).evaluateOutbound(context({ endpoint: grandfathered, registrations: [brand(), campaign({ status: "pending" })] }));
    expect(pending.code).toBe("ALLOW");
  });

  it("is enforced after the grace date, and never graced for what the provider refused", async () => {
    expect((await graceEngine(new Date("2026-10-02T00:00:00Z")).evaluateOutbound(context({ endpoint: grandfathered }))).code).toBe("REGISTRATION_REQUIRED");
    expect((await graceEngine(null).evaluateOutbound(context({ endpoint: grandfathered, registrations: [brand(), campaign({ status: "rejected" })] }))).code).toBe("REGISTRATION_REJECTED");
    expect((await graceEngine(null).evaluateOutbound(context({ endpoint: grandfathered, registrations: [brand(), campaign({ status: "suspended" })] }))).code).toBe("REGISTRATION_SUSPENDED");
    // A sender created since enforcement has no grace at all.
    expect((await graceEngine(null).evaluateOutbound(context({}))).code).toBe("REGISTRATION_REQUIRED");
  });
});

describe("US policy versions", () => {
  it("selects the enforced version by evaluation time, never the superseded skeleton", () => {
    const registry = defaultPolicyRegistry();
    expect(registry.resolve("US", NOW)!.metadata).toMatchObject({ id: "us-sms", version: "2026-10-03.1" });
    // Before the enforced version took effect, the default applied (the skeleton is superseded).
    expect(registry.resolve("US", new Date("2026-10-02T00:00:00Z"))!.metadata.id).toBe("default-sms");
  });
});

describe("use-case compatibility", () => {
  it("maps purposes to A2P use cases and toll-free categories, and never guesses an unknown code", () => {
    expect(a2pUseCaseCompatibility("otp", "2FA")).toBe("compatible");
    expect(a2pUseCaseCompatibility("marketing", "2FA")).toBe("incompatible");
    expect(a2pUseCaseCompatibility("marketing", "MIXED")).toBe("compatible");
    expect(a2pUseCaseCompatibility("unknown", "2FA")).toBe("unknown");
    expect(a2pUseCaseCompatibility("otp", "UNSPECIFIED")).toBe("needs_configuration");
    expect(tollFreeUseCaseCompatibility("transactional", ["DELIVERY_NOTIFICATIONS"])).toBe("compatible");
    expect(tollFreeUseCaseCompatibility("marketing", ["DELIVERY_NOTIFICATIONS"])).toBe("incompatible");
    expect(tollFreeUseCaseCompatibility("marketing", ["DELIVERY_NOTIFICATIONS", "MARKETING"])).toBe("compatible");
  });
});

describe("submission validation", () => {
  const complete = {
    useCase: "ACCOUNT_NOTIFICATION", description: "Appointment reminders and changes for patients of Example Clinic.",
    messageFlow: "Patients opt in by ticking the SMS box on the booking form at example.com/book.",
    messageSamples: ["Example Clinic: your appointment is tomorrow at 3pm. Reply STOP to opt out.", "Example Clinic: your appointment was moved to Friday 10am."],
    hasEmbeddedLinks: false, hasEmbeddedPhone: false, optInMessage: null, optOutMessage: null, helpMessage: null,
    optInKeywords: [], optOutKeywords: [], helpKeywords: [],
    privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
  };

  it("requires the privacy and terms URLs for campaigns submitted from 2026-06-30", () => {
    expect(validateCampaign(complete, NOW)).toEqual([]);
    expect(validateCampaign({ ...complete, privacyPolicyUrl: null }, NOW)).toEqual([{ field: "privacyPolicyUrl", code: "required" }]);
    expect(validateCampaign({ ...complete, termsAndConditionsUrl: null }, NOW)).toEqual([{ field: "termsAndConditionsUrl", code: "required" }]);
    expect(validateCampaign({ ...complete, privacyPolicyUrl: null, termsAndConditionsUrl: null }, new Date("2026-06-01T00:00:00Z"))).toEqual([]);
  });

  it("refuses unsafe URLs and malformed content without fetching anything", () => {
    for (const bad of ["http://example.com/p", "https://localhost/p", "https://127.0.0.1/p", "https://10.0.0.5/p", "https://169.254.169.254/latest", "javascript:alert(1)", "ftp://example.com/p"]) {
      expect(validateCampaign({ ...complete, privacyPolicyUrl: bad }, NOW), bad).toContainEqual({ field: "privacyPolicyUrl", code: "public_https_url_required" });
    }
    expect(validateCampaign({ ...complete, messageSamples: ["too short"] }, NOW)).toEqual(expect.arrayContaining([
      { field: "messageSamples", code: "two_to_five_required" }, { field: "messageSamples.0", code: "length_20_1024" },
    ]));
    expect(validateCampaign({ ...complete, description: "short" }, NOW)).toContainEqual({ field: "description", code: "length_40_4096" });
  });

  const tollFree = {
    customerProfileSid: "BU00000000000000000000000000000001", businessName: "Example Clinic", businessWebsite: "https://example.com",
    notificationEmail: "ops@example.com", businessType: "PRIVATE_PROFIT", businessRegistrationNumber: "12-3456789",
    businessRegistrationAuthority: "EIN", businessRegistrationCountry: "US", useCaseCategories: ["ACCOUNT_NOTIFICATIONS"],
    useCaseSummary: "Appointment reminders.", productionMessageSample: "Your appointment is tomorrow at 3pm.", optInType: "WEB_FORM",
    optInImageUrls: ["https://example.com/optin.png"], messageVolume: "1,000",
    privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
  };

  it("requires the separate privacy and terms URLs for toll-free submissions from 2026-09-15", () => {
    expect(validateTollFree(tollFree, NOW)).toEqual([]);
    expect(validateTollFree({ ...tollFree, termsAndConditionsUrl: null }, NOW)).toEqual([{ field: "termsAndConditionsUrl", code: "required" }]);
    expect(validateTollFree({ ...tollFree, privacyPolicyUrl: null, termsAndConditionsUrl: null }, new Date("2026-09-01T00:00:00Z"))).toEqual([]);
    expect(validateTollFree({ ...tollFree, businessRegistrationNumber: null }, NOW)).toContainEqual({ field: "businessRegistrationNumber", code: "required" });
    expect(validateTollFree({ ...tollFree, businessType: "SOLE_PROPRIETOR", businessRegistrationNumber: null, businessRegistrationAuthority: null, businessRegistrationCountry: null }, NOW)).toEqual([]);
  });
});

describe("provider status through the lifecycle", () => {
  it("walks one allowed step at a time, and never revives what is final", () => {
    expect(transitionPath("draft", "approved")).toEqual(["submitted", "approved"]);
    expect(transitionPath("submitted", "pending")).toEqual(["pending"]);
    expect(transitionPath("rejected", "approved")).toEqual(["submitted", "approved"]);
    expect(transitionPath("approved", "suspended")).toEqual(["suspended"]);
    expect(transitionPath("approved", "approved")).toEqual([]);
    expect(transitionPath("expired", "approved")).toBeNull();
    expect(transitionPath("cancelled", "pending")).toBeNull();
  });
});
