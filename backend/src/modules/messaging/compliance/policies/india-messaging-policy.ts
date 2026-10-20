import type { ComplianceReason, ComplianceReasonCode, ComplianceRemediation } from "../compliance-domain.js";
import type { ConsentEvent } from "../consent-ledger.js";
import { recipientOwned } from "../consent-ledger.js";
import { categoryCompatibility, headerCategoryFor } from "../india/india-template.js";
import { indiaFactsOf, type IndiaRouteFacts, type IndiaSendFacts } from "../india/india-send-facts.js";
import {
  RuleBasedMessagingPolicy, registrationRefusal,
  type JurisdictionMessagingPolicy, type JurisdictionPolicyContext, type JurisdictionPolicyDecision, type JurisdictionPolicyMetadata,
  type ReadinessRequirement, type SenderReadinessContext,
} from "../jurisdiction-policy.js";
import type { RegistrationSnapshot, RegistrationType } from "../registration-domain.js";
import type { IndiaTemplateCategory } from "../../../../common/db/schema.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
import { activeIndiaSources, INDIA_REQUIREMENT, indiaRequirementInEffect } from "./india-policy-sources.js";

/**
 * The India messaging policy (SMS phase 4A), enforced. Each rule cites a requirement in
 * `india-policy-sources.ts`; a rule whose source is not in effect is not applied. The Third
 * Amendment 2026 is recorded there as `future` (its Gazette date unverified), so nothing here
 * applies it.
 *
 * The domestic route (TCCCPR 2018 as amended 2025, and the TRAI Directions on variables):
 *  - an Indian recipient is texted only from a registered Header (an endpoint of class
 *    `dlt_header`); any other sender -- a US number, an Indian long code -- is refused, never
 *    "routed internationally" instead;
 *  - a Header is never used for a recipient outside India;
 *  - the Header's Principal Entity and the Header itself are registered and approved, by a verified
 *    source; the Header is active on the DLT platform (unused for ninety days is deactivated);
 *  - the body is rendered from a registered Content Template of that very Header, never written
 *    free-form; the template is approved, active, its category matches the Header's and the send's
 *    stated purpose; every value fits its pre-tagged slot and links and callback numbers are
 *    whitelisted;
 *  - a service message under explicit consent needs that consent in the ledger, recorded through
 *    the template's registered Consent Template and no older than seven days; a business may not
 *    re-acquire consent within ninety days of the recipient revoking it;
 *  - the route has a registered Telemarketer chain of at most two (one aggregator, one delivery),
 *    and is verified ready.
 *
 * Preferences (the DND categories) are scrubbed by the Access Provider, which holds them; Acalys
 * does not, so it never claims a recipient "allows" a category -- an allowed decision says the
 * preference check is the Access Provider's.
 *
 * Provider-neutral: no provider is named here. Which provider delivers is the route's business;
 * when none can yet, the send is judged in full and then refused for the missing transport.
 */

export const INDIA_POLICY_ID = "in-sms";
/** The phase 4A version; later versions are in `INDIA_POLICY_VERSIONS`. */
export const INDIA_POLICY_VERSION = "2026-10-05.1";
// 00:00 IST on 5 October 2026: India's day, not UTC's.
const EFFECTIVE_FROM = new Date("2026-10-04T18:30:00Z");

/**
 * One released version of the India policy: when it starts (00:00 IST) and which of the rules
 * added after phase 4A it applies. A released version is never edited; a change of rule is a new
 * version, and the registry selects by evaluation time (the database's clock).
 */
export type IndiaPolicyVersion = {
  readonly version: string;
  readonly effectiveFrom: Date;
  readonly verifiedAt: Date;
  /**
   * The categories a recorded network preference refusal holds back, for its lifetime (owner
   * decision 2026-10-21: the refused text's own category, seven days; never transactional,
   * implicit service or government). Empty: observations are recorded and change nothing.
   */
  readonly preferenceHoldCategories: readonly IndiaTemplateCategory[];
};

export const INDIA_POLICY_VERSIONS = {
  /** Phase 4A: DLT domain, no transport. */
  dlt: { version: INDIA_POLICY_VERSION, effectiveFrom: EFFECTIVE_FROM, verifiedAt: new Date("2026-10-05T00:00:00Z"), preferenceHoldCategories: [] },
  /** Phase 4B: a delivery provider reports preference refusals; promotional and explicit-consent service texts are held back. */
  transport: {
    version: "2026-10-21.1", effectiveFrom: new Date("2026-10-20T18:30:00Z"), verifiedAt: new Date("2026-10-21T00:00:00Z"),
    preferenceHoldCategories: ["promotional", "service_explicit"],
  },
  /**
   * The Third Amendment 2026, first stage (00:00 IST 29 October 2026): BLOCK PROMO blocks
   * promotional content only (Schedule II Note-3), so a preference refusal holds back promotional
   * texts only. Its second stage (28 November) and Annexure (28 December) change no SMS rule
   * Acalys applies, so they add no version.
   */
  thirdAmendment: {
    version: "2026-10-29.1", effectiveFrom: new Date("2026-10-28T18:30:00Z"), verifiedAt: new Date("2026-10-21T00:00:00Z"),
    preferenceHoldCategories: ["promotional"],
  },
} as const satisfies Record<string, IndiaPolicyVersion>;

const DAY_MS = 86_400_000;
const EXPLICIT_CONSENT_VALIDITY_MS = 7 * DAY_MS;
const REACQUISITION_WAIT_MS = 90 * DAY_MS;
const MAX_TELEMARKETERS = 2;

/** The ledger evidence type a consent recorded through an India Consent Template carries. */
export const INDIA_CONSENT_EVIDENCE_TYPE = "india_consent_template";

export const INDIA_DELIVERY_PROVIDER_REQUIRED = "INDIA_DELIVERY_PROVIDER_REQUIRED";

const INDIA_TYPES: readonly RegistrationType[] = [
  "india_principal_entity", "india_header", "india_content_template", "india_consent_template", "india_telemarketer_chain",
];

const decision = (
  code: JurisdictionPolicyDecision["code"],
  reason: ComplianceReasonCode,
  remediation: ComplianceRemediation[] = [],
  extra: Omit<ComplianceReason, "code" | "jurisdiction"> = {},
): JurisdictionPolicyDecision => ({ code, reasons: [{ code: reason, jurisdiction: "IN", ...extra }], remediation, retryable: false });

/** A typed record's registration, refused in India's own words where the generic ones are vague. */
function recordRefusal(registration: RegistrationSnapshot, now: Date, pending: ComplianceReasonCode, remediation: ComplianceRemediation[]): JurisdictionPolicyDecision | null {
  const refusal = registrationRefusal(registration, "IN", now);
  if (!refusal) return null;
  if (refusal.code === "REGISTRATION_PENDING") {
    return decision("REGISTRATION_PENDING", pending, [], { registrationId: registration.id, registrationType: registration.type });
  }
  return refusal.remediation.length > 0 ? refusal : { ...refusal, remediation };
}

/** The sender's own part of the route: PE, Header, chain and route, upstream first. */
function senderRoute(endpoint: MessagingEndpointRef, facts: IndiaSendFacts, now: Date): { decision: JurisdictionPolicyDecision | null; requirements: ReadinessRequirement[] } {
  const requirements: ReadinessRequirement[] = [];
  const add = (type: string, id: string | null, refused: JurisdictionPolicyDecision | null, missing = false) => {
    requirements.push({
      type,
      registrationId: id,
      status: !refused ? "met" : missing ? "missing"
        : refused.code === "REGISTRATION_PENDING" ? "pending"
          : refused.code === "REGISTRATION_REJECTED" || refused.code === "REGISTRATION_SUSPENDED" ? "blocked" : "action_required",
      reasons: refused ? refused.reasons.map((reason) => reason.code) : [],
    });
    return refused;
  };

  if (endpoint.senderClass !== "dlt_header" || !facts.header) {
    const refused = decision("REGISTRATION_REQUIRED", endpoint.senderClass === "dlt_header" ? "india_header_required" : "india_sender_not_dlt_header", [{ action: "register_header" }]);
    add("india_principal_entity", null, decision("REGISTRATION_REQUIRED", "india_principal_entity_required"), true);
    add("india_header", null, refused, true);
    add("india_telemarketer_chain", null, decision("REGISTRATION_REQUIRED", "india_telemarketer_chain_required"), true);
    add("india_route", null, decision("REGISTRATION_REQUIRED", "india_route_required"), true);
    return { decision: refused, requirements };
  }
  const { header, principalEntity } = facts;

  const peRefusal = !principalEntity || principalEntity.id !== header.principalEntityId
    ? decision("REGISTRATION_REQUIRED", "india_principal_entity_required", [{ action: "register_principal_entity" }])
    : recordRefusal(principalEntity.registration, now, "india_principal_entity_pending", [{ action: "complete_registration", registrationId: principalEntity.registration.id }]);
  add("india_principal_entity", principalEntity?.registration.id ?? null, peRefusal, !principalEntity);

  const headerRefusal = recordRefusal(header.registration, now, "india_header_pending", [{ action: "complete_registration", registrationId: header.registration.id }])
    ?? (header.activityState !== "active" && indiaRequirementInEffect(INDIA_REQUIREMENT.unusedDeactivation, now)
      ? decision(header.activityState === "temporarily_deactivated" ? "POLICY_ACTION_REQUIRED" : "REGISTRATION_SUSPENDED", "india_header_inactive",
        [{ action: "contact_support", registrationId: header.registration.id }], { registrationId: header.registration.id, registrationType: "india_header" })
      : null);
  add("india_header", header.registration.id, headerRefusal);

  const { refusal: chainRefusal, routeRefusal } = routeRefusals(facts.route, header.principalEntityId, now);
  add("india_telemarketer_chain", facts.route?.chain?.registration.id ?? null, chainRefusal, !facts.route?.chain);
  add("india_route", facts.route?.id ?? null, routeRefusal, !facts.route);

  return { decision: peRefusal ?? headerRefusal ?? chainRefusal ?? routeRefusal, requirements };
}

function routeRefusals(route: IndiaRouteFacts | null, principalEntityId: string, now: Date) {
  if (!route || route.principalEntityId !== principalEntityId) {
    const missing = decision("REGISTRATION_REQUIRED", "india_route_required", [{ action: "configure_route" }]);
    return { refusal: decision("REGISTRATION_REQUIRED", "india_telemarketer_chain_required", [{ action: "register_telemarketer_chain" }]), routeRefusal: missing };
  }
  const chain = route.chain;
  let refusal: JurisdictionPolicyDecision | null;
  if (!chain || chain.principalEntityId !== principalEntityId || chain.hops.length === 0) {
    refusal = decision("REGISTRATION_REQUIRED", "india_telemarketer_chain_required", [{ action: "register_telemarketer_chain" }]);
  } else if (indiaRequirementInEffect(INDIA_REQUIREMENT.telemarketerChainLimit, now) && !chainWithinLimit(chain.hops)) {
    refusal = decision("POLICY_ACTION_REQUIRED", "india_telemarketer_chain_too_long", [{ action: "register_telemarketer_chain" }], { registrationId: chain.registration.id, registrationType: "india_telemarketer_chain" });
  } else {
    refusal = recordRefusal(chain.registration, now, "india_telemarketer_chain_pending", [{ action: "complete_registration", registrationId: chain.registration.id }]);
  }
  // Ready only on verified evidence; the database holds the same rule.
  const verified = route.status === "ready" && route.statusSource !== "customer" && route.verifiedAt !== null;
  const routeRefusal = verified ? null
    : route.status === "pending" ? decision("REGISTRATION_PENDING", "india_route_not_ready")
      : route.status === "blocked" ? decision("REGISTRATION_SUSPENDED", "india_route_not_ready", [{ action: "contact_support" }])
        : decision("POLICY_ACTION_REQUIRED", "india_route_not_ready", [{ action: "configure_route" }]);
  return { refusal, routeRefusal };
}

/** At most two Telemarketers: one aggregator and one delivery (2025 amendment, reg. 22(1)(e)). */
function chainWithinLimit(hops: readonly { function: "aggregator" | "delivery" }[]): boolean {
  if (hops.length > MAX_TELEMARKETERS) return false;
  const aggregators = hops.filter((hop) => hop.function === "aggregator").length;
  const delivery = hops.filter((hop) => hop.function === "delivery").length;
  return aggregators <= 1 && delivery <= 1;
}

/**
 * Explicit consent for a service message: a grant in the ledger for this purpose (or in general),
 * recorded through this template's Consent Template, still in effect, at most seven days old.
 * Re-acquisition: a grant the business recorded within ninety days of the recipient's own
 * revocation does not count (the recipient may opt back in themselves at any time).
 */
function explicitConsentRefusal(context: JurisdictionPolicyContext, consentTemplateId: string): JurisdictionPolicyDecision | null {
  const { consentEvents, purpose, now } = context;
  const applies = (event: ConsentEvent) => event.purpose === null || purpose === "unknown" || event.purpose === purpose;
  const superseded = new Set(consentEvents.filter((event) => event.kind === "superseded" && event.supersedesEventId).map((event) => event.supersedesEventId!));
  const effective = consentEvents.filter((event) => !superseded.has(event.id) && event.kind !== "superseded" && event.effectiveAt.getTime() <= now.getTime() && applies(event))
    .sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime() || (a.recordedAt.getTime() - b.recordedAt.getTime()));
  const lastRevocation = effective.filter((event) => event.kind === "revoked" && recipientOwned(event.actorType)).at(-1) ?? null;
  const grant = effective.filter((event) => event.kind === "granted" || event.kind === "imported").at(-1) ?? null;
  const laterStop = grant ? effective.some((event) => (event.kind === "revoked" || event.kind === "expired") && event.effectiveAt.getTime() >= grant.effectiveAt.getTime() && event.id !== grant.id) : false;
  const valid = grant !== null && !laterStop
    && grant.evidenceType === INDIA_CONSENT_EVIDENCE_TYPE && grant.evidenceReference === consentTemplateId
    && (grant.expiresAt === null || grant.expiresAt.getTime() > now.getTime())
    && (!indiaRequirementInEffect(INDIA_REQUIREMENT.serviceExplicitConsent, now) || now.getTime() - grant.effectiveAt.getTime() <= EXPLICIT_CONSENT_VALIDITY_MS);
  if (valid && lastRevocation && !recipientOwned(grant!.actorType)
    && indiaRequirementInEffect(INDIA_REQUIREMENT.consentReacquisitionWait, now)
    && grant!.effectiveAt.getTime() - lastRevocation.effectiveAt.getTime() < REACQUISITION_WAIT_MS) {
    return decision("CONSENT_REQUIRED", "india_consent_reacquisition_wait", []);
  }
  if (valid) return null;
  return decision("CONSENT_REQUIRED", "india_consent_required", [{ action: "acquire_consent" }]);
}

const VARIABLE_REASON: Readonly<Record<string, ComplianceReasonCode>> = {
  variable_missing: "india_template_variable_missing",
  variable_type_mismatch: "india_template_variable_type_mismatch",
  resource_not_whitelisted: "india_template_resource_not_whitelisted",
};

export class IndiaMessagingPolicy implements JurisdictionMessagingPolicy {
  readonly metadata: JurisdictionPolicyMetadata;
  readonly registrationTypes = INDIA_TYPES;
  private readonly preferenceHold: ReadonlySet<string>;

  constructor(private readonly release: IndiaPolicyVersion = INDIA_POLICY_VERSIONS.dlt) {
    const cited = new Map<string, { title: string; reference: string }>();
    for (const requirement of Object.values(INDIA_REQUIREMENT)) {
      for (const source of activeIndiaSources(requirement, release.effectiveFrom)) cited.set(source.id, { title: source.title, reference: source.sourceUrl });
    }
    this.preferenceHold = new Set(release.preferenceHoldCategories);
    this.metadata = {
      id: INDIA_POLICY_ID,
      version: release.version,
      jurisdiction: "IN",
      lifecycle: "active",
      effectiveFrom: release.effectiveFrom,
      effectiveUntil: null,
      enforcement: "enforced",
      verifiedAt: release.verifiedAt,
      sourceReferences: [...cited.values()],
    };
  }

  missingTransport(endpoint: MessagingEndpointRef) {
    // Only a registered Header waits for a provider; any other Indian sender is refused as always.
    return endpoint.senderClass === "dlt_header"
      ? { code: INDIA_DELIVERY_PROVIDER_REQUIRED, message: "This India sender's compliance checks pass, but no delivery provider for India is available yet. Nothing was sent." }
      : null;
  }

  async evaluateOutbound(context: JurisdictionPolicyContext): Promise<JurisdictionPolicyDecision> {
    const { consent, purpose, now, endpoint } = context;
    if (consent.purposeSuppressed) {
      return { code: "RECIPIENT_SUPPRESSED", reasons: [{ code: "recipient_revoked_purpose", jurisdiction: "IN" }], remediation: purpose === "unknown" ? [{ action: "set_purpose" }] : [], retryable: false };
    }
    const domesticRecipient = context.destinationCountry === "IN";
    if (!domesticRecipient) {
      // A Header is a domestic identity; Indian rules on commercial texts are about Indian recipients.
      if (endpoint.senderClass === "dlt_header") return decision("DESTINATION_UNSUPPORTED", "india_destination_not_domestic");
      return { code: "ALLOW", reasons: [{ code: "india_not_applicable", jurisdiction: "IN" }], remediation: [], retryable: false };
    }

    const facts = indiaFactsOf(context.jurisdictionFacts.IN);
    const route = senderRoute(endpoint, facts, now);
    // Upstream first: the sender's registrations, before the message.
    const { header } = facts;
    const senderRegistered = header !== null && route.requirements.slice(0, 2).every((requirement) => requirement.status === "met");
    if (!senderRegistered) return route.decision!;

    const use = context.content.template;
    if (!use) return decision("POLICY_ACTION_REQUIRED", "india_freeform_sms_not_allowed", [{ action: "use_registered_template" }]);
    const template = facts.template;
    if (!template || template.id !== use.id) return decision("REGISTRATION_REQUIRED", "india_template_required", [{ action: "register_content_template" }]);
    const templateRef = { registrationId: template.registration.id, registrationType: "india_content_template" as const };
    if (template.headerId !== header!.id || template.principalEntityId !== header!.principalEntityId) {
      return decision("POLICY_ACTION_REQUIRED", "india_template_header_mismatch", [{ action: "use_registered_template" }], templateRef);
    }
    const templateRefusal = recordRefusal(template.registration, now, "india_template_pending", [{ action: "complete_registration", registrationId: template.registration.id }]);
    if (templateRefusal) return templateRefusal;
    if (!template.contentFrozen) return decision("REGISTRATION_PENDING", "india_template_pending", [], templateRef);
    if (template.activityState !== "active" && indiaRequirementInEffect(INDIA_REQUIREMENT.unusedDeactivation, now)) {
      return decision(template.activityState === "suspended" || template.activityState === "blacklisted" ? "REGISTRATION_SUSPENDED" : "POLICY_ACTION_REQUIRED",
        "india_template_inactive", [{ action: "contact_support", registrationId: template.registration.id }], templateRef);
    }
    if (headerCategoryFor(template.category) !== header!.category) {
      return decision("POLICY_ACTION_REQUIRED", "india_header_category_mismatch", [{ action: "use_registered_template" }], templateRef);
    }
    const compatibility = categoryCompatibility(purpose, template.category);
    if (compatibility === "incompatible") return decision("PURPOSE_UNSUPPORTED", "india_template_category_mismatch", [{ action: "set_purpose" }, { action: "use_registered_template" }], templateRef);
    if (compatibility === "needs_configuration") return decision("POLICY_ACTION_REQUIRED", "india_template_category_needs_configuration", [{ action: "set_purpose" }], templateRef);

    if (use.problems.length > 0 && indiaRequirementInEffect(INDIA_REQUIREMENT.variableTagValidation, now)) {
      // One reason, the first problem in slot order; the slot is named, its value never is.
      const [first] = use.problems;
      const reason = VARIABLE_REASON[first!.code] ?? "india_template_variable_invalid";
      return decision("POLICY_ACTION_REQUIRED", reason,
        [{ action: reason === "india_template_resource_not_whitelisted" ? "whitelist_resource" : "correct_template_variables" }], templateRef);
    }

    if (template.category === "service_explicit") {
      if (!template.consentTemplate) return decision("REGISTRATION_REQUIRED", "india_consent_template_required", [{ action: "register_consent_template" }], templateRef);
      const consentTemplateRefusal = recordRefusal(template.consentTemplate.registration, now, "india_consent_template_required", [{ action: "complete_registration", registrationId: template.consentTemplate.registration.id }]);
      if (consentTemplateRefusal) return consentTemplateRefusal;
      const consentRefusal = explicitConsentRefusal(context, template.consentTemplate.id);
      if (consentRefusal) return consentRefusal;
    }

    // A network preference refusal a provider reported for this recipient and this very category,
    // unexpired: the same text would be refused again, so it is held back until the observation
    // lapses. Only the categories this version names; never a consent revocation.
    if (this.preferenceHold.has(template.category)
      && facts.preferenceObservations?.some((observation) => observation.category === template.category && observation.expiresAt.getTime() > now.getTime())) {
      return { code: "POLICY_ACTION_REQUIRED", reasons: [{ code: "india_recipient_preference_blocked", jurisdiction: "IN" }], remediation: [], retryable: true };
    }

    if (route.decision) return route.decision;
    const reasons: ComplianceReason[] = [{ code: "india_route_ready", jurisdiction: "IN" }];
    if (template.category !== "government" && indiaRequirementInEffect(INDIA_REQUIREMENT.preferenceScrubbing, now)) {
      reasons.push({ code: "india_preference_scrubbed_by_access_provider", jurisdiction: "IN" });
    }
    return { code: "ALLOW", reasons, remediation: [], retryable: false };
  }

  evaluateSender(context: SenderReadinessContext): JurisdictionPolicyDecision {
    if (!context.endpoint) return { code: "ALLOW", reasons: [], remediation: [], retryable: false };
    const verdict = senderRoute(context.endpoint, indiaFactsOf(context.jurisdictionFacts), context.now);
    return verdict.decision ?? { code: "ALLOW", reasons: [{ code: "india_route_ready", jurisdiction: "IN" }], remediation: [], retryable: false };
  }

  requirements(context: SenderReadinessContext): { route: string; requirements: ReadinessRequirement[] } {
    if (!context.endpoint) return { route: "not_applicable", requirements: [] };
    return { route: "india_dlt_domestic", requirements: senderRoute(context.endpoint, indiaFactsOf(context.jurisdictionFacts), context.now).requirements };
  }
}

/**
 * The phase 2 skeleton, unchanged in its rules, kept so the decisions it made stay explainable;
 * superseded from the enforced version's start and never selected again.
 */
export function supersededIndiaSkeleton(): RuleBasedMessagingPolicy {
  return new RuleBasedMessagingPolicy(
    {
      id: "in-sms-base", version: "2026-10-03.skeleton", jurisdiction: "IN", lifecycle: "superseded",
      effectiveFrom: null, effectiveUntil: EFFECTIVE_FROM, enforcement: "legacy_compatible", verifiedAt: null, sourceReferences: [],
    },
    INDIA_TYPES,
    { registrationRequirement: "when_linked", refusedPurposes: [], purposesRequiringConsent: [] },
  );
}
