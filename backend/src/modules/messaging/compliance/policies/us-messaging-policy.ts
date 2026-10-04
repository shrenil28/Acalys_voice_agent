import type { ComplianceReason, ComplianceRemediation } from "../compliance-domain.js";
import {
  RuleBasedMessagingPolicy, registrationRefusal, worstRefusal,
  type JurisdictionMessagingPolicy, type JurisdictionPolicyContext, type JurisdictionPolicyDecision, type JurisdictionPolicyMetadata,
  type ReadinessRequirement, type SenderReadinessContext,
} from "../jurisdiction-policy.js";
import type { MessagingPurpose } from "../messaging-purpose.js";
import type { RegistrationSnapshot, RegistrationType } from "../registration-domain.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
import { activeSources, requirementInEffect, US_REQUIREMENT } from "./us-policy-sources.js";
import { a2pUseCaseCompatibility, tollFreeUseCaseCompatibility, type UseCaseCompatibility } from "./us-use-cases.js";

/**
 * The United States messaging policy (SMS phase 3A), enforced. Each rule cites the source in
 * `us-policy-sources.ts` that establishes it; a rule whose source is not in effect is not applied.
 *
 * Routes, decided from the sender and the recipient, never from the provider:
 *  - 10DLC: a US long code texting a US number needs an approved A2P campaign on an approved brand,
 *    on the sender's own provider account, with the sender confirmed in the campaign's messaging
 *    service. A toll-free verification is no substitute.
 *  - Toll-free: a NANP toll-free number texting the US or Canada needs an approved toll-free
 *    verification for that very number. An A2P campaign is no substitute.
 *  - A US sender whose class cannot be established is not sent from until it is.
 *
 * Approval counts only from a verified source (the provider's own API, or an Acalys operator who
 * checked it); the customer's account of it never does.
 *
 * Consent: marketing and promotional texts to US recipients need a recorded grant (47 CFR
 * 64.1200(a)(2), prior express written consent). Informational purposes are not gated on a grant:
 * whether consent exists for them depends on facts Acalys does not hold, and a block there would be
 * a guess. A revocation is scoped to its purpose: the rule that one revocation stops unrelated
 * messages is not in effect (delayed to 2027-01-31, and narrowed by an order adopted 2026-09-30 and
 * not yet published). The platform's own all-purpose suppression (STOP) is stronger and unaffected.
 *
 * Senders that existed before this policy (marked at migration 0148) keep sending until the
 * operator's grace date, every decision recording what they lack. Every sender created since is
 * enforced from the start.
 */

export const US_POLICY_ID = "us-sms";
export const US_POLICY_VERSION = "2026-10-03.1";
const EFFECTIVE_FROM = new Date("2026-10-03T00:00:00Z");

const A2P_TYPES: readonly RegistrationType[] = ["us_a2p_brand", "us_a2p_campaign"];
const TOLL_FREE_TYPES: readonly RegistrationType[] = ["us_toll_free"];
const NANP = new Set(["US", "CA"]);
const NANP_TOLL_FREE = /^\+18(00|33|44|55|66|77|88)[0-9]{7}$/;

export type UsRoute = "10dlc" | "toll_free" | "unknown_sender_class" | "not_applicable";

export type UsPolicyRollout = {
  /** Until when senders that existed before enforcement may keep sending unregistered; null: until the operator sets a date. */
  readonly grandfatheredUntil: Date | null;
};

/** Which US route a text takes: from the sender's class and country, and the recipient's country. */
export function usRoute(endpoint: MessagingEndpointRef, senderCountry: string | null, destinationCountry: string | null): UsRoute {
  if (endpoint.senderClass === "toll_free" || (endpoint.kind === "e164" && NANP_TOLL_FREE.test(endpoint.address))) {
    return destinationCountry !== null && NANP.has(destinationCountry) ? "toll_free" : "not_applicable";
  }
  if (senderCountry !== "US" || destinationCountry !== "US") return "not_applicable";
  if (endpoint.senderClass === "long_code" || endpoint.senderClass === "10dlc") return "10dlc";
  if (endpoint.senderClass === "unknown") return "unknown_sender_class";
  return "not_applicable";
}

const refuse = (
  code: JurisdictionPolicyDecision["code"],
  reasons: ComplianceReason[],
  remediation: ComplianceRemediation[] = [],
): JurisdictionPolicyDecision => ({ code, reasons, remediation, retryable: false });

/** Same provider and the same provider account as the sender: never another account's registration. */
function sameAccount(registration: RegistrationSnapshot, endpoint: MessagingEndpointRef): boolean {
  return registration.provider === endpoint.provider
    && registration.providerAccountId !== null && registration.providerAccountId !== undefined
    && registration.providerAccountId === endpoint.providerAccountId;
}

type RouteVerdict = { decision: JurisdictionPolicyDecision | null; useCases: readonly string[]; requirements: ReadinessRequirement[] };

const met = (type: string, id: string | null): ReadinessRequirement => ({ type, status: "met", registrationId: id, reasons: [] });
function requirementOf(type: string, id: string | null, decision: JurisdictionPolicyDecision | null): ReadinessRequirement {
  if (!decision) return met(type, id);
  const status: ReadinessRequirement["status"] = decision.code === "REGISTRATION_PENDING" ? "pending"
    : decision.code === "REGISTRATION_REJECTED" || decision.code === "REGISTRATION_SUSPENDED" ? "blocked"
      : decision.code === "REGISTRATION_REQUIRED" && id === null ? "missing" : "action_required";
  return { type, status, registrationId: id, reasons: decision.reasons.map((reason) => reason.code) };
}

function tenDlc(endpoint: MessagingEndpointRef, registrations: readonly RegistrationSnapshot[], now: Date): RouteVerdict {
  const campaign = registrations.find((registration) => registration.type === "us_a2p_campaign");
  if (!campaign) {
    const missing = refuse("REGISTRATION_REQUIRED", [{ code: "us_a2p_campaign_missing", jurisdiction: "US" }], [{ action: "register_campaign" }]);
    return { decision: missing, useCases: [], requirements: [{ type: "us_a2p_brand", status: "missing", registrationId: null, reasons: [] }, requirementOf("us_a2p_campaign", null, missing), { type: "endpoint_assignment", status: "missing", registrationId: null, reasons: [] }] };
  }
  const ref = { jurisdiction: "US", registrationId: campaign.id, registrationType: campaign.type };
  if (!sameAccount(campaign, endpoint)) {
    const mismatch = refuse("REGISTRATION_REQUIRED", [{ code: "us_registration_account_mismatch", ...ref }],
      endpoint.providerAccountId ? [{ action: "replace_registration", registrationId: campaign.id }] : [{ action: "adopt_provider_account" }]);
    return { decision: mismatch, useCases: [], requirements: [requirementOf("us_a2p_campaign", campaign.id, mismatch)] };
  }
  const brand = registrations.find((registration) => registration.type === "us_a2p_brand" && registration.id === campaign.parentId);
  const brandDecision = !brand
    ? refuse("REGISTRATION_REQUIRED", [{ code: "us_a2p_brand_missing", ...ref }], [{ action: "register_brand" }])
    : !sameAccount(brand, endpoint)
      ? refuse("REGISTRATION_REQUIRED", [{ code: "us_registration_account_mismatch", jurisdiction: "US", registrationId: brand.id, registrationType: brand.type }])
      : registrationRefusal(brand, "US", now);
  const campaignDecision = registrationRefusal(campaign, "US", now);
  const assignment = campaign.assignment ?? "unverified";
  const assignmentDecision = assignment === "confirmed" ? null
    : refuse("POLICY_ACTION_REQUIRED", [{
      code: assignment === "failed" ? "us_a2p_endpoint_assignment_failed" : assignment === "removed" ? "us_a2p_endpoint_assignment_removed" : "us_a2p_endpoint_assignment_pending",
      ...ref,
    }], [{ action: "attach_sender", registrationId: campaign.id }]);
  // Upstream first: an unapproved brand is the reason, whatever the campaign says.
  const decision = brandDecision ?? campaignDecision ?? assignmentDecision;
  return {
    decision,
    useCases: campaign.useCases ?? [],
    requirements: [
      requirementOf("us_a2p_brand", brand?.id ?? null, brandDecision),
      requirementOf("us_a2p_campaign", campaign.id, campaignDecision),
      requirementOf("endpoint_assignment", campaign.id, assignmentDecision),
    ],
  };
}

function tollFree(endpoint: MessagingEndpointRef, registrations: readonly RegistrationSnapshot[], now: Date): RouteVerdict {
  const verifications = registrations.filter((registration) => registration.type === "us_toll_free");
  if (verifications.length === 0) {
    const missing = refuse("REGISTRATION_REQUIRED", [{ code: "us_tfv_missing", jurisdiction: "US" }], [{ action: "submit_toll_free_verification" }]);
    return { decision: missing, useCases: [], requirements: [requirementOf("us_toll_free", null, missing)] };
  }
  const decisions = verifications.map((verification) => {
    const ref = { jurisdiction: "US", registrationId: verification.id, registrationType: verification.type };
    if (!sameAccount(verification, endpoint)) return refuse("REGISTRATION_REQUIRED", [{ code: "us_registration_account_mismatch", ...ref }]);
    if (verification.coversAddress !== endpoint.address) return refuse("REGISTRATION_REQUIRED", [{ code: "us_tfv_number_mismatch", ...ref }]);
    return registrationRefusal(verification, "US", now);
  });
  // Usable if any verification for this very number is.
  const usable = verifications.find((_, index) => decisions[index] === null);
  const decision = usable ? null : worstRefusal(decisions);
  return {
    decision,
    useCases: usable?.useCases ?? [],
    requirements: [requirementOf("us_toll_free", (usable ?? verifications[0])!.id, decision)],
  };
}

export class UsMessagingPolicy implements JurisdictionMessagingPolicy {
  readonly metadata: JurisdictionPolicyMetadata;
  readonly registrationTypes: readonly RegistrationType[] = ["us_business_profile", ...A2P_TYPES, ...TOLL_FREE_TYPES, "us_short_code"];

  constructor(private readonly rollout: UsPolicyRollout) {
    const cited = new Map<string, { title: string; reference: string }>();
    for (const requirement of Object.values(US_REQUIREMENT)) {
      for (const source of activeSources(requirement, EFFECTIVE_FROM)) cited.set(source.id, { title: source.title, reference: source.sourceUrl });
    }
    this.metadata = {
      id: US_POLICY_ID,
      version: US_POLICY_VERSION,
      jurisdiction: "US",
      lifecycle: "active",
      effectiveFrom: EFFECTIVE_FROM,
      effectiveUntil: null,
      enforcement: "enforced",
      verifiedAt: new Date("2026-10-03T00:00:00Z"),
      sourceReferences: [...cited.values()],
    };
  }

  async evaluateOutbound(context: JurisdictionPolicyContext): Promise<JurisdictionPolicyDecision> {
    const { consent, purpose, now } = context;
    // A revocation applies to its purpose; while revoke-all is in effect, any revocation applies to all.
    const revokeAll = requirementInEffect(US_REQUIREMENT.revokeAllUnrelated, now);
    const anyRevoked = Object.values(consent.purposes).some((fact) => fact?.state === "revoked");
    if (consent.purposeSuppressed || (revokeAll && anyRevoked)) {
      return refuse("RECIPIENT_SUPPRESSED", [{ code: "recipient_revoked_purpose", jurisdiction: "US" }], purpose === "unknown" ? [{ action: "set_purpose" }] : []);
    }
    if (context.destinationCountry === "US" && (purpose === "marketing" || purpose === "promotional")
      && requirementInEffect(US_REQUIREMENT.marketingWrittenConsent, now) && !consent.granted) {
      return refuse(consent.certainty === "unknown" ? "CONSENT_UNKNOWN" : "CONSENT_REQUIRED",
        [{ code: "us_marketing_consent_required", jurisdiction: "US" }], [{ action: "record_consent" }]);
    }

    const route = usRoute(context.endpoint, context.senderCountry, context.destinationCountry);
    const verdict = this.route(route, context.endpoint, context.registrations, now);
    if (verdict.decision) {
      if (this.graced(context.endpoint, now, verdict.decision)) {
        return { code: "ALLOW", reasons: [{ code: "us_registration_grace", jurisdiction: "US" }, ...verdict.decision.reasons], remediation: verdict.decision.remediation, retryable: false };
      }
      return verdict.decision;
    }
    if (route === "not_applicable") return { code: "ALLOW", reasons: [{ code: "us_registration_not_applicable", jurisdiction: "US" }], remediation: [], retryable: false };

    const compatibility: UseCaseCompatibility = route === "10dlc"
      ? a2pUseCaseCompatibility(purpose, verdict.useCases[0] ?? null)
      : tollFreeUseCaseCompatibility(purpose, verdict.useCases);
    if (compatibility === "incompatible") {
      return refuse("PURPOSE_UNSUPPORTED", [{ code: "us_use_case_incompatible", jurisdiction: "US" }], [{ action: "set_purpose" }, { action: "register_campaign" }]);
    }
    if (compatibility === "needs_configuration") {
      return refuse("POLICY_ACTION_REQUIRED", [{ code: "us_use_case_unmapped", jurisdiction: "US" }], [{ action: "contact_support" }]);
    }
    const reasons: ComplianceReason[] = [{ code: "us_route_ready", jurisdiction: "US" }];
    if (compatibility === "unknown") reasons.push({ code: "us_purpose_unverified", jurisdiction: "US" });
    return { code: "ALLOW", reasons, remediation: [], retryable: false };
  }

  evaluateSender(context: SenderReadinessContext): JurisdictionPolicyDecision {
    if (!context.endpoint) return { code: "ALLOW", reasons: [], remediation: [], retryable: false };
    // A sender's readiness is judged for the destination its registrations are for: the US.
    const route = usRoute(context.endpoint, context.senderCountry ?? null, "US");
    const verdict = this.route(route, context.endpoint, context.registrations, context.now);
    if (verdict.decision && this.graced(context.endpoint, context.now, verdict.decision)) {
      return { code: "ALLOW", reasons: [{ code: "us_registration_grace", jurisdiction: "US" }, ...verdict.decision.reasons], remediation: verdict.decision.remediation, retryable: false };
    }
    if (verdict.decision) return verdict.decision;
    return { code: "ALLOW", reasons: [{ code: route === "not_applicable" ? "us_registration_not_applicable" : "us_route_ready", jurisdiction: "US" }], remediation: [], retryable: false };
  }

  /** The checklist for a sender's route: what is met, what is pending, what is missing. */
  requirements(context: SenderReadinessContext): { route: UsRoute; requirements: ReadinessRequirement[] } {
    if (!context.endpoint) return { route: "not_applicable", requirements: [] };
    const route = usRoute(context.endpoint, context.senderCountry ?? null, "US");
    return { route, requirements: this.route(route, context.endpoint, context.registrations, context.now).requirements };
  }

  private route(route: UsRoute, endpoint: MessagingEndpointRef, registrations: readonly RegistrationSnapshot[], now: Date): RouteVerdict {
    switch (route) {
      case "10dlc":
        return tenDlc(endpoint, registrations, now);
      case "toll_free":
        return tollFree(endpoint, registrations, now);
      case "unknown_sender_class": {
        const unknown = refuse("POLICY_ACTION_REQUIRED", [{ code: "us_sender_class_unknown", jurisdiction: "US" }], [{ action: "verify_sender_class" }]);
        return { decision: unknown, useCases: [], requirements: [{ type: "sender_class", status: "action_required", registrationId: null, reasons: ["us_sender_class_unknown"] }] };
      }
      case "not_applicable":
        return { decision: null, useCases: [], requirements: [] };
    }
  }

  /**
   * A sender that existed before enforcement, inside the operator's grace period -- for what it has
   * not done yet (no registration, one still in review), never for what the provider refused: a
   * rejected or suspended registration stops it as it stops anyone.
   */
  private graced(endpoint: MessagingEndpointRef, now: Date, decision: JurisdictionPolicyDecision): boolean {
    if (decision.code === "REGISTRATION_REJECTED" || decision.code === "REGISTRATION_SUSPENDED") return false;
    if (!endpoint.complianceGrandfatheredAt) return false;
    return this.rollout.grandfatheredUntil === null || now.getTime() < this.rollout.grandfatheredUntil.getTime();
  }
}

/** The phase 2 skeleton, kept so the decisions it made stay explainable; never selected again. */
export function supersededUsSkeleton(): RuleBasedMessagingPolicy {
  return new RuleBasedMessagingPolicy(
    {
      id: "us-sms-base", version: "2026-10-03.skeleton", jurisdiction: "US", lifecycle: "superseded",
      effectiveFrom: null, effectiveUntil: EFFECTIVE_FROM, enforcement: "legacy_compatible", verifiedAt: null, sourceReferences: [],
    },
    ["us_a2p_brand", "us_a2p_campaign", "us_toll_free", "us_short_code"],
    { registrationRequirement: "when_linked", refusedPurposes: [], purposesRequiringConsent: [] },
  );
}

/** Purposes whose consent rule this policy enforces for US recipients (for docs and tests). */
export const US_CONSENT_GATED_PURPOSES: readonly MessagingPurpose[] = ["marketing", "promotional"];
