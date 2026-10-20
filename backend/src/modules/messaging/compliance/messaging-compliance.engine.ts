import { Inject, Injectable } from "@nestjs/common";
import {
  PLATFORM_POLICY, type ComplianceDecisionCode, type ComplianceReason, type ComplianceRemediation,
  type MessagingComplianceContext, type MessagingComplianceDecision, type PolicyRef,
} from "./compliance-domain.js";
import { JurisdictionPolicyRegistry, type JurisdictionMessagingPolicy } from "./jurisdiction-policy.js";
import { DEFAULT_MESSAGING_POLICY } from "./policies/default-messaging-policy.js";
import { INDIA_POLICY_VERSIONS, IndiaMessagingPolicy, supersededIndiaSkeleton } from "./policies/india-messaging-policy.js";
import { supersededUsSkeleton, UsMessagingPolicy, type UsPolicyRollout } from "./policies/us-messaging-policy.js";

/** The DI token for the policy registry, so a test can run the engine under other policies. */
export const MESSAGING_POLICY_REGISTRY = Symbol("MESSAGING_POLICY_REGISTRY");

/**
 * The policies this build ships. Adding a jurisdiction is adding it here, nowhere else. Superseded
 * versions stay registered (never selected) so decisions they made remain explainable.
 */
export function defaultPolicyRegistry(rollout: UsPolicyRollout = { grandfatheredUntil: null }): JurisdictionPolicyRegistry {
  return new JurisdictionPolicyRegistry([
    DEFAULT_MESSAGING_POLICY, supersededUsSkeleton(), new UsMessagingPolicy(rollout),
    supersededIndiaSkeleton(), new IndiaMessagingPolicy(INDIA_POLICY_VERSIONS.dlt),
    new IndiaMessagingPolicy(INDIA_POLICY_VERSIONS.transport), new IndiaMessagingPolicy(INDIA_POLICY_VERSIONS.thirdAmendment),
  ]);
}

function ref(policy: JurisdictionMessagingPolicy): PolicyRef {
  return { id: policy.metadata.id, version: policy.metadata.version, jurisdiction: policy.metadata.jurisdiction };
}

/**
 * Whether one outbound text may be sent: the one authoritative gate (SMS phase 2B).
 *
 * Every sender -- the API, the SMS Tool, any later campaign -- reaches a provider only through
 * `MessagingService.send`, which asks this engine, at admission and again at dispatch. The engine
 * reads only what it is given (locally durable state, gathered by the caller) and never calls a
 * provider, so a decision is fast, repeatable and explainable.
 *
 * In order, the first refusal deciding:
 *   1. the endpoint is the organization's own;
 *   2. it is active;
 *   3. its capability can send -- and, for a provider that routes inbound texts through a binding,
 *      the sender is confirmed on Acalys' binding;
 *   4. the recipient has not revoked everything -- the platform's rule, which no policy can relax;
 *   5. the jurisdictions involved: the recipient's country, then the sender's;
 *   6-9. each one's policy: purpose suppression and acceptance, consent, registration, and (later)
 *        content;
 *  10. allow.
 *
 * Fails closed: no policy that may decide, or a policy that throws, is POLICY_UNAVAILABLE.
 */
@Injectable()
export class MessagingComplianceEngine {
  constructor(@Inject(MESSAGING_POLICY_REGISTRY) private readonly policies: JurisdictionPolicyRegistry) {}

  async evaluateOutbound(context: MessagingComplianceContext): Promise<MessagingComplianceDecision> {
    const evaluated: string[] = [`${PLATFORM_POLICY.id}@${PLATFORM_POLICY.version}`];
    const decide = (
      code: ComplianceDecisionCode,
      policy: PolicyRef,
      jurisdiction: string | null,
      reasons: readonly ComplianceReason[],
      remediation: readonly ComplianceRemediation[] = [],
      retryable = false,
    ): MessagingComplianceDecision => ({
      allowed: code === "ALLOW",
      code,
      policy,
      policiesEvaluated: [...evaluated],
      jurisdiction,
      reasons,
      retryable,
      remediation,
      stage: context.stage,
      evaluatedAt: context.now,
    });

    const { endpoint, capabilities, consent } = context;
    if (endpoint.orgId !== context.organizationId) {
      return decide("ENDPOINT_NOT_ELIGIBLE", PLATFORM_POLICY, null, [{ code: "endpoint_not_owned" }]);
    }
    if (!endpoint.active) {
      return decide("ENDPOINT_NOT_ELIGIBLE", PLATFORM_POLICY, null, [{ code: "endpoint_inactive" }], [{ action: "enable_endpoint" }]);
    }
    // A transport preflight judges compliance as if transport existed; the caller refuses for the
    // missing transport afterwards, so no preflight verdict can ever reach a provider.
    if (!context.transportPreflight && (!capabilities.implemented || !capabilities.outbound)) {
      return decide("ENDPOINT_NOT_ELIGIBLE", PLATFORM_POLICY, null, [{ code: "endpoint_outbound_unsupported" }]);
    }
    // A provider that delivers inbound texts through a binding: until the sender is provably on
    // Acalys' binding, a STOP sent to it could go elsewhere and never reach the ledger.
    if (!context.transportPreflight && capabilities.inboundRouting === "provider_binding" && endpoint.inboundRouteStatus !== "confirmed") {
      return decide("ENDPOINT_NOT_ELIGIBLE", PLATFORM_POLICY, null, [{ code: "endpoint_inbound_route_unconfirmed" }], [{ action: "confirm_inbound_route" }], true);
    }
    if (consent.globallySuppressed) {
      return decide("RECIPIENT_SUPPRESSED", PLATFORM_POLICY, null, [{ code: "recipient_revoked_all" }], [{ action: "recipient_must_resubscribe" }]);
    }

    const jurisdictions = [...new Set([context.destinationCountry, context.senderCountry].filter((code): code is string => code !== null))];
    if (jurisdictions.length === 0) jurisdictions.push("*");

    let allowedBy: { policy: PolicyRef; jurisdiction: string; reasons: readonly ComplianceReason[] } | null = null;
    for (const jurisdiction of jurisdictions) {
      const policy = this.policies.resolve(jurisdiction, context.now);
      if (!policy) {
        return decide("POLICY_UNAVAILABLE", PLATFORM_POLICY, jurisdiction, [{ code: "policy_not_found", jurisdiction }], [{ action: "contact_support" }]);
      }
      evaluated.push(`${policy.metadata.id}@${policy.metadata.version}`);
      let verdict;
      try {
        verdict = await policy.evaluateOutbound({ ...context, jurisdiction });
      } catch {
        return decide("POLICY_UNAVAILABLE", ref(policy), jurisdiction, [{ code: "policy_error", jurisdiction }], [{ action: "contact_support" }]);
      }
      if (verdict.code !== "ALLOW") {
        return decide(verdict.code, ref(policy), jurisdiction, verdict.reasons, verdict.remediation, verdict.retryable);
      }
      allowedBy ??= { policy: ref(policy), jurisdiction, reasons: verdict.reasons };
    }
    return decide("ALLOW", allowedBy!.policy, allowedBy!.jurisdiction, allowedBy!.reasons);
  }
}
