import type {
  ComplianceDecisionCode, ComplianceReason, ComplianceRemediation, MessagingComplianceContext,
} from "./compliance-domain.js";
import type { MessagingEndpointRef } from "../sms-domain.js";
import { registrationUsable, type RegistrationSnapshot, type RegistrationType } from "./registration-domain.js";

/**
 * A jurisdiction's messaging rules, as a versioned, pluggable policy (SMS phase 2B).
 *
 * Country rules live in policies and nowhere else: not in the messaging service, not in a provider
 * adapter. Each policy says which version it is, when it applies, whether it enforces or only
 * keeps legacy behaviour, and where its rules come from -- so any decision can be explained later
 * by the exact version that made it.
 */

/** Whether a policy applies now. Publication is not effect: `future` has a start date still ahead. */
export type PolicyLifecycle = "active" | "future" | "superseded" | "disabled";

export type PolicySourceReference = { readonly title: string; readonly reference: string };

export type JurisdictionPolicyMetadata = {
  readonly id: string;
  readonly version: string;
  /** ISO 3166-1 alpha-2, or `*` for the default. */
  readonly jurisdiction: string;
  readonly lifecycle: PolicyLifecycle;
  readonly effectiveFrom: Date | null;
  readonly effectiveUntil: Date | null;
  /**
   * `legacy_compatible`: keeps what Acalys did before the policy existed, adding only what the
   * customer explicitly configured (a linked registration). `enforced`: the jurisdiction's rules
   * apply whatever the configuration. Legacy is not a claim that anything is legally compliant.
   */
  readonly enforcement: "legacy_compatible" | "enforced";
  /** When someone last checked the rules against their authoritative sources; null: never. */
  readonly verifiedAt: Date | null;
  readonly sourceReferences: readonly PolicySourceReference[];
};

export type JurisdictionPolicyContext = MessagingComplianceContext & { readonly jurisdiction: string };

export type JurisdictionPolicyDecision = {
  readonly code: ComplianceDecisionCode;
  readonly reasons: readonly ComplianceReason[];
  readonly remediation: readonly ComplianceRemediation[];
  readonly retryable: boolean;
};

/** A sender alone, without a recipient or a message: what readiness is judged from. */
export type SenderReadinessContext = {
  readonly jurisdiction: string;
  readonly registrations: readonly RegistrationSnapshot[];
  readonly now: Date;
  /** The sender itself, when the caller has it (a jurisdiction's routes depend on its class). */
  readonly endpoint?: MessagingEndpointRef;
  readonly senderCountry?: string | null;
  /** The sender's own jurisdiction facts (see `JurisdictionFactsGatherer`), when it has a gatherer. */
  readonly jurisdictionFacts?: unknown;
};

/** One requirement of a sender's route, for a readiness checklist. Facts only; the decision is the policy's. */
export type ReadinessRequirement = {
  readonly type: string;
  readonly status: "met" | "pending" | "action_required" | "blocked" | "missing";
  readonly registrationId: string | null;
  readonly reasons: readonly string[];
};

export interface JurisdictionMessagingPolicy {
  readonly metadata: JurisdictionPolicyMetadata;
  /** The registration kinds this jurisdiction knows; others linked to an endpoint are not its business. */
  readonly registrationTypes: readonly RegistrationType[];
  evaluateOutbound(context: JurisdictionPolicyContext): Promise<JurisdictionPolicyDecision>;
  /** Whether this sender could send at all under this policy (registration); ALLOW says nothing about recipients. */
  evaluateSender(context: SenderReadinessContext): JurisdictionPolicyDecision;
  /** The checklist of the sender's route, for policies that have routes. */
  requirements?(context: SenderReadinessContext): { route: string; requirements: ReadinessRequirement[] };
  /**
   * For a jurisdiction whose senders exist before any provider can carry them: a send from such a
   * sender of this country, whose provider has no implemented transport, is still judged by this
   * policy (a transport preflight), and then refused with the error returned here -- never sent,
   * never recorded as a message. Null (or absent): the send is refused as not implemented before
   * any policy runs, as for every other sender.
   */
  missingTransport?(endpoint: MessagingEndpointRef): { readonly code: string; readonly message: string } | null;
}

/** Whether a policy is in effect at `now`. */
export function policyInEffect(metadata: JurisdictionPolicyMetadata, now: Date): boolean {
  if (metadata.lifecycle !== "active") return false;
  if (metadata.effectiveFrom && metadata.effectiveFrom.getTime() > now.getTime()) return false;
  if (metadata.effectiveUntil && metadata.effectiveUntil.getTime() <= now.getTime()) return false;
  return true;
}

/**
 * The one place a jurisdiction is mapped to its policy. A jurisdiction with no policy of its own
 * falls back to the default (`*`) -- unless it is listed as requiring its own, when there is no
 * fallback and the send fails closed as POLICY_UNAVAILABLE.
 */
export class JurisdictionPolicyRegistry {
  private readonly policies: readonly JurisdictionMessagingPolicy[];
  private readonly requireOwnPolicy: ReadonlySet<string>;

  constructor(policies: readonly JurisdictionMessagingPolicy[], options: { requireOwnPolicy?: readonly string[] } = {}) {
    const seen = new Set<string>();
    for (const policy of policies) {
      const key = `${policy.metadata.id}@${policy.metadata.version}`;
      if (seen.has(key)) throw new Error(`Messaging policy ${key} is registered twice.`);
      seen.add(key);
    }
    this.policies = policies;
    this.requireOwnPolicy = new Set(options.requireOwnPolicy ?? []);
  }

  /** The policy in effect for a jurisdiction at `now`, or null when none may decide. */
  resolve(jurisdiction: string, now: Date): JurisdictionMessagingPolicy | null {
    const own = this.inEffect(jurisdiction, now);
    if (own) return own;
    if (this.requireOwnPolicy.has(jurisdiction)) return null;
    return this.inEffect("*", now);
  }

  list(): readonly JurisdictionMessagingPolicy[] {
    return this.policies;
  }

  private inEffect(jurisdiction: string, now: Date): JurisdictionMessagingPolicy | null {
    // Several in effect at once is a configuration mistake; the latest start wins, deterministically.
    const candidates = this.policies.filter((policy) => policy.metadata.jurisdiction === jurisdiction && policyInEffect(policy.metadata, now));
    candidates.sort((a, b) => (b.metadata.effectiveFrom?.getTime() ?? 0) - (a.metadata.effectiveFrom?.getTime() ?? 0)
      || (a.metadata.version < b.metadata.version ? 1 : -1));
    return candidates[0] ?? null;
  }
}

/** How a policy treats registration: not at all, only where the customer linked one, or always. */
export type RegistrationRequirement = "none" | "when_linked" | "required";

const ALLOW_DECISION: JurisdictionPolicyDecision = { code: "ALLOW", reasons: [], remediation: [], retryable: false };

/**
 * The registration part of a policy, shared by every jurisdiction: of the registrations linked to
 * the endpoint, those of the kinds this policy knows must all be usable (approved, by a verified
 * source, not lapsed). The worst one decides, in a fixed order, so the answer never depends on
 * row order.
 */
export function evaluateRegistrations(
  registrations: readonly RegistrationSnapshot[],
  types: readonly RegistrationType[],
  requirement: RegistrationRequirement,
  jurisdiction: string,
  now: Date,
): JurisdictionPolicyDecision | null {
  if (requirement === "none") return null;
  const relevant = registrations.filter((registration) => types.includes(registration.type))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  if (relevant.length === 0) {
    if (requirement === "when_linked") return null;
    return {
      code: "REGISTRATION_REQUIRED",
      reasons: [{ code: "registration_missing", jurisdiction }],
      remediation: [{ action: "link_registration" }],
      retryable: false,
    };
  }
  const refusal = (registration: RegistrationSnapshot) => registrationRefusal(registration, jurisdiction, now);
  return worstRefusal(relevant.map(refusal));
}

/** Refusals ordered worst first, so several registrations decide the same way whatever their order. */
const SEVERITY: readonly string[] = ["REGISTRATION_REJECTED", "REGISTRATION_SUSPENDED", "REGISTRATION_REQUIRED", "POLICY_ACTION_REQUIRED", "REGISTRATION_PENDING"];

export function worstRefusal(decisions: ReadonlyArray<JurisdictionPolicyDecision | null>): JurisdictionPolicyDecision | null {
  const refusals = decisions.filter((decision): decision is JurisdictionPolicyDecision => decision !== null);
  refusals.sort((a, b) => SEVERITY.indexOf(a.code) - SEVERITY.indexOf(b.code));
  return refusals[0] ?? null;
}

/**
 * Why one registration cannot be relied on now, or null when it can: approved by a verified
 * source and not lapsed. The one definition of "usable" every policy applies.
 */
export function registrationRefusal(registration: RegistrationSnapshot, jurisdiction: string, now: Date): JurisdictionPolicyDecision | null {
  const ref = { jurisdiction, registrationId: registration.id, registrationType: registration.type };
  const lapsed = registration.expiresAt !== null && registration.expiresAt.getTime() <= now.getTime();
  switch (registration.status) {
    case "rejected":
      return { code: "REGISTRATION_REJECTED", reasons: [{ code: "registration_rejected", ...ref }], remediation: [{ action: "replace_registration", registrationId: registration.id }], retryable: false };
    case "suspended":
      return { code: "REGISTRATION_SUSPENDED", reasons: [{ code: "registration_suspended", ...ref }], remediation: [{ action: "contact_support", registrationId: registration.id }], retryable: false };
    case "expired":
    case "cancelled":
      return { code: "REGISTRATION_REQUIRED", reasons: [{ code: registration.status === "expired" ? "registration_expired" : "registration_cancelled", ...ref }], remediation: [{ action: "replace_registration", registrationId: registration.id }], retryable: false };
    case "submitted":
    case "pending":
      return { code: "REGISTRATION_PENDING", reasons: [{ code: "registration_pending", ...ref }], remediation: [], retryable: false };
    case "draft":
    case "action_required":
      return { code: "POLICY_ACTION_REQUIRED", reasons: [{ code: registration.status === "draft" ? "registration_draft" : "registration_action_required", ...ref }], remediation: [{ action: "complete_registration", registrationId: registration.id }], retryable: false };
    case "approved":
      if (lapsed) return { code: "REGISTRATION_REQUIRED", reasons: [{ code: "registration_expired", ...ref }], remediation: [{ action: "replace_registration", registrationId: registration.id }], retryable: false };
      if (!registrationUsable(registration, now)) return { code: "REGISTRATION_PENDING", reasons: [{ code: "registration_unverified", ...ref }], remediation: [], retryable: false };
      return null;
  }
}

/**
 * The framework every policy in this phase is built from: purpose suppression, which purposes it
 * accepts, which need a recorded grant, and how registration is treated. A later phase's real US
 * or India rules are new versions with these settings changed, or policies of their own.
 */
export type BasePolicyRules = {
  readonly registrationRequirement: RegistrationRequirement;
  /** Purposes this policy refuses outright; empty: every purpose is accepted. */
  readonly refusedPurposes: readonly string[];
  /** Purposes that need a recorded grant in effect; empty: none (legacy behaviour). */
  readonly purposesRequiringConsent: readonly string[];
};

export class RuleBasedMessagingPolicy implements JurisdictionMessagingPolicy {
  constructor(
    readonly metadata: JurisdictionPolicyMetadata,
    readonly registrationTypes: readonly RegistrationType[],
    private readonly rules: BasePolicyRules,
  ) {}

  async evaluateOutbound(context: JurisdictionPolicyContext): Promise<JurisdictionPolicyDecision> {
    const { consent, purpose, jurisdiction } = context;
    if (consent.purposeSuppressed) {
      return {
        code: "RECIPIENT_SUPPRESSED",
        reasons: [{ code: "recipient_revoked_purpose", jurisdiction }],
        // An unstated purpose may be exactly the one refused; stating it is how a sender proceeds.
        remediation: purpose === "unknown" ? [{ action: "set_purpose" }] : [],
        retryable: false,
      };
    }
    if (this.rules.refusedPurposes.includes(purpose)) {
      return { code: "PURPOSE_UNSUPPORTED", reasons: [{ code: "purpose_not_accepted", jurisdiction }], remediation: [{ action: "set_purpose" }], retryable: false };
    }
    if (this.rules.purposesRequiringConsent.includes(purpose) && !consent.granted) {
      return {
        code: consent.certainty === "unknown" ? "CONSENT_UNKNOWN" : "CONSENT_REQUIRED",
        reasons: [{ code: consent.certainty === "unknown" ? "consent_unknown" : "consent_not_granted", jurisdiction }],
        remediation: [{ action: "record_consent" }],
        retryable: false,
      };
    }
    return this.evaluateSender(context);
  }

  evaluateSender(context: SenderReadinessContext): JurisdictionPolicyDecision {
    const registration = evaluateRegistrations(context.registrations, this.registrationTypes, this.rules.registrationRequirement, context.jurisdiction, context.now);
    if (registration) return registration;
    return this.metadata.enforcement === "legacy_compatible"
      ? { ...ALLOW_DECISION, reasons: [{ code: "legacy_policy", jurisdiction: context.jurisdiction }] }
      : ALLOW_DECISION;
  }
}
