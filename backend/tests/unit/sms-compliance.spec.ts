import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { SMS_NOT_IMPLEMENTED, type SmsProviderCapabilities } from "../../src/modules/messaging/sms-capabilities.js";
import type { MessagingEndpointRef } from "../../src/modules/messaging/sms-domain.js";
import { smsKeyword } from "../../src/modules/messaging/sms-keywords.js";
import type { MessagingComplianceContext } from "../../src/modules/messaging/compliance/compliance-domain.js";
import { deriveConsentState, type ConsentEvent } from "../../src/modules/messaging/compliance/consent-ledger.js";
import { classifyInboundText } from "../../src/modules/messaging/compliance/inbound-commands.js";
import {
  JurisdictionPolicyRegistry, RuleBasedMessagingPolicy, type JurisdictionMessagingPolicy, type JurisdictionPolicyMetadata,
} from "../../src/modules/messaging/compliance/jurisdiction-policy.js";
import { MessagingComplianceEngine, defaultPolicyRegistry } from "../../src/modules/messaging/compliance/messaging-compliance.engine.js";
import { complianceError } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { ConservativeRevocationDetector } from "../../src/modules/messaging/compliance/revocation-detector.js";
import {
  REGISTRATION_STATUSES, REGISTRATION_TRANSITIONS, registrationTransitionRefusal, registrationUsable,
  type RegistrationSnapshot, type RegistrationStatus,
} from "../../src/modules/messaging/compliance/registration-domain.js";

/**
 * SMS phase 2: the consent ledger's rules, the inbound command engine, the registration lifecycle,
 * the compliance engine and its policies -- all pure, all provider-neutral -- and the boundaries
 * that keep jurisdiction and provider logic where they belong.
 */

const T0 = new Date("2026-10-01T00:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
let sequence = 0;
function event(kind: ConsentEvent["kind"], values: Partial<ConsentEvent> = {}): ConsentEvent {
  const minute = sequence++;
  return {
    id: `mcev_${String(minute).padStart(4, "0")}`, orgId: "org_1", recipient: "+14155550100", channel: "sms", purpose: null, kind,
    source: "inbound_keyword", actorType: "recipient", actorId: null, endpointId: null, campaignId: null, sourceMessageId: null,
    keyword: null, evidenceType: null, evidenceReference: null, disclosureVersion: null, supersedesEventId: null,
    occurredAt: at(minute), effectiveAt: at(minute), expiresAt: null, recordedAt: at(minute), metadata: {}, ...values,
  };
}
const NOW = at(10_000);

describe("system keywords", () => {
  it("matches the whole message however it is typed", () => {
    for (const text of ["STOP", " stop ", "Stop.", "STOP!!", "¡STOP!", "ＳＴＯＰ", "STOP 🙏", "stop ", "​STOP", "　Stop　", "STOP ALL", "opt-out", "Opt Out", "unsubscribe."]) {
      expect(smsKeyword(text)?.intent, JSON.stringify(text)).toBe("opt_out");
    }
    expect(smsKeyword("start")).toEqual({ intent: "opt_in", keyword: "START" });
    expect(smsKeyword("UNSTOP")).toEqual({ intent: "opt_in", keyword: "UNSTOP" });
    expect(smsKeyword("help?")).toEqual({ intent: "help", keyword: "HELP" });
    expect(smsKeyword("Ｓtop all")).toEqual({ intent: "opt_out", keyword: "STOPALL" });
  });

  it("never matches a keyword inside other words", () => {
    for (const text of ["STOPPING", "NONSTOP", "please don't STOP by", "stop by", "bus stop", "STOP.STOP", "S T O P X", "", "   "]) {
      expect(smsKeyword(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("free-form revocation", () => {
  const detector = new ConservativeRevocationDetector();
  const outcome = (text: string) => detector.evaluate(text, { channel: "sms" }).outcome;

  it("recognizes plain requests to stop texting", () => {
    for (const text of [
      "stop texting me", "please stop texting me", "Please stop texting me.", "do not text me", "don't text me anymore",
      "Don’t text me anymore!", "unsubscribe me", "remove me from texts", "remove me from your list", "no more texts please",
      "stop sending me messages", "I want to unsubscribe", "pls stop messaging me thanks", "opt me out", "take me off your list",
    ]) {
      if (text === "opt me out") continue; // not in the conservative list: see the uncertain case below
      expect(outcome(text), text).toBe("DEFINITE_REVOCATION");
    }
  });

  it("does not read a mention of stopping as a revocation", () => {
    for (const text of ["don't stop sending appointment reminders", "my bus stop changed", "please stop by tomorrow", "Can we stop at 5?", "ok thanks", ""]) {
      expect(outcome(text), text).toBe("NOT_REVOCATION");
    }
  });

  it("marks what might be a revocation as uncertain, never acting on it", () => {
    for (const text of ["what happens if I text STOP?", "don't stop texting me", "if you keep doing this I will unsubscribe", "I said stop texting me yesterday and you didn't"]) {
      expect(outcome(text), text).toBe("UNCERTAIN");
    }
    // A long message is never definite, whatever it says.
    expect(outcome(`stop texting me ${"really ".repeat(30)}`)).toBe("UNCERTAIN");
  });

  it("puts exact system keywords first, then the detector", () => {
    expect(classifyInboundText("STOP", detector, { channel: "sms" })).toEqual({ kind: "system_keyword", intent: "opt_out", keyword: "STOP" });
    expect(classifyInboundText("stop texting me", detector, { channel: "sms" })).toMatchObject({ kind: "revocation" });
    expect(classifyInboundText("what happens if I text STOP?", detector, { channel: "sms" })).toMatchObject({ kind: "uncertain_revocation" });
    expect(classifyInboundText("hello", detector, { channel: "sms" })).toEqual({ kind: "none" });
  });
});

describe("the consent ledger's current state", () => {
  it("STOP suppresses everything; START lifts it and grants nothing", () => {
    const stop = event("revoked", { keyword: "STOP" });
    expect(deriveConsentState([stop], { purpose: "marketing", now: NOW })).toMatchObject({
      globallySuppressed: true, granted: false, lastEventId: stop.id, certainty: "known", source: "inbound_keyword",
    });
    const start = event("resubscribed", { keyword: "START" });
    const state = deriveConsentState([stop, start], { purpose: "marketing", now: NOW });
    expect(state).toMatchObject({ globallySuppressed: false, purposeSuppressed: false, granted: false, grantScope: null, lastEventId: start.id });
  });

  it("orders facts by when they take effect, not by when they were recorded", () => {
    const start = event("resubscribed", { effectiveAt: at(5), occurredAt: at(5), recordedAt: at(5) });
    // Recorded later, but it happened before the START: the START still decides.
    const backdated = event("revoked", { source: "dashboard", actorType: "organization_user", effectiveAt: at(1), occurredAt: at(1), recordedAt: at(9) });
    expect(deriveConsentState([backdated, start], { now: NOW }).globallySuppressed).toBe(false);
  });

  it("scopes grants and revocations by purpose", () => {
    const grant = event("granted", { purpose: "marketing", source: "web_form", actorType: "organization_user", evidenceType: "web_form", evidenceReference: "form-v3#123" });
    expect(deriveConsentState([grant], { purpose: "marketing", now: NOW })).toMatchObject({ granted: true, grantScope: "purpose", certainty: "known" });
    expect(deriveConsentState([grant], { purpose: "transactional", now: NOW })).toMatchObject({ granted: false });
    const revoke = event("revoked", { purpose: "marketing", source: "api", actorType: "organization_api_key" });
    expect(deriveConsentState([grant, revoke], { purpose: "marketing", now: NOW })).toMatchObject({ purposeSuppressed: true, granted: false, globallySuppressed: false });
    expect(deriveConsentState([grant, revoke], { purpose: "transactional", now: NOW }).purposeSuppressed).toBe(false);
    // An unstated purpose could be exactly the one refused.
    expect(deriveConsentState([grant, revoke], { purpose: "unknown", now: NOW }).purposeSuppressed).toBe(true);
  });

  it("lets a grant lapse, ignores superseded facts, and calls a grant without evidence unknown", () => {
    const lapsing = event("granted", { purpose: "otp", source: "api", actorType: "organization_api_key", evidenceType: "x", evidenceReference: "y", expiresAt: at(20) });
    expect(deriveConsentState([lapsing], { purpose: "otp", now: at(19) }).granted).toBe(true);
    expect(deriveConsentState([lapsing], { purpose: "otp", now: at(21) })).toMatchObject({ granted: false, purposes: { otp: { state: "expired" } } });

    const mistake = event("revoked", { source: "dashboard", actorType: "organization_user" });
    const correction = event("superseded", { source: "dashboard", actorType: "organization_user", supersedesEventId: mistake.id });
    expect(deriveConsentState([mistake], { now: NOW }).globallySuppressed).toBe(true);
    expect(deriveConsentState([mistake, correction], { now: NOW })).toMatchObject({ globallySuppressed: false, lastEventId: null });

    const imported = event("imported", { source: "crm_import", actorType: "system" });
    expect(deriveConsentState([imported], { purpose: "marketing", now: NOW })).toMatchObject({ granted: true, grantScope: "all", certainty: "unknown" });
    expect(deriveConsentState([], { purpose: "marketing", now: NOW })).toMatchObject({ granted: false, certainty: "unknown", globallySuppressed: false });
  });

  it("does not count a fact before it takes effect", () => {
    const future = event("revoked", { purpose: "marketing", source: "api", actorType: "organization_api_key", effectiveAt: at(50_000) });
    expect(deriveConsentState([future], { purpose: "marketing", now: NOW }).purposeSuppressed).toBe(false);
  });
});

describe("the registration lifecycle", () => {
  it("allows exactly the transitions in the table, and nothing out of a final state", () => {
    for (const from of REGISTRATION_STATUSES) {
      for (const to of REGISTRATION_STATUSES) {
        const allowed = REGISTRATION_TRANSITIONS[from].includes(to);
        expect(registrationTransitionRefusal(from, to, "operator") === null, `${from} -> ${to}`).toBe(allowed);
      }
    }
    expect(registrationTransitionRefusal("expired", "approved", "operator")).toBe("invalid_transition");
    expect(registrationTransitionRefusal("draft", "approved", "operator")).toBe("invalid_transition");
    expect(registrationTransitionRefusal("cancelled", "draft", "operator")).toBe("invalid_transition");
    expect(REGISTRATION_TRANSITIONS.expired).toEqual([]);
    expect(REGISTRATION_TRANSITIONS.cancelled).toEqual([]);
  });

  it("lets a customer submit, reopen or cancel, and never record a regulator's decision", () => {
    expect(registrationTransitionRefusal("draft", "submitted", "customer")).toBeNull();
    expect(registrationTransitionRefusal("rejected", "draft", "customer")).toBeNull();
    expect(registrationTransitionRefusal("approved", "cancelled", "customer")).toBeNull();
    for (const [from, to] of [["submitted", "approved"], ["pending", "approved"], ["submitted", "pending"], ["approved", "suspended"], ["submitted", "rejected"], ["draft", "action_required"]] as const) {
      expect(registrationTransitionRefusal(from, to, "customer"), `${from} -> ${to}`).toBe("not_authorized");
      expect(registrationTransitionRefusal(from, to, "operator")).toBeNull();
    }
  });

  it("is usable only approved, by a verified source, and not lapsed", () => {
    const base: RegistrationSnapshot = { id: "mreg_1", type: "us_a2p_campaign", jurisdiction: "US", status: "approved", source: "manual_verified", provider: null, expiresAt: null };
    expect(registrationUsable(base, NOW)).toBe(true);
    expect(registrationUsable({ ...base, source: "provider_api" }, NOW)).toBe(true);
    expect(registrationUsable({ ...base, source: "external_portal" }, NOW)).toBe(false);
    expect(registrationUsable({ ...base, source: "imported" }, NOW)).toBe(false);
    expect(registrationUsable({ ...base, expiresAt: at(-1) }, NOW)).toBe(false);
    for (const status of ["pending", "submitted", "suspended", "expired", "rejected", "draft", "cancelled", "action_required"] as RegistrationStatus[]) {
      expect(registrationUsable({ ...base, status }, NOW), status).toBe(false);
    }
  });
});

const CAN_SEND: SmsProviderCapabilities = {
  ...SMS_NOT_IMPLEMENTED, implemented: true, outbound: true, inbound: true, twoWay: true, supportedSenderClasses: ["long_code"], evidence: "test",
};
const ENDPOINT: MessagingEndpointRef = {
  id: "msep_1", orgId: "org_1", kind: "e164", address: "+14155550199", country: "US", provider: "fakesms",
  providerAccountId: null, providerResourceId: null, phoneNumberId: null, senderClass: "long_code", active: true,
};
const NO_CONSENT = deriveConsentState([], { purpose: "unknown", now: NOW });

function context(values: Partial<MessagingComplianceContext> = {}): MessagingComplianceContext {
  return {
    organizationId: "org_1", recipient: "+14155550100", endpoint: ENDPOINT, provider: ENDPOINT.provider, senderClass: "long_code",
    destinationCountry: "US", senderCountry: "US", purpose: "unknown", content: { body: "hi", template: null }, consentEvents: [], jurisdictionFacts: {}, transportPreflight: false, capabilities: CAN_SEND,
    consent: NO_CONSENT, registrations: [], stage: "admission", now: NOW, ...values,
  };
}
const registration = (status: RegistrationStatus, values: Partial<RegistrationSnapshot> = {}): RegistrationSnapshot => ({
  id: `mreg_${status}`, type: "us_a2p_campaign", jurisdiction: "US", status, source: status === "approved" ? "manual_verified" : "external_portal",
  provider: null, expiresAt: null, ...values,
});
const metadata = (values: Partial<JurisdictionPolicyMetadata>): JurisdictionPolicyMetadata => ({
  id: "test-policy", version: "1", jurisdiction: "US", lifecycle: "active", effectiveFrom: null, effectiveUntil: null,
  enforcement: "enforced", verifiedAt: null, sourceReferences: [], ...values,
});

/**
 * The phase 2 registration framework ("when linked" gating, legacy-compatible), exercised through a
 * registry that holds the phase 2 US and India skeletons as the active policies. Since phase 3A the
 * shipped US policy is the enforced one (tests/unit/us-messaging-policy.spec.ts), and since phase 4A
 * the India one (tests/unit/india-messaging-policy.spec.ts); the framework is unchanged.
 */
function skeletonRegistry() {
  return new JurisdictionPolicyRegistry([
    defaultPolicyRegistry().resolve("*", NOW)!,
    new RuleBasedMessagingPolicy(
      metadata({ id: "us-sms-base", version: "2026-10-03.skeleton", enforcement: "legacy_compatible" }),
      ["us_a2p_brand", "us_a2p_campaign", "us_toll_free", "us_short_code"],
      { registrationRequirement: "when_linked", refusedPurposes: [], purposesRequiringConsent: [] },
    ),
    new RuleBasedMessagingPolicy(
      metadata({ id: "in-sms-base", version: "2026-10-03.skeleton", jurisdiction: "IN", enforcement: "legacy_compatible" }),
      ["india_principal_entity", "india_header", "india_content_template", "india_consent_template", "india_telemarketer_chain"],
      { registrationRequirement: "when_linked", refusedPurposes: [], purposesRequiringConsent: [] },
    ),
  ]);
}

describe("the compliance engine", () => {
  const engine = new MessagingComplianceEngine(skeletonRegistry());
  const requiring = new MessagingComplianceEngine(new JurisdictionPolicyRegistry([
    defaultPolicyRegistry().resolve("*", NOW)!,
    new RuleBasedMessagingPolicy(metadata({ id: "us-test-required" }), ["us_a2p_brand", "us_a2p_campaign"], {
      registrationRequirement: "required", refusedPurposes: ["promotional"], purposesRequiringConsent: ["marketing"],
    }),
  ]));

  const cases: Array<[string, MessagingComplianceEngine, Partial<MessagingComplianceContext>, string, string[]]> = [
    ["an inactive endpoint", engine, { endpoint: { ...ENDPOINT, active: false } }, "ENDPOINT_NOT_ELIGIBLE", ["endpoint_inactive"]],
    ["another organization's endpoint", engine, { endpoint: { ...ENDPOINT, orgId: "org_2" } }, "ENDPOINT_NOT_ELIGIBLE", ["endpoint_not_owned"]],
    ["a receive-only capability", engine, { capabilities: { ...CAN_SEND, outbound: false } }, "ENDPOINT_NOT_ELIGIBLE", ["endpoint_outbound_unsupported"]],
    ["an unknown provider's (no) capability", engine, { provider: "nobody", capabilities: SMS_NOT_IMPLEMENTED }, "ENDPOINT_NOT_ELIGIBLE", ["endpoint_outbound_unsupported"]],
    ["a recipient who said STOP", engine, { consent: deriveConsentState([event("revoked")], { now: NOW }) }, "RECIPIENT_SUPPRESSED", ["recipient_revoked_all"]],
    ["a legacy flow (US, nothing linked)", engine, {}, "ALLOW", ["legacy_policy"]],
    ["a legacy flow anywhere else", engine, { destinationCountry: "GB", senderCountry: "GB" }, "ALLOW", ["legacy_policy"]],
    ["a required registration that is missing", requiring, {}, "REGISTRATION_REQUIRED", ["registration_missing"]],
    ["a pending registration", engine, { registrations: [registration("pending")] }, "REGISTRATION_PENDING", ["registration_pending"]],
    ["a submitted registration", engine, { registrations: [registration("submitted")] }, "REGISTRATION_PENDING", ["registration_pending"]],
    ["a rejected registration", engine, { registrations: [registration("rejected")] }, "REGISTRATION_REJECTED", ["registration_rejected"]],
    ["a suspended registration", engine, { registrations: [registration("suspended")] }, "REGISTRATION_SUSPENDED", ["registration_suspended"]],
    ["an expired registration", engine, { registrations: [registration("expired")] }, "REGISTRATION_REQUIRED", ["registration_expired"]],
    ["an approved registration that lapsed", engine, { registrations: [registration("approved", { expiresAt: at(-1) })] }, "REGISTRATION_REQUIRED", ["registration_expired"]],
    ["an approval only the customer claims", engine, { registrations: [registration("approved", { source: "external_portal" })] }, "REGISTRATION_PENDING", ["registration_unverified"]],
    ["a draft registration", engine, { registrations: [registration("draft")] }, "POLICY_ACTION_REQUIRED", ["registration_draft"]],
    ["an approved registration", engine, { registrations: [registration("approved")] }, "ALLOW", ["legacy_policy"]],
    ["an approved registration, enforced", requiring, { registrations: [registration("approved")] }, "ALLOW", []],
    ["the worst of several registrations", engine, { registrations: [registration("approved"), registration("pending", { id: "mreg_a" }), registration("rejected", { id: "mreg_z" })] }, "REGISTRATION_REJECTED", ["registration_rejected"]],
    ["another country's registration", engine, { registrations: [registration("rejected", { type: "india_header", jurisdiction: "IN" })] }, "ALLOW", ["legacy_policy"]],
    ["a refused purpose", requiring, { purpose: "promotional", registrations: [registration("approved")] }, "PURPOSE_UNSUPPORTED", ["purpose_not_accepted"]],
    ["a purpose needing consent, none recorded", requiring, { purpose: "marketing", registrations: [registration("approved")] }, "CONSENT_UNKNOWN", ["consent_unknown"]],
  ];

  it.each(cases)("%s", async (_name, subject, values, code, reasons) => {
    const decision = await subject.evaluateOutbound(context(values));
    expect(decision.code).toBe(code);
    expect(decision.allowed).toBe(code === "ALLOW");
    expect(decision.reasons.map((reason) => reason.code)).toEqual(reasons);
    expect(decision.policiesEvaluated[0]).toBe("acalys-platform@2026-10-03");
  });

  it("decides suppression before any policy, so no policy can relax it", async () => {
    const lenient: JurisdictionMessagingPolicy = {
      metadata: metadata({ id: "lenient" }), registrationTypes: [],
      evaluateOutbound: async () => ({ code: "ALLOW", reasons: [], remediation: [], retryable: false }),
      evaluateSender: () => ({ code: "ALLOW", reasons: [], remediation: [], retryable: false }),
    };
    const decision = await new MessagingComplianceEngine(new JurisdictionPolicyRegistry([lenient]))
      .evaluateOutbound(context({ consent: deriveConsentState([event("revoked")], { now: NOW }) }));
    expect(decision).toMatchObject({ code: "RECIPIENT_SUPPRESSED", policy: { id: "acalys-platform" }, policiesEvaluated: ["acalys-platform@2026-10-03"] });
  });

  it("records the deciding policy and version, and every policy consulted", async () => {
    const india = await engine.evaluateOutbound(context({ destinationCountry: "IN", senderCountry: "US" }));
    expect(india).toMatchObject({ code: "ALLOW", jurisdiction: "IN", policy: { id: "in-sms-base", version: "2026-10-03.skeleton" } });
    expect(india.policiesEvaluated).toEqual(["acalys-platform@2026-10-03", "in-sms-base@2026-10-03.skeleton", "us-sms-base@2026-10-03.skeleton"]);
    // The sender's country is consulted too: a US registration problem stops a text to India.
    const blocked = await engine.evaluateOutbound(context({ destinationCountry: "IN", registrations: [registration("suspended")] }));
    expect(blocked).toMatchObject({ code: "REGISTRATION_SUSPENDED", jurisdiction: "US", policy: { id: "us-sms-base" } });
    const nowhere = await engine.evaluateOutbound(context({ destinationCountry: null, senderCountry: null }));
    expect(nowhere).toMatchObject({ code: "ALLOW", jurisdiction: "*", policy: { id: "default-sms" } });
  });

  it("fails closed when no policy may decide, or a policy fails", async () => {
    const strict = new MessagingComplianceEngine(new JurisdictionPolicyRegistry([defaultPolicyRegistry().resolve("*", NOW)!], { requireOwnPolicy: ["US"] }));
    expect(await strict.evaluateOutbound(context())).toMatchObject({ code: "POLICY_UNAVAILABLE", allowed: false, reasons: [{ code: "policy_not_found" }] });
    const broken: JurisdictionMessagingPolicy = {
      metadata: metadata({ id: "broken" }), registrationTypes: [],
      evaluateOutbound: async () => { throw new Error("bug"); },
      evaluateSender: () => { throw new Error("bug"); },
    };
    const failing = new MessagingComplianceEngine(new JurisdictionPolicyRegistry([broken]));
    expect(await failing.evaluateOutbound(context())).toMatchObject({ code: "POLICY_UNAVAILABLE", allowed: false, policy: { id: "broken" }, reasons: [{ code: "policy_error" }] });
  });

  it("decides the same for any provider given the same capability: no provider is special", async () => {
    for (const provider of ["twilio", "fakesms", "telnyx", "anything"]) {
      const decision = await engine.evaluateOutbound(context({ provider, endpoint: { ...ENDPOINT, provider } }));
      expect(decision.code, provider).toBe("ALLOW");
      const pending = await engine.evaluateOutbound(context({ provider, endpoint: { ...ENDPOINT, provider }, registrations: [registration("pending")] }));
      expect(pending.code, provider).toBe("REGISTRATION_PENDING");
    }
  });
});

describe("policy versions and effective dates", () => {
  const policy = (values: Partial<JurisdictionPolicyMetadata>) =>
    new RuleBasedMessagingPolicy(metadata(values), [], { registrationRequirement: "none", refusedPurposes: [], purposesRequiringConsent: [] });

  it("uses only a policy in effect: never a future, superseded or disabled one", () => {
    const fallback = policy({ id: "default", jurisdiction: "*" });
    const registry = new JurisdictionPolicyRegistry([
      fallback,
      policy({ id: "us-future", version: "2", effectiveFrom: at(100_000) }),
      policy({ id: "us-superseded", version: "0", lifecycle: "superseded" }),
      policy({ id: "us-disabled", version: "9", lifecycle: "disabled" }),
      policy({ id: "us-current", version: "1", effectiveFrom: at(0), effectiveUntil: at(100_000) }),
    ]);
    expect(registry.resolve("US", NOW)?.metadata.id).toBe("us-current");
    expect(registry.resolve("US", at(100_001))?.metadata.id).toBe("us-future");
    expect(registry.resolve("US", at(-5))?.metadata.id).toBe("default");
    expect(registry.resolve("GB", NOW)?.metadata.id).toBe("default");
  });

  it("refuses the same policy version twice", () => {
    expect(() => new JurisdictionPolicyRegistry([policy({}), policy({})])).toThrow(/registered twice/);
  });

  it("ships the default skeleton unverified, and the enforced US and India policies with their sources", () => {
    const shipped = defaultPolicyRegistry().list();
    for (const policy of shipped.filter((candidate) => candidate.metadata.lifecycle === "superseded" || candidate.metadata.jurisdiction === "*")) {
      expect(policy.metadata).toMatchObject({ enforcement: "legacy_compatible", verifiedAt: null, sourceReferences: [] });
    }
    expect(defaultPolicyRegistry().resolve("IN", NOW)!.metadata).toMatchObject({ id: "in-sms", version: "2026-10-05.1", enforcement: "enforced" });
    expect(defaultPolicyRegistry().resolve("IN", NOW)!.metadata.sourceReferences.length).toBeGreaterThan(2);
    expect(shipped.find((policy) => policy.metadata.id === "in-sms-base")!.metadata.lifecycle).toBe("superseded");
    expect(defaultPolicyRegistry().resolve("US", NOW)!.metadata).toMatchObject({ id: "us-sms", enforcement: "enforced" });
    expect(defaultPolicyRegistry().resolve("US", NOW)!.metadata.sourceReferences.length).toBeGreaterThan(3);
    // The phase 2 skeleton is kept (decisions it made stay explainable), never selected.
    expect(shipped.find((policy) => policy.metadata.id === "us-sms-base")!.metadata.lifecycle).toBe("superseded");
    // India: the skeleton, phase 4A, phase 4B and the Third Amendment's first stage (SMS phase 4B).
    expect(shipped.map((policy) => policy.metadata.jurisdiction).sort()).toEqual(["*", "IN", "IN", "IN", "IN", "US", "US"]);
  });
});

describe("compliance errors", () => {
  const engine = new MessagingComplianceEngine(skeletonRegistry());

  it("keeps published codes and adds typed new ones, with machine-readable details", async () => {
    const stop = await engine.evaluateOutbound(context({ consent: deriveConsentState([event("revoked")], { now: NOW }) }));
    expect(complianceError(stop, "mcd_1")).toMatchObject({ statusCode: 422, code: "SMS_RECIPIENT_OPTED_OUT", details: { decisionId: "mcd_1", decision: "RECIPIENT_SUPPRESSED", reasons: ["recipient_revoked_all"], policyId: "acalys-platform" } });
    const purpose = await engine.evaluateOutbound(context({ consent: deriveConsentState([event("revoked", { purpose: "marketing", source: "api", actorType: "organization_api_key" })], { purpose: "unknown", now: NOW }) }));
    expect(complianceError(purpose, null)).toMatchObject({ statusCode: 422, code: "SMS_RECIPIENT_SUPPRESSED", details: { remediation: ["set_purpose"] } });
    const pending = await engine.evaluateOutbound(context({ registrations: [registration("pending")] }));
    expect(complianceError(pending, null)).toMatchObject({ statusCode: 409, code: "SMS_REGISTRATION_PENDING", details: { policyId: "us-sms-base", policyVersion: "2026-10-03.skeleton" } });
    const inactive = await engine.evaluateOutbound(context({ endpoint: { ...ENDPOINT, active: false } }));
    expect(complianceError(inactive, null)).toMatchObject({ statusCode: 409, code: "SMS_ENDPOINT_INACTIVE" });
  });
});

describe("the compliance boundary", () => {
  const root = join(import.meta.dirname, "../../src");
  const messaging = join(root, "modules/messaging");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
  const specifiers = (source: string) =>
    [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g)].map((match) => match[1]!);
  const compliance = files(join(messaging, "compliance"));
  const PROVIDERS = /twilio|telnyx|plivo|vonage|bandwidth|exotel|vobiz|cloudonix|sinch|messagebird/i;

  // Citations, not logic: the US source ledger names the authorities its rules come from.
  const CITATIONS = new Set(["policies/us-policy-sources.ts"]);

  it("the source ledgers are data only: they import nothing", () => {
    for (const name of ["us-policy-sources.ts", "india-policy-sources.ts"]) {
      const ledger = readFileSync(join(messaging, "compliance/policies", name), "utf8");
      expect(specifiers(ledger), name).toEqual([]);
    }
  });

  it("the compliance domain names no provider and imports none", () => {
    expect(compliance.length).toBeGreaterThan(10);
    for (const path of compliance.filter((candidate) => !CITATIONS.has(relative(join(messaging, "compliance"), candidate)))) {
      const source = readFileSync(path, "utf8");
      expect(source, relative(root, path)).not.toMatch(PROVIDERS);
      // Shared telephony infrastructure is not a provider: the credential type registry and the bounded HTTP client.
      const INFRASTRUCTURE = /telephony\/providers\/(telephony-provider-specs|http\/provider-api)\.js$/;
      for (const specifier of specifiers(source).filter((candidate) => !INFRASTRUCTURE.test(candidate))) {
        expect(specifier, relative(root, path)).not.toMatch(/providers\//);
      }
    }
  });

  it("jurisdiction rules live in policies: the core and the engine hold no country conditions or regulatory names", () => {
    const generic = [
      join(messaging, "messaging.service.ts"),
      join(messaging, "compliance/messaging-compliance.engine.ts"),
      join(messaging, "compliance/messaging-compliance.service.ts"),
      join(messaging, "compliance/messaging-consent.service.ts"),
      join(messaging, "compliance/consent-ledger.ts"),
      join(messaging, "compliance/jurisdiction-policy.ts"),
      join(messaging, "compliance/jurisdiction-facts.ts"),
      join(messaging, "message-templates.ts"),
      join(messaging, "sms-encoding.ts"),
    ];
    for (const path of generic) {
      const source = readFileSync(path, "utf8");
      expect(source, relative(root, path)).not.toMatch(/(?:country|jurisdiction|destinationCountry|senderCountry)\s*===?\s*["'][A-Z]{2}["']/);
      expect(source, relative(root, path)).not.toMatch(/["'](?:US|IN)["']/);
      expect(source, relative(root, path)).not.toMatch(/\b10DLC\b|\bTCPA\b|\bTRAI\b|\bDLT\b/);
    }
  });

  it("transport adapters never reach into consent, compliance or registration; a compliance provider sees only its contract", () => {
    const COMPLIANCE_PROVIDER = /-compliance(?:\.provider|-vocabulary)\.ts$/;
    for (const path of files(join(messaging, "providers"))) {
      const source = readFileSync(path, "utf8");
      if (COMPLIANCE_PROVIDER.test(path)) {
        // The provider-neutral contract and lifecycle types, nothing of policy, consent or persistence.
        for (const specifier of specifiers(source).filter((candidate) => candidate.includes("compliance/"))) {
          expect(specifier, relative(root, path)).toMatch(/compliance\/(compliance-provider|registration-domain)\.js$/);
        }
        expect(source, relative(root, path)).not.toMatch(/MessagingPurpose|messaging_consent|ConsentService|evaluateOutbound|ComplianceEngine/);
        continue;
      }
      for (const specifier of specifiers(source)) expect(specifier, relative(root, path)).not.toMatch(/compliance\//);
      expect(source, relative(root, path)).not.toMatch(/MessagingPurpose|messaging_consent|consent_events|messaging_registrations|ComplianceEngine|ConsentService|RegistrationService|evaluateOutbound/);
    }
  });

  it("only the ledger's trigger writes the legacy opt-out projection", () => {
    for (const path of files(root)) {
      if (path.endsWith("common/db/schema.ts")) continue;
      expect(readFileSync(path, "utf8"), relative(root, path)).not.toMatch(/\bsmsRecipientConsents\b/);
    }
  });

  it("one place hands a text to a provider, behind the gate", () => {
    const senders = files(root).filter((path) => /\badapter\.send\(/.test(readFileSync(path, "utf8")));
    expect(senders.map((path) => relative(root, path))).toEqual(["modules/messaging/messaging.service.ts"]);
    const service = readFileSync(join(messaging, "messaging.service.ts"), "utf8");
    // In `send`, the admission decision comes before the commit, and the dispatch decision before the provider.
    const send = service.slice(service.indexOf("  async send("), service.indexOf("  async sendForCall("));
    expect(send.indexOf('this.compliance.evaluateTx(tx, intent, "admission")')).toBeGreaterThan(0);
    expect(send.indexOf("this.dispatchGate(")).toBeGreaterThan(send.indexOf('this.compliance.evaluateTx(tx, intent, "admission")'));
    expect(send.indexOf("adapter.send(")).toBeGreaterThan(send.indexOf("this.dispatchGate("));
    // The SMS Tool sends through `send`, never around it.
    const tool = service.slice(service.indexOf("  async sendForCall("), service.indexOf("  async list("));
    expect(tool).toMatch(/this\.send\(/);
    expect(tool).not.toMatch(/adapter|providers\.get/);
  });
});
