import { describe, expect, it } from "vitest";
import { SMS_NOT_IMPLEMENTED, type SmsProviderCapabilities } from "../../src/modules/messaging/sms-capabilities.js";
import type { MessagingEndpointRef } from "../../src/modules/messaging/sms-domain.js";
import { smsSegments } from "../../src/modules/messaging/sms-encoding.js";
import type { MessagingComplianceContext } from "../../src/modules/messaging/compliance/compliance-domain.js";
import { deriveConsentState, type ConsentEvent } from "../../src/modules/messaging/compliance/consent-ledger.js";
import {
  categoryCompatibility, linkAllowed, measureTemplate, normalizeCallbackNumber, normalizeLink, renderTemplate, validateTemplateStructure,
  validateVariable, type IndiaAllowedResource, type IndiaTemplateDefinition, type IndiaTemplateVariable,
} from "../../src/modules/messaging/compliance/india/india-template.js";
import type { IndiaSendFacts } from "../../src/modules/messaging/compliance/india/india-send-facts.js";
import { defaultPolicyRegistry, MessagingComplianceEngine } from "../../src/modules/messaging/compliance/messaging-compliance.engine.js";
import { complianceError } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import {
  INDIA_CONSENT_EVIDENCE_TYPE, INDIA_DELIVERY_PROVIDER_REQUIRED, IndiaMessagingPolicy,
} from "../../src/modules/messaging/compliance/policies/india-messaging-policy.js";
import {
  activeIndiaSources, INDIA_MESSAGING_POLICY_SOURCES, INDIA_REQUIREMENT, indiaRequirementInEffect,
} from "../../src/modules/messaging/compliance/policies/india-policy-sources.js";
import type { RegistrationSnapshot } from "../../src/modules/messaging/compliance/registration-domain.js";

/**
 * SMS phase 4A: India's domestic route as typed facts, judged by a versioned, sourced, provider-
 * neutral policy. Templates are structure; values are validated against pre-tagged slots before
 * rendering; future rules stay inactive; and an allowed send is still refused for the missing
 * transport rather than delivered by anyone else.
 */

const NOW = new Date("2026-10-06T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

// ---------------------------------------------------------------------------------------------
// Sources and effective dates
// ---------------------------------------------------------------------------------------------

describe("India source ledger", () => {
  it("keeps the undated phase 4A entry for the Third Amendment, never active, beside the dated stages that supersede it", () => {
    const third = INDIA_MESSAGING_POLICY_SOURCES.find((source) => source.id === "trai.tcccpr.third_amendment_2026")!;
    expect(third).toMatchObject({ status: "future", effectiveFrom: null, gazetteDate: null });
    const stages = INDIA_MESSAGING_POLICY_SOURCES.filter((source) => source.id.startsWith("trai.tcccpr.third_amendment_2026."));
    expect(stages.map((source) => [source.id, source.effectiveFrom?.toISOString(), source.applicability])).toEqual([
      ["trai.tcccpr.third_amendment_2026.stage_30_days", "2026-10-28T18:30:00.000Z", "sms"],
      ["trai.tcccpr.third_amendment_2026.stage_60_days", "2026-11-27T18:30:00.000Z", "sms"],
      ["trai.tcccpr.third_amendment_2026.stage_60_days.voice", "2026-11-27T18:30:00.000Z", "voice"],
      ["trai.tcccpr.third_amendment_2026.annexure_90_days", "2026-12-27T18:30:00.000Z", "sms"],
    ]);
    for (const stage of stages) expect(stage.gazetteDate?.toISOString(), stage.id).toBe("2026-09-28T00:00:00.000Z");
  });

  // 00:00 IST is 18:30 UTC the day before; each boundary is checked a minute either side.
  const IST = (local: string) => new Date(`${local}:00+05:30`);
  it.each([
    [INDIA_REQUIREMENT.promotionalOnlyPreferenceBlock, "2026-10-28T23:59", "2026-10-29T00:00"],
    [INDIA_REQUIREMENT.serviceExplicitRenewal, "2026-10-28T23:59", "2026-10-29T00:00"],
    [INDIA_REQUIREMENT.legacyConsentRegistration, "2026-10-28T23:59", "2026-10-29T00:00"],
    [INDIA_REQUIREMENT.headerTemplateMisuseSuspension, "2026-11-27T23:59", "2026-11-28T00:00"],
    [INDIA_REQUIREMENT.wrongCategorySuspension, "2026-12-27T23:59", "2026-12-28T00:00"],
  ])("%s commences at 00:00 IST on its stage's day, not a minute before", (requirement, before, from) => {
    expect(indiaRequirementInEffect(requirement, IST(before))).toBe(false);
    expect(indiaRequirementInEffect(requirement, IST(from))).toBe(true);
  });

  it("never applies the A2P voice-call declaration (regulation 4) to SMS, before or after it commences", () => {
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.a2pCallDeclaration, IST("2027-01-01T00:00"))).toBe(false);
  });

  it("never applies a voice-only rule to SMS", () => {
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.commercialVoiceNumberingSeries, new Date("2030-01-01T00:00:00Z"))).toBe(false);
    expect(INDIA_MESSAGING_POLICY_SOURCES.find((source) => source.requirementIds.includes(INDIA_REQUIREMENT.commercialVoiceNumberingSeries))!.applicability).toBe("voice");
  });

  it("applies the 2025 amendment and the pre-tagging Direction only from their own dates", () => {
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.telemarketerChainLimit, NOW)).toBe(true);
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.telemarketerChainLimit, new Date("2025-03-01T00:00:00Z"))).toBe(false);
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.variableTagValidation, NOW)).toBe(true);
    expect(indiaRequirementInEffect(INDIA_REQUIREMENT.variableTagValidation, new Date("2026-01-01T00:00:00Z"))).toBe(false);
    expect(activeIndiaSources(INDIA_REQUIREMENT.registeredHeader, NOW).map((source) => source.id)).toEqual(["trai.tcccpr.2018"]);
  });

  it("every source is dated, verified and cited; every requirement has a source", () => {
    for (const source of INDIA_MESSAGING_POLICY_SOURCES) {
      expect(source.sourceUrl, source.id).toMatch(/^https:\/\/(www\.)?trai\.gov\.in\//);
      // Phase 4A's entries as verified then; the Third Amendment's stages as verified for phase 4B.
      expect(source.verifiedAt.toISOString()).toBe(source.id.startsWith("trai.tcccpr.third_amendment_2026.") ? "2026-10-21T00:00:00.000Z" : "2026-10-05T00:00:00.000Z");
      if (source.status === "future") expect(source.effectiveFrom, source.id).toBeNull();
    }
    const cited = new Set(INDIA_MESSAGING_POLICY_SOURCES.flatMap((source) => source.requirementIds));
    for (const requirement of Object.values(INDIA_REQUIREMENT)) expect(cited.has(requirement), requirement).toBe(true);
  });

  it("ships each India version beside the last, never editing one; the registry selects by evaluation time", () => {
    const shipped = defaultPolicyRegistry().list().filter((policy) => policy.metadata.jurisdiction === "IN");
    expect(shipped.map((policy) => `${policy.metadata.id}@${policy.metadata.version}:${policy.metadata.lifecycle}`).sort()).toEqual([
      "in-sms-base@2026-10-03.skeleton:superseded", "in-sms@2026-10-05.1:active", "in-sms@2026-10-21.1:active", "in-sms@2026-10-29.1:active",
    ]);
    expect(defaultPolicyRegistry().resolve("IN", new Date("2026-10-04T12:00:00Z"))?.metadata.id).toBe("default-sms");
  });

  it.each([
    ["2026-10-20T23:59", "2026-10-05.1"],
    ["2026-10-21T00:00", "2026-10-21.1"],
    ["2026-10-28T23:59", "2026-10-21.1"],
    ["2026-10-29T00:00", "2026-10-29.1"],
    // The second stage and the Annexure change no SMS rule Acalys applies: no new version.
    ["2026-11-27T23:59", "2026-10-29.1"],
    ["2026-11-28T00:00", "2026-10-29.1"],
    ["2026-12-27T23:59", "2026-10-29.1"],
    ["2026-12-28T00:00", "2026-10-29.1"],
  ])("at %s IST the India policy in effect is %s", (local, version) => {
    expect(defaultPolicyRegistry().resolve("IN", IST(local))?.metadata.version).toBe(version);
  });

  it("cites the Third Amendment's first stage only from the version that starts with it", () => {
    const cites = (version: string) => defaultPolicyRegistry().list().find((policy) => policy.metadata.version === version)!
      .metadata.sourceReferences.map((source) => source.title);
    expect(cites("2026-10-21.1").some((title) => title.includes("Third Amendment"))).toBe(false);
    expect(cites("2026-10-29.1").some((title) => title.includes("Third Amendment") && title.includes("every provision except"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Template structure
// ---------------------------------------------------------------------------------------------

const variable = (key: string, tag: IndiaTemplateVariable["tag"], maxLength = tag === "alphanumeric" ? 40 : 30): IndiaTemplateVariable => ({ key, tag, maxLength });
const definition = (segments: IndiaTemplateDefinition["ast"]["segments"], variables: IndiaTemplateVariable[], exceptionReference: string | null = null): IndiaTemplateDefinition =>
  ({ ast: { segments }, variables, exceptionReference });
const fixed = (value: string) => ({ type: "fixed" as const, value });
const slot = (key: string) => ({ type: "variable" as const, key });
const codes = (problems: readonly { code: string }[]) => problems.map((problem) => problem.code);

describe("India template structure", () => {
  const order = definition([fixed("Dear "), slot("name"), fixed(", your order "), slot("order"), fixed(" has shipped. Track: "), slot("link")],
    [variable("name", "alphanumeric"), variable("order", "numeric"), variable("link", "url")]);

  it("accepts up to three pre-tagged, non-contiguous variables and measures it from structure", () => {
    expect(validateTemplateStructure(order)).toEqual([]);
    expect(measureTemplate(order)).toMatchObject({
      canonicalBody: "Dear {#alphanumeric#}, your order {#numeric#} has shipped. Track: {#url#}", variableCount: 3, variableCapacity: 100,
    });
  });

  it("refuses more than three variables without the recorded exception, and below thirty percent fixed content even with it", () => {
    const four = definition([fixed("A "), slot("a"), fixed(" B "), slot("b"), fixed(" C "), slot("c"), fixed(" D "), slot("d")],
      ["a", "b", "c", "d"].map((key) => variable(key, "numeric")));
    expect(codes(validateTemplateStructure(four))).toEqual(expect.arrayContaining(["more_than_three_variables_needs_exception", "fixed_content_below_thirty_percent"]));
    const justified = definition([fixed("Your appointment with the clinic is confirmed for date "), slot("a"), fixed(" at time "), slot("b"), fixed(" in room "), slot("c"), fixed(" with doctor "), slot("d"), fixed(".")],
      ["a", "b", "c", "d"].map((key) => variable(key, "numeric", 10)), "AP-JUST-1");
    expect(validateTemplateStructure(justified)).toEqual([]);
  });

  it("treats slots apart only by spacing or punctuation as contiguous: exception required, and of one tag", () => {
    const contiguous = definition([fixed("Code "), slot("a"), fixed(", "), slot("b"), fixed(" expires soon")], [variable("a", "numeric"), variable("b", "alphanumeric")]);
    expect(codes(validateTemplateStructure(contiguous))).toContain("contiguous_variables_need_exception");
    const justified = { ...contiguous, exceptionReference: "AP-1" };
    expect(codes(validateTemplateStructure(justified))).toContain("contiguous_variables_must_share_tag");
  });

  it("refuses undeclared, unused, repeated and over-long slots, and a template of variables alone", () => {
    expect(codes(validateTemplateStructure(definition([fixed("Hi "), slot("x")], [])))).toContain("variable_not_declared");
    expect(codes(validateTemplateStructure(definition([fixed("Hi")], [variable("x", "numeric")])))).toContain("variable_not_in_template");
    expect(codes(validateTemplateStructure(definition([fixed("Hi "), slot("x"), fixed(" and "), slot("x")], [variable("x", "numeric")])))).toContain("variable_used_twice");
    expect(codes(validateTemplateStructure(definition([fixed("Hi "), slot("x")], [variable("x", "numeric", 31)])))).toContain("variable_longer_than_standard_needs_exception");
    expect(codes(validateTemplateStructure(definition([slot("x")], [variable("x", "numeric")])))).toContain("fixed_content_required");
  });
});

// ---------------------------------------------------------------------------------------------
// Variables and rendering
// ---------------------------------------------------------------------------------------------

const RESOURCES: IndiaAllowedResource[] = [
  { kind: "url_domain", normalizedValue: "shop.example.in" },
  { kind: "url", normalizedValue: "https://track.example.com/p" },
  { kind: "ott_link", normalizedValue: "https://wa.me/919876543210" },
  { kind: "callback_number", normalizedValue: "18001234567" },
];

describe("India template variables", () => {
  const cases: Array<[string, IndiaTemplateVariable["tag"], unknown, string | null]> = [
    ["a name", "alphanumeric", "Priya Sharma", null],
    ["a Devanagari name", "alphanumeric", "प्रिया", null],
    ["a URL in a name slot", "alphanumeric", "https://evil.example", "variable_type_mismatch"],
    ["a domain in a name slot", "alphanumeric", "visit evil.com", "variable_type_mismatch"],
    ["an address in a name slot", "alphanumeric", "me@evil.com", "variable_type_mismatch"],
    ["a control character", "alphanumeric", "Priya\u0007", "variable_control_characters"],
    ["a line separator", "alphanumeric", "Priya Call now", "variable_control_characters"],
    ["an invisible format character", "alphanumeric", "Pr​iya", "variable_control_characters"],
    ["an OTP", "numeric", "482913", null],
    ["an OTP as a number", "numeric", 482913, null],
    ["letters in a numeric slot", "numeric", "48A913", "variable_type_mismatch"],
    ["a negative amount", "numeric", -5, "variable_type_mismatch"],
    ["a fractional number", "numeric", 1.5, "variable_type_mismatch"],
    ["an object", "numeric", { value: 1 }, "variable_type_mismatch"],
    ["an empty value", "alphanumeric", "", "variable_empty"],
    ["too long", "numeric", "1".repeat(31), "variable_too_long"],
    ["a whitelisted domain", "url", "https://shop.example.in/orders/42", null],
    ["a whitelisted exact URL", "url", "https://track.example.com/p", null],
    ["an unlisted link", "url", "https://evil.example/x", "resource_not_whitelisted"],
    ["a lookalike subdomain", "url", "https://shop.example.in.evil.com/x", "resource_not_whitelisted"],
    ["a lookalike suffix", "url", "https://evilshop.example.in/x", "resource_not_whitelisted"],
    ["a real subdomain", "url", "https://m.shop.example.in/x", null],
    ["credentials in a link", "url", "https://user:pw@shop.example.in/", "variable_type_mismatch"],
    ["a non-canonical link", "url", "HTTPS://SHOP.example.in/", "variable_type_mismatch"],
    ["a javascript link", "url", "javascript:alert(1)", "variable_type_mismatch"],
    ["a whitelisted OTT link", "urlott", "https://wa.me/919876543210", null],
    ["a web link in an OTT slot", "urlott", "https://shop.example.in/", "resource_not_whitelisted"],
    ["a whitelisted callback number", "cbn", "+91 1800 123 4567", null],
    ["an unlisted callback number", "cbn", "+919999999999", "resource_not_whitelisted"],
    ["an email", "email", "help@example.in", null],
    ["not an email", "email", "help at example", "variable_type_mismatch"],
  ];
  it.each(cases)("%s", (_name, tag, value, expected) => {
    expect(validateVariable(variable("v", tag, tag === "alphanumeric" ? 40 : tag === "url" || tag === "urlott" ? 60 : 30), value, RESOURCES)).toBe(expected);
  });

  it("normalizes links and numbers only for comparison", () => {
    expect(normalizeLink("https://Shop.Example.in/a#frag")).toBe("https://shop.example.in/a");
    expect(normalizeLink("ftp://shop.example.in/")).toBeNull();
    expect(normalizeCallbackNumber("+91-1800-123-4567")).toBe("18001234567");
    expect(linkAllowed("https://shop.example.in/x", ["url_domain"], RESOURCES)).toBe(true);
  });

  const template = definition([fixed("Dear "), slot("name"), fixed(", OTP "), slot("otp"), fixed(" — do not share.")],
    [variable("name", "alphanumeric"), variable("otp", "numeric", 8)]);

  it("renders the fixed text exactly as registered, values only in their slots", () => {
    expect(renderTemplate(template, { name: "Priya", otp: "482913" }, RESOURCES)).toEqual({ ok: true, body: "Dear Priya, OTP 482913 — do not share.", problems: [] });
  });

  it("refuses missing, unknown and invalid values together, naming slots, never values", () => {
    const result = renderTemplate(template, { name: "https://evil.example", extra: "x" }, RESOURCES);
    expect(result.ok).toBe(false);
    expect(result.body).toBeNull();
    expect(result.problems).toEqual(expect.arrayContaining([
      { variable: "extra", code: "variable_unknown" }, { variable: "otp", code: "variable_missing" }, { variable: "name", code: "variable_type_mismatch" },
    ]));
    expect(JSON.stringify(result.problems)).not.toContain("evil");
  });
});

describe("SMS encoding", () => {
  it("counts GSM-7 septets, extension characters twice, and concatenated segments at 153", () => {
    expect(smsSegments("a".repeat(160))).toMatchObject({ encoding: "GSM-7", segments: 1, units: 160 });
    expect(smsSegments("a".repeat(161))).toMatchObject({ encoding: "GSM-7", segments: 2 });
    expect(smsSegments("€".repeat(80))).toMatchObject({ encoding: "GSM-7", units: 160, segments: 1 });
    expect(smsSegments("a".repeat(158) + "€")).toMatchObject({ units: 160, segments: 1 });
    // The escape pair does not fit in the first segment's last septet: it moves whole to the next.
    expect(smsSegments("a".repeat(152) + "€" + "a".repeat(10))).toMatchObject({ units: 164, segments: 2 });
  });

  it("switches the whole message to UCS-2 for Indian scripts and emoji, never splitting a pair", () => {
    expect(smsSegments("नमस्ते")).toMatchObject({ encoding: "UCS-2", segments: 1, characters: 6 });
    expect(smsSegments("क".repeat(70))).toMatchObject({ encoding: "UCS-2", segments: 1 });
    expect(smsSegments("क".repeat(71))).toMatchObject({ encoding: "UCS-2", segments: 2 });
    expect(smsSegments("a".repeat(66) + "😀")).toMatchObject({ units: 68, segments: 1 });
    expect(smsSegments("a".repeat(66) + "😀" + "aaa")).toMatchObject({ units: 71, segments: 2 });
  });
});

describe("India category compatibility", () => {
  it("never lets a marketing purpose ride a transactional or service template, and takes the template's category when unstated", () => {
    expect(categoryCompatibility("marketing", "transactional")).toBe("incompatible");
    expect(categoryCompatibility("promotional", "service_implicit")).toBe("incompatible");
    expect(categoryCompatibility("transactional", "promotional")).toBe("incompatible");
    expect(categoryCompatibility("otp", "transactional")).toBe("compatible");
    expect(categoryCompatibility("otp", "service_implicit")).toBe("needs_configuration");
    expect(categoryCompatibility("unknown", "promotional")).toBe("compatible");
    expect(categoryCompatibility("marketing", "government")).toBe("incompatible");
  });
});

// ---------------------------------------------------------------------------------------------
// The policy
// ---------------------------------------------------------------------------------------------

const CAN_SEND: SmsProviderCapabilities = { ...SMS_NOT_IMPLEMENTED, implemented: true, outbound: true, evidence: "test" };
const HEADER_ENDPOINT: MessagingEndpointRef = {
  id: "msep_header", orgId: "org_1", kind: "alphanumeric", address: "ACALYS", country: "IN", provider: "anyprovider",
  providerAccountId: "acct_1", providerResourceId: null, phoneNumberId: null, senderClass: "dlt_header", active: true,
};
const reg = (id: string, type: RegistrationSnapshot["type"], values: Partial<RegistrationSnapshot> = {}): RegistrationSnapshot => ({
  id, type, jurisdiction: "IN", status: "approved", source: "manual_verified", provider: null, expiresAt: null, ...values,
});

function facts(values: { header?: Partial<NonNullable<IndiaSendFacts["header"]>> | null; template?: Partial<NonNullable<IndiaSendFacts["template"]>> | null; route?: Partial<NonNullable<IndiaSendFacts["route"]>> | null; pe?: RegistrationSnapshot } = {}): IndiaSendFacts {
  return {
    principalEntity: { id: "inpe_1", registration: values.pe ?? reg("mreg_pe", "india_principal_entity") },
    header: values.header === null ? null : {
      id: "inhd_1", principalEntityId: "inpe_1", category: "transactional", activityState: "active", registration: reg("mreg_hd", "india_header"), ...values.header,
    },
    template: values.template === null ? null : {
      id: "intp_1", version: 1, headerId: "inhd_1", principalEntityId: "inpe_1", category: "transactional", activityState: "active", contentFrozen: true,
      registration: reg("mreg_tp", "india_content_template"), consentTemplate: null, ...values.template,
    },
    route: values.route === null ? null : {
      id: "inrt_1", principalEntityId: "inpe_1", status: "ready", statusSource: "manual_verified", verifiedAt: ago(1),
      chain: { id: "intm_1", principalEntityId: "inpe_1", registration: reg("mreg_tm", "india_telemarketer_chain"), hops: [{ position: 1, function: "delivery" }] },
      ...values.route,
    },
  };
}

let sequence = 0;
function event(kind: ConsentEvent["kind"], values: Partial<ConsentEvent> = {}): ConsentEvent {
  const id = sequence++;
  return {
    id: `mcev_${String(id).padStart(4, "0")}`, orgId: "org_1", recipient: "+919876543210", channel: "sms", purpose: null, kind,
    source: "web_form", actorType: "organization_user", actorId: null, endpointId: null, campaignId: null, sourceMessageId: null,
    keyword: null, evidenceType: null, evidenceReference: null, disclosureVersion: null, supersedesEventId: null,
    occurredAt: ago(1), effectiveAt: ago(1), expiresAt: null, recordedAt: ago(1), metadata: {}, ...values,
  };
}

function context(values: Partial<MessagingComplianceContext> & { india?: IndiaSendFacts } = {}): MessagingComplianceContext {
  const { india, ...rest } = values;
  const endpoint = rest.endpoint ?? HEADER_ENDPOINT;
  const consentEvents = rest.consentEvents ?? [];
  return {
    organizationId: "org_1", recipient: "+919876543210", endpoint, provider: endpoint.provider, senderClass: endpoint.senderClass,
    destinationCountry: "IN", senderCountry: "IN", purpose: "transactional",
    content: { body: "Your OTP is 482913", template: { id: "intp_1", version: 1, problems: [] } },
    capabilities: SMS_NOT_IMPLEMENTED, consent: deriveConsentState(consentEvents, { purpose: rest.purpose ?? "transactional", now: NOW }),
    consentEvents, jurisdictionFacts: { IN: india ?? facts() }, transportPreflight: true, registrations: [], stage: "admission", now: NOW, ...rest,
  };
}

const engine = new MessagingComplianceEngine(defaultPolicyRegistry());
const decide = async (values: Parameters<typeof context>[0]) => {
  const decision = await engine.evaluateOutbound(context(values));
  return { code: decision.code, reason: decision.reasons[0]?.code, requirement: complianceError(decision, null).details.requirement, decision };
};

describe("the India policy", () => {
  it("allows a fully registered, verified domestic route -- and leaves preferences to the Access Provider", async () => {
    const { decision } = await decide({});
    expect(decision).toMatchObject({ code: "ALLOW", policy: { id: "in-sms", version: "2026-10-05.1" }, jurisdiction: "IN" });
    expect(decision.reasons.map((reason) => reason.code)).toEqual(["india_route_ready", "india_preference_scrubbed_by_access_provider"]);
  });

  const refusals: Array<[string, Parameters<typeof context>[0], string, string]> = [
    // Principal Entity
    ["no PE", { india: { ...facts(), principalEntity: null } }, "REGISTRATION_REQUIRED", "INDIA_PRINCIPAL_ENTITY_REQUIRED"],
    ["a draft PE", { india: facts({ pe: reg("mreg_pe", "india_principal_entity", { status: "draft" }) }) }, "POLICY_ACTION_REQUIRED", "INDIA_PRINCIPAL_ENTITY_PENDING"],
    ["a pending PE", { india: facts({ pe: reg("mreg_pe", "india_principal_entity", { status: "pending" }) }) }, "REGISTRATION_PENDING", "INDIA_PRINCIPAL_ENTITY_PENDING"],
    ["a PE approved only by the customer's word", { india: facts({ pe: reg("mreg_pe", "india_principal_entity", { source: "external_portal" }) }) }, "REGISTRATION_PENDING", "INDIA_PRINCIPAL_ENTITY_PENDING"],
    ["a rejected PE", { india: facts({ pe: reg("mreg_pe", "india_principal_entity", { status: "rejected" }) }) }, "REGISTRATION_REJECTED", "INDIA_PRINCIPAL_ENTITY_REQUIRED"],
    // Header
    ["a sender that is no Header (a phone number)", { endpoint: { ...HEADER_ENDPOINT, kind: "e164", address: "+919812345678", senderClass: "long_code" } }, "REGISTRATION_REQUIRED", "INDIA_HEADER_REQUIRED"],
    ["a US number texting India: no fallback to it", { endpoint: { ...HEADER_ENDPOINT, kind: "e164", address: "+14155550199", country: "US", senderClass: "long_code" }, senderCountry: "US", capabilities: CAN_SEND, transportPreflight: false }, "REGISTRATION_REQUIRED", "INDIA_HEADER_REQUIRED"],
    ["a Header endpoint without its Header record", { india: facts({ header: null }) }, "REGISTRATION_REQUIRED", "INDIA_HEADER_REQUIRED"],
    ["a pending Header", { india: facts({ header: { registration: reg("mreg_hd", "india_header", { status: "submitted" }) } }) }, "REGISTRATION_PENDING", "INDIA_HEADER_PENDING"],
    ["a deactivated Header", { india: facts({ header: { activityState: "temporarily_deactivated" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_HEADER_INACTIVE"],
    ["a blacklisted Header", { india: facts({ header: { activityState: "blacklisted" } }) }, "REGISTRATION_SUSPENDED", "INDIA_HEADER_INACTIVE"],
    // Template
    ["a free-form body", { content: { body: "Hello", template: null } }, "POLICY_ACTION_REQUIRED", "INDIA_FREEFORM_SMS_NOT_ALLOWED"],
    ["an unknown template", { india: facts({ template: null }) }, "REGISTRATION_REQUIRED", "INDIA_TEMPLATE_REQUIRED"],
    ["another Header's template", { india: facts({ template: { headerId: "inhd_2" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_REQUIRED"],
    ["a pending template", { india: facts({ template: { registration: reg("mreg_tp", "india_content_template", { status: "pending" }) } }) }, "REGISTRATION_PENDING", "INDIA_TEMPLATE_PENDING"],
    ["a template never submitted (not frozen)", { india: facts({ template: { contentFrozen: false } }) }, "REGISTRATION_PENDING", "INDIA_TEMPLATE_PENDING"],
    ["a deactivated template", { india: facts({ template: { activityState: "temporarily_deactivated" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_INACTIVE"],
    ["a template awaiting reactivation", { india: facts({ template: { activityState: "reactivation_pending" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_INACTIVE"],
    ["a template of another category than its Header", { india: facts({ template: { category: "promotional" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_CATEGORY_MISMATCH"],
    ["a marketing purpose on a transactional template", { purpose: "marketing" }, "PURPOSE_UNSUPPORTED", "INDIA_TEMPLATE_CATEGORY_MISMATCH"],
    // Variables
    ["a missing variable", { content: { body: "", template: { id: "intp_1", version: 1, problems: [{ variable: "otp", code: "variable_missing" }] } } }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_VARIABLE_MISSING"],
    ["a mistyped variable", { content: { body: "", template: { id: "intp_1", version: 1, problems: [{ variable: "otp", code: "variable_type_mismatch" }] } } }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_VARIABLE_TYPE_MISMATCH"],
    ["a too-long variable", { content: { body: "", template: { id: "intp_1", version: 1, problems: [{ variable: "otp", code: "variable_too_long" }] } } }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_VARIABLE_INVALID"],
    ["an unlisted link", { content: { body: "", template: { id: "intp_1", version: 1, problems: [{ variable: "link", code: "resource_not_whitelisted" }] } } }, "POLICY_ACTION_REQUIRED", "INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED"],
    // Chain and route
    ["no route", { india: facts({ route: null }) }, "REGISTRATION_REQUIRED", "INDIA_TELEMARKETER_CHAIN_REQUIRED"],
    ["a route without a chain", { india: facts({ route: { chain: null } }) }, "REGISTRATION_REQUIRED", "INDIA_TELEMARKETER_CHAIN_REQUIRED"],
    ["a chain of three Telemarketers", { india: facts({ route: { chain: { id: "intm_1", principalEntityId: "inpe_1", registration: reg("mreg_tm", "india_telemarketer_chain"), hops: [{ position: 1, function: "aggregator" }, { position: 2, function: "aggregator" }, { position: 3, function: "delivery" }] } } }) }, "POLICY_ACTION_REQUIRED", "INDIA_TELEMARKETER_CHAIN_REQUIRED"],
    ["a pending chain", { india: facts({ route: { chain: { id: "intm_1", principalEntityId: "inpe_1", registration: reg("mreg_tm", "india_telemarketer_chain", { status: "pending" }), hops: [{ position: 1, function: "delivery" }] } } }) }, "REGISTRATION_PENDING", "INDIA_TELEMARKETER_CHAIN_PENDING"],
    ["another PE's chain", { india: facts({ route: { chain: { id: "intm_9", principalEntityId: "inpe_9", registration: reg("mreg_tm", "india_telemarketer_chain"), hops: [{ position: 1, function: "delivery" }] } } }) }, "REGISTRATION_REQUIRED", "INDIA_TELEMARKETER_CHAIN_REQUIRED"],
    ["a route the customer calls ready", { india: facts({ route: { statusSource: "customer" } }) }, "POLICY_ACTION_REQUIRED", "INDIA_ROUTE_NOT_READY"],
    ["a pending route", { india: facts({ route: { status: "pending" } }) }, "REGISTRATION_PENDING", "INDIA_ROUTE_NOT_READY"],
    // Destination
    ["a Header texting abroad", { recipient: "+14155550100", destinationCountry: "US" }, "DESTINATION_UNSUPPORTED", "INDIA_ROUTE_REQUIRED"],
  ];
  it.each(refusals)("refuses %s", async (_name, values, code, requirement) => {
    const result = await decide(values);
    expect(result.code).toBe(code);
    expect(result.requirement).toBe(requirement);
  });

  it("checks the sender before the message: an unregistered Header is the reason, whatever the template", async () => {
    const result = await decide({ india: facts({ pe: reg("mreg_pe", "india_principal_entity", { status: "pending" }), template: { activityState: "blacklisted" } }), content: { body: "x", template: null } });
    expect(result.requirement).toBe("INDIA_PRINCIPAL_ENTITY_PENDING");
  });

  it("never records or reports a variable's value", async () => {
    const result = await decide({ content: { body: "", template: { id: "intp_1", version: 1, problems: [{ variable: "otp", code: "variable_type_mismatch" }] } } });
    expect(JSON.stringify(result.decision)).not.toMatch(/482913/);
  });

  describe("explicit consent for service messages", () => {
    const explicit = (consent: Partial<NonNullable<IndiaSendFacts["template"]>>["consentTemplate"] = { id: "inct_1", registration: reg("mreg_ct", "india_consent_template") }) =>
      facts({ header: { category: "service" }, template: { category: "service_explicit", consentTemplate: consent } });
    const grant = (values: Partial<ConsentEvent> = {}) => event("granted", {
      purpose: "service", evidenceType: INDIA_CONSENT_EVIDENCE_TYPE, evidenceReference: "inct_1", ...values,
    });

    it("needs a registered Consent Template", async () => {
      expect((await decide({ purpose: "service", india: explicit(null) })).requirement).toBe("INDIA_CONSENT_REQUIRED");
      expect((await decide({ purpose: "service", india: explicit({ id: "inct_1", registration: reg("mreg_ct", "india_consent_template", { status: "pending" }) }) })).code).toBe("REGISTRATION_PENDING");
    });

    it("needs a grant through that Consent Template, at most seven days old", async () => {
      expect((await decide({ purpose: "service", india: explicit() })).requirement).toBe("INDIA_CONSENT_REQUIRED");
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [grant()] })).code).toBe("ALLOW");
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [grant({ effectiveAt: ago(8), occurredAt: ago(8), recordedAt: ago(8) })] })).requirement).toBe("INDIA_CONSENT_REQUIRED");
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [grant({ evidenceReference: "inct_other" })] })).requirement).toBe("INDIA_CONSENT_REQUIRED");
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [grant({ evidenceType: "web_form" })] })).requirement).toBe("INDIA_CONSENT_REQUIRED");
    });

    it("does not let a business re-acquire consent within ninety days of the recipient's revocation; the recipient may opt back in", async () => {
      const revoked = event("revoked", { purpose: "service", actorType: "recipient", source: "inbound_keyword", effectiveAt: ago(30), occurredAt: ago(30), recordedAt: ago(30) });
      const resubscribed = event("resubscribed", { purpose: null, actorType: "recipient", effectiveAt: ago(2), occurredAt: ago(2), recordedAt: ago(2) });
      const byBusiness = grant({ effectiveAt: ago(1), occurredAt: ago(1), recordedAt: ago(1) });
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [revoked, resubscribed, byBusiness] })).requirement).toBe("INDIA_CONSENT_REACQUISITION_WAIT");
      const byRecipient = grant({ actorType: "recipient", source: "inbound_keyword", effectiveAt: ago(1), occurredAt: ago(1), recordedAt: ago(1) });
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [revoked, resubscribed, byRecipient] })).code).toBe("ALLOW");
    });

    it("lets a recipient's revocation for the purpose stop the send whatever consent exists", async () => {
      const revoked = event("revoked", { purpose: "service", actorType: "recipient", source: "inbound_keyword" });
      expect((await decide({ purpose: "service", india: explicit(), consentEvents: [grant({ effectiveAt: ago(2) }), revoked] })).code).toBe("RECIPIENT_SUPPRESSED");
    });
  });

  it("declares a missing transport only for a registered Header, never for any other Indian sender", () => {
    const policy = new IndiaMessagingPolicy();
    expect(policy.missingTransport(HEADER_ENDPOINT)?.code).toBe(INDIA_DELIVERY_PROVIDER_REQUIRED);
    expect(policy.missingTransport({ ...HEADER_ENDPOINT, kind: "e164", senderClass: "long_code" })).toBeNull();
  });

  it("gives every provider the same decision: no provider is special", async () => {
    for (const provider of ["twilio", "telnyx", "exotel", "plivo", "anything"]) {
      const result = await decide({ endpoint: { ...HEADER_ENDPOINT, provider } });
      expect(result.code, provider).toBe("ALLOW");
    }
  });

  it("readiness lists PE, Header, chain and route, and never calls a sender ready on registrations it lacks", () => {
    const policy = new IndiaMessagingPolicy();
    const ready = policy.requirements({ jurisdiction: "IN", registrations: [], now: NOW, endpoint: HEADER_ENDPOINT, jurisdictionFacts: facts() });
    expect(ready.requirements.map((item) => `${item.type}:${item.status}`)).toEqual([
      "india_principal_entity:met", "india_header:met", "india_telemarketer_chain:met", "india_route:met",
    ]);
    const missing = policy.requirements({ jurisdiction: "IN", registrations: [], now: NOW, endpoint: HEADER_ENDPOINT, jurisdictionFacts: facts({ route: null }) });
    expect(missing.requirements.map((item) => item.status)).toEqual(["met", "met", "missing", "missing"]);
    expect(policy.evaluateSender({ jurisdiction: "IN", registrations: [], now: NOW, endpoint: HEADER_ENDPOINT, jurisdictionFacts: facts({ route: null }) }).code).toBe("REGISTRATION_REQUIRED");
  });
});

// ---------------------------------------------------------------------------------------------
// Network preference refusals (SMS phase 4B)
// ---------------------------------------------------------------------------------------------

describe("network preference refusals the provider reported (SMS phase 4B)", () => {
  const at = (local: string) => new Date(`${local}:00+05:30`);
  const hold = (category: string | null, now: Date, expiresInDays = 7) => ({
    category, observedAt: new Date(now.getTime() - DAY), expiresAt: new Date(now.getTime() - DAY + expiresInDays * DAY),
  });
  const promotional = (observations: IndiaSendFacts["preferenceObservations"]) => ({
    ...facts({ header: { category: "promotional" }, template: { category: "promotional" } }), preferenceObservations: observations,
  });
  const explicitService = (observations: IndiaSendFacts["preferenceObservations"]) => ({
    ...facts({ header: { category: "service" }, template: { category: "service_explicit", consentTemplate: { id: "inct_1", registration: reg("mreg_ct", "india_consent_template") } } }),
    preferenceObservations: observations,
  });
  const grantAt = (now: Date) => event("granted", {
    purpose: "service", evidenceType: INDIA_CONSENT_EVIDENCE_TYPE, evidenceReference: "inct_1",
    occurredAt: new Date(now.getTime() - DAY), effectiveAt: new Date(now.getTime() - DAY), recordedAt: new Date(now.getTime() - DAY),
  });
  const promo = (now: Date, observations: IndiaSendFacts["preferenceObservations"]) =>
    decide({ now, purpose: "unknown", india: promotional(observations), consent: deriveConsentState([], { purpose: "unknown", now }) });
  const service = (now: Date, observations: IndiaSendFacts["preferenceObservations"]) => {
    const consentEvents = [grantAt(now)];
    return decide({ now, purpose: "service", india: explicitService(observations), consentEvents, consent: deriveConsentState(consentEvents, { purpose: "service", now }) });
  };

  it("phase 4A's version never holds a text back for an observation: it is never edited", async () => {
    const now = at("2026-10-20T12:00");
    const result = await promo(now, [hold("promotional", now)]);
    expect(result.decision.policy.version).toBe("2026-10-05.1");
    expect(result.code).toBe("ALLOW");
  });

  it("from 21 October holds back the refused category for the observation's lifetime, as a preference refusal -- not consent", async () => {
    const now = at("2026-10-22T12:00");
    const held = await promo(now, [hold("promotional", now)]);
    expect(held).toMatchObject({ code: "POLICY_ACTION_REQUIRED", reason: "india_recipient_preference_blocked", requirement: "INDIA_RECIPIENT_PREFERENCE_BLOCKED" });
    expect(held.decision.policy.version).toBe("2026-10-21.1");
    expect(held.decision.code).not.toBe("RECIPIENT_SUPPRESSED");
    // Lapsed, or about another category: nothing is held.
    expect((await promo(now, [hold("promotional", now, 0.5)])).code).toBe("ALLOW");
    expect((await promo(now, [hold("service_explicit", now)])).code).toBe("ALLOW");
    expect((await promo(now, [hold(null, now)])).code).toBe("ALLOW");
    // Explicit-consent service texts too, under this version.
    expect((await service(now, [hold("service_explicit", now)])).requirement).toBe("INDIA_RECIPIENT_PREFERENCE_BLOCKED");
  });

  it("never holds back a transactional, implicit-service or government text", async () => {
    const now = at("2026-10-22T12:00");
    for (const category of ["transactional", "service_implicit", "government"] as const) {
      const header = category === "government" ? "government" : category === "transactional" ? "transactional" : "service";
      const india = { ...facts({ header: { category: header }, template: { category } }), preferenceObservations: [hold(category, now)] };
      const purpose = category === "transactional" ? "transactional" : category === "government" ? "unknown" : "service";
      const result = await decide({ now, purpose, india, consent: deriveConsentState([], { purpose, now }) });
      expect(result.reason, category).not.toBe("india_recipient_preference_blocked");
    }
  });

  it("from 29 October (Third Amendment: BLOCK PROMO spares service) holds back promotional texts only", async () => {
    const before = at("2026-10-28T23:59");
    const from = at("2026-10-29T00:00");
    expect((await service(before, [hold("service_explicit", before)])).requirement).toBe("INDIA_RECIPIENT_PREFERENCE_BLOCKED");
    const spared = await service(from, [hold("service_explicit", from)]);
    expect(spared.decision.policy.version).toBe("2026-10-29.1");
    expect(spared.code).toBe("ALLOW");
    expect((await promo(from, [hold("promotional", from)])).requirement).toBe("INDIA_RECIPIENT_PREFERENCE_BLOCKED");
  });
});
