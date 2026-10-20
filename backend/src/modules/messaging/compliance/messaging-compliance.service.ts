import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, type SQL } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { messagingComplianceDecisions, messagingEndpoints } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { newId } from "../../../common/security/ids.js";
import { e164Country } from "../sms-capabilities.js";
import { endpointById, endpointCapabilities, endpointCountry, endpointRef } from "../messaging-endpoints.js";
import { SENDER_TRANSPORT_NOT_READY, senderTransportTx } from "../messaging-sender-transport.js";
import { SMS_ERROR, type MessagingEndpointRef, type SmsRegulatoryParameters } from "../sms-domain.js";
import { SmsProviderRegistry } from "../sms-provider-registry.js";
import type { MessagingComplianceDecision, TemplateUse } from "./compliance-domain.js";
import { requirementCode } from "./policies/requirement-codes.js";
import { deriveConsentState, type CurrentConsentState } from "./consent-ledger.js";
import { JURISDICTION_FACTS_GATHERERS, type JurisdictionFactsGatherer } from "./jurisdiction-facts.js";
import { JurisdictionPolicyRegistry } from "./jurisdiction-policy.js";
import { MessagingComplianceEngine, MESSAGING_POLICY_REGISTRY } from "./messaging-compliance.engine.js";
import { MessagingConsentService } from "./messaging-consent.service.js";
import type { MessagingPurpose } from "./messaging-purpose.js";
import { registrationUsable, type RegistrationSnapshot } from "./registration-domain.js";
import { MessagingRegistrationService, presentRegistration } from "./messaging-registration.service.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

export type ComplianceVerdict = {
  readonly decision: MessagingComplianceDecision;
  readonly consent: CurrentConsentState;
  readonly registrations: readonly RegistrationSnapshot[];
};

export type OutboundIntent = {
  readonly orgId: string;
  readonly endpoint: MessagingEndpointRef;
  readonly recipient: string;
  readonly purpose: MessagingPurpose;
  /** What is sent: the free-form body, or the body rendered from a registered template. */
  readonly body: string;
  /** The registered template the body was rendered from (or failed to be); null for free-form. */
  readonly template?: TemplateUse | null;
  /** Judged with no transport yet (see `JurisdictionMessagingPolicy.missingTransport`); never sent. */
  readonly transportPreflight?: boolean;
};

export type DecisionReference = {
  readonly origin: "api" | "tool";
  readonly messageId: string | null;
  readonly requestKeyHash: string | null;
};

/** Public error codes of compliance refusals. `SMS_RECIPIENT_OPTED_OUT` keeps its published name. */
export const SMS_COMPLIANCE_ERROR = {
  recipientSuppressed: "SMS_RECIPIENT_SUPPRESSED",
  consentRequired: "SMS_CONSENT_REQUIRED",
  registrationRequired: "SMS_REGISTRATION_REQUIRED",
  registrationPending: "SMS_REGISTRATION_PENDING",
  registrationRejected: "SMS_REGISTRATION_REJECTED",
  registrationSuspended: "SMS_REGISTRATION_SUSPENDED",
  purposeUnsupported: "SMS_PURPOSE_UNSUPPORTED",
  actionRequired: "SMS_COMPLIANCE_ACTION_REQUIRED",
  policyUnavailable: "SMS_COMPLIANCE_POLICY_UNAVAILABLE",
} as const;

/**
 * A refused decision as the API's typed error. The internal decision code and the public code
 * differ where a code was already published: a recipient who revoked everything is still
 * `SMS_RECIPIENT_OPTED_OUT`, and endpoint refusals keep the phase 1 codes.
 */
export function complianceError(decision: MessagingComplianceDecision, decisionId: string | null): ApiError {
  const reasons = decision.reasons.map((reason) => reason.code);
  const details = {
    requirement: requirementCode(decision),
    decisionId,
    decision: decision.code,
    policyId: decision.policy.id,
    policyVersion: decision.policy.version,
    jurisdiction: decision.jurisdiction,
    reasons,
    remediation: decision.remediation.map((item) => item.action),
  };
  switch (decision.code) {
    case "RECIPIENT_SUPPRESSED":
      return reasons.includes("recipient_revoked_all")
        ? new ApiError(422, SMS_ERROR.recipientOptedOut, "This recipient has opted out of texts from this organization.", details)
        : new ApiError(422, SMS_COMPLIANCE_ERROR.recipientSuppressed, "This recipient has opted out of texts for this purpose.", details);
    case "CONSENT_REQUIRED":
    case "CONSENT_UNKNOWN":
      return new ApiError(422, SMS_COMPLIANCE_ERROR.consentRequired, "No consent for this purpose is recorded for this recipient.", details);
    case "REGISTRATION_REQUIRED":
      return new ApiError(409, SMS_COMPLIANCE_ERROR.registrationRequired, "This sender needs a usable registration before it can send.", details);
    case "REGISTRATION_PENDING":
      return new ApiError(409, SMS_COMPLIANCE_ERROR.registrationPending, "This sender's registration is not approved yet.", details);
    case "REGISTRATION_REJECTED":
      return new ApiError(409, SMS_COMPLIANCE_ERROR.registrationRejected, "This sender's registration was rejected.", details);
    case "REGISTRATION_SUSPENDED":
      return new ApiError(409, SMS_COMPLIANCE_ERROR.registrationSuspended, "This sender's registration is suspended.", details);
    case "ENDPOINT_NOT_ELIGIBLE":
      if (reasons.includes("endpoint_not_owned")) return new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
      if (reasons.includes("endpoint_inactive")) return new ApiError(409, SMS_ERROR.endpointInactive, "This messaging endpoint is not active.", details);
      if (reasons.includes("endpoint_inbound_route_unconfirmed")) {
        return new ApiError(409, SMS_ERROR.inboundRouteNotReady,
          "This sender is not confirmed on Acalys' messaging route yet, so a reply such as STOP might not reach Acalys. Nothing was sent.", details, true);
      }
      return new ApiError(409, SMS_ERROR.outboundUnsupported, "This endpoint cannot send texts.", details);
    case "DESTINATION_UNSUPPORTED":
      return new ApiError(422, "OUTBOUND_DESTINATION_NOT_ALLOWED", "This destination cannot be texted.", details);
    case "PURPOSE_UNSUPPORTED":
      return new ApiError(422, SMS_COMPLIANCE_ERROR.purposeUnsupported, "This purpose cannot be sent from this sender.", details);
    case "POLICY_ACTION_REQUIRED":
      return new ApiError(409, SMS_COMPLIANCE_ERROR.actionRequired, "This sender needs action before it can send.", details);
    case "POLICY_UNAVAILABLE":
    case "ALLOW":
      return new ApiError(503, SMS_COMPLIANCE_ERROR.policyUnavailable, "Messaging policy could not be evaluated, so nothing was sent.", details);
  }
}

/** Thrown inside a send's transaction so it rolls back; the decision is recorded after. */
export class ComplianceRefusal extends Error {
  constructor(readonly verdict: ComplianceVerdict, readonly intent: OutboundIntent) {
    super(`Compliance refused: ${verdict.decision.code}`);
    this.name = "ComplianceRefusal";
  }
}

export type MessagingReadinessStatus = "ready" | "action_required" | "pending" | "blocked" | "legacy";

/**
 * The compliance gate as the messaging core uses it (SMS phase 2B): gathers what a decision needs
 * from local, durable state -- consent from the ledger, the sender's registrations, capability from
 * the provider registry -- asks the engine, and records the decision. It never calls a provider.
 */
@Injectable()
export class MessagingComplianceService {
  constructor(
    private readonly database: Database,
    private readonly engine: MessagingComplianceEngine,
    private readonly consent: MessagingConsentService,
    private readonly registrations: MessagingRegistrationService,
    private readonly providers: SmsProviderRegistry,
    @Inject(MESSAGING_POLICY_REGISTRY) private readonly policies: JurisdictionPolicyRegistry,
    @Inject(JURISDICTION_FACTS_GATHERERS) private readonly gatherers: readonly JurisdictionFactsGatherer[],
  ) {}

  /**
   * What a send from this sender should do when its provider has no implemented transport: the
   * error its own country's policy declares for that (after judging it), or null when the policy
   * declares none and the send is refused as not implemented, as always.
   */
  async missingTransportFor(db: Pick<Database["db"], "select">, endpoint: MessagingEndpointRef): Promise<{ code: string; message: string } | null> {
    const country = endpointCountry(endpoint);
    if (country === null) return null;
    return this.policies.resolve(country, await databaseAuthorityNow(db))?.missingTransport?.(endpoint) ?? null;
  }

  /**
   * The regulated identities a send from this sender carries to its provider (SMS phase 4B), from
   * the sender's own jurisdiction's records -- read in the dispatch transaction, never from the
   * request. Null when the jurisdiction gathers none or its records are incomplete.
   */
  async transportParametersTx(
    db: Pick<Database["db"], "select">, endpoint: MessagingEndpointRef, templateId: string | null,
  ): Promise<SmsRegulatoryParameters | null> {
    const country = endpointCountry(endpoint);
    const gatherer = this.gatherers.find((candidate) => candidate.jurisdiction === country);
    if (!gatherer?.transportParametersTx) return null;
    return gatherer.transportParametersTx(db, { orgId: endpoint.orgId, endpoint, templateId });
  }

  /**
   * Decide one outbound text inside the caller's transaction. Takes the recipient's consent lock
   * shared first and holds it to the end of the transaction: a STOP committed before this read is
   * seen, and one arriving after waits until the caller has committed (or refused) the send.
   */
  async evaluateTx(tx: Transaction, intent: OutboundIntent, stage: "admission" | "dispatch"): Promise<ComplianceVerdict> {
    await this.consent.lockRecipientSharedTx(tx, intent.orgId, intent.recipient);
    const now = await databaseAuthorityNow(tx);
    const consentEvents = await this.consent.eventsTx(tx, intent.orgId, intent.recipient);
    const consent = deriveConsentState(consentEvents, { purpose: intent.purpose, now });
    const registrations = await this.registrations.snapshotsForEndpointTx(tx, intent.orgId, intent.endpoint.id);
    const destinationCountry = e164Country(intent.recipient);
    const senderCountry = endpointCountry(intent.endpoint);
    const jurisdictionFacts: Record<string, unknown> = {};
    for (const gatherer of this.gatherers) {
      if (gatherer.jurisdiction !== destinationCountry && gatherer.jurisdiction !== senderCountry) continue;
      jurisdictionFacts[gatherer.jurisdiction] = await gatherer.gatherTx(tx, {
        orgId: intent.orgId, endpoint: intent.endpoint, templateId: intent.template?.id ?? null, recipient: intent.recipient,
      });
    }
    const decision = await this.engine.evaluateOutbound({
      organizationId: intent.orgId,
      recipient: intent.recipient,
      endpoint: intent.endpoint,
      provider: intent.endpoint.provider,
      senderClass: intent.endpoint.senderClass,
      destinationCountry,
      senderCountry,
      purpose: intent.purpose,
      content: { body: intent.body, template: intent.template ?? null },
      capabilities: endpointCapabilities(this.providers, intent.endpoint),
      consent,
      consentEvents,
      jurisdictionFacts,
      transportPreflight: intent.transportPreflight ?? false,
      registrations,
      stage,
      now,
    });
    return { decision, consent, registrations };
  }

  /** Record a decision in the caller's transaction (an allowed admission, or a dispatch). */
  async recordTx(tx: Transaction, verdict: ComplianceVerdict, intent: OutboundIntent, reference: DecisionReference): Promise<string> {
    const { decision } = verdict;
    const id = newId("messagingComplianceDecision");
    await tx.insert(messagingComplianceDecisions).values({
      id,
      orgId: intent.orgId,
      stage: decision.stage,
      origin: reference.origin,
      messageId: reference.messageId,
      requestKeyHash: reference.requestKeyHash,
      endpointId: intent.endpoint.id,
      recipient: intent.recipient,
      purpose: intent.purpose,
      jurisdiction: decision.jurisdiction,
      policyId: decision.policy.id,
      policyVersion: decision.policy.version,
      policiesEvaluated: [...decision.policiesEvaluated],
      allowed: decision.allowed,
      decisionCode: decision.code,
      reasonCodes: decision.reasons.map((reason) => reason.code),
      consentEventId: verdict.consent.lastEventId,
      consentCertainty: verdict.consent.certainty,
      registrationIds: verdict.registrations.map((registration) => registration.id),
      templateId: intent.template?.id ?? null,
      templateVersion: intent.template?.version ?? null,
      evaluatedAt: decision.evaluatedAt,
    });
    return id;
  }

  /** Record a refused admission after its transaction rolled back, and return the API error for it. */
  async refuse(refusal: ComplianceRefusal, reference: DecisionReference): Promise<ApiError> {
    let id: string | null = null;
    try {
      id = await this.database.db.transaction((tx) => this.recordTx(tx, refusal.verdict, refusal.intent, reference));
    } catch {
      // The refusal stands whether or not its record could be written; the send was not made.
    }
    return complianceError(refusal.verdict.decision, id);
  }

  /**
   * Whether a sender can send at all, judged from the sender alone (its state, capability, and the
   * registrations it relies on) under its own country's policy. Recipient-dependent rules (a
   * recipient's country, their consent) are not part of it. `legacy` means the legacy-compatible
   * policy is in effect: Acalys' pre-phase-2 behaviour, never a statement of legal compliance.
   */
  async readiness(endpoint: MessagingEndpointRef) {
    const db = this.database.db;
    const now = await databaseAuthorityNow(db);
    const rows = await this.registrations.rowsForEndpoint(db, endpoint.orgId, endpoint.id);
    const snapshots = await this.registrations.snapshotsForEndpointTx(db, endpoint.orgId, endpoint.id);
    const capabilities = endpointCapabilities(this.providers, endpoint);
    const jurisdiction = endpointCountry(endpoint) ?? "*";
    const policy = this.policies.resolve(jurisdiction, now);
    const gatherer = this.gatherers.find((candidate) => candidate.jurisdiction === jurisdiction);
    const jurisdictionFacts = gatherer ? await gatherer.gatherTx(db, { orgId: endpoint.orgId, endpoint, templateId: null }) : undefined;
    const senderContext = { jurisdiction, registrations: snapshots, now, endpoint, senderCountry: endpointCountry(endpoint), jurisdictionFacts };
    const checklist = policy?.requirements?.(senderContext) ?? null;
    // A sender that exists only as configuration in its provider account (SMS phase 4B): ready to
    // send only once that configuration is verified, whatever the policy says.
    const senderTransport = capabilities.implemented && capabilities.senderTransport === "verified_configuration"
      ? await senderTransportTx(db, endpoint.orgId, endpoint.id) : null;
    let policyReady = false;
    const result = (status: MessagingReadinessStatus, reasons: readonly string[]) => ({
      status,
      reasons,
      // Whether everything the jurisdiction's policy asks of the sender is met; `status` is
      // `ready` only when its transport is usable too.
      policyReady,
      jurisdiction: jurisdiction === "*" ? null : jurisdiction,
      policy: policy ? { id: policy.metadata.id, version: policy.metadata.version, enforcement: policy.metadata.enforcement } : null,
      // Suppression is per organization and recipient, whatever the sender or provider.
      suppressionPolicy: "organization_recipient",
      registrations: rows.map((row) => row.id),
      senderClass: endpoint.senderClass,
      // The route this sender's registrations are judged on (US: 10dlc, toll_free), and each requirement's state.
      route: checklist?.route ?? null,
      requirements: checklist?.requirements ?? [],
      // A sender that existed before enforcement, inside its grace period, reads `action_required` with this set.
      grace: reasons.includes("us_registration_grace"),
      // Whether a provider can carry this sender's texts at all. Compliance alone never makes a sender ready.
      transport: {
        available: !missingTransport && (senderTransport === null || senderTransport.status === "ready"),
        code: missingTransport?.code ?? (senderTransport && senderTransport.status !== "ready" ? SENDER_TRANSPORT_NOT_READY : null),
        provider: endpoint.provider,
        outbound: capabilities.outbound,
        inbound: capabilities.inbound,
        twoWay: capabilities.twoWay,
        deliveryReceipts: capabilities.deliveryReceipts,
        certification: capabilities.certification,
        sender: senderTransport ? {
          status: senderTransport.status,
          reasons: senderTransport.reasons,
          verification: senderTransport.senderStatus ?? "unverified",
          verifiedAt: senderTransport.senderVerifiedAt?.toISOString() ?? null,
          accountMessaging: senderTransport.accountMessaging ?? "unknown",
          enabled: senderTransport.enabled,
          actionCode: senderTransport.actionCode,
          lastAcceptedAt: senderTransport.lastAcceptedAt?.toISOString() ?? null,
        } : null,
      },
    });
    // A sender judged before any provider can carry it: its checklist still counts, and it is never
    // ready -- `blocked` on the transport once everything else is met.
    const missingTransport = (!capabilities.implemented || !this.providers.has(endpoint.provider)) && policy
      ? policy.missingTransport?.(endpoint) ?? null : null;
    if (!endpoint.active) return result("blocked", ["endpoint_inactive"]);
    if (missingTransport && policy) {
      const verdict = policy.evaluateSender(senderContext);
      const reasons = verdict.code === "ALLOW" ? ["delivery_provider_not_implemented"] : verdict.reasons.map((reason) => reason.code);
      policyReady = verdict.code === "ALLOW";
      if (verdict.code === "ALLOW") return result("blocked", reasons);
      return result(verdict.code === "REGISTRATION_PENDING" ? "pending" : verdict.code === "REGISTRATION_REJECTED" || verdict.code === "REGISTRATION_SUSPENDED" ? "blocked" : "action_required", reasons);
    }
    if (!capabilities.implemented || !capabilities.outbound) return result("blocked", ["endpoint_outbound_unsupported"]);
    if (capabilities.inboundRouting === "provider_binding" && endpoint.inboundRouteStatus !== "confirmed") {
      const failed = endpoint.inboundRouteStatus === "failed" || endpoint.inboundRouteStatus === "removed";
      return result(failed ? "blocked" : "pending", ["endpoint_inbound_route_unconfirmed"]);
    }
    if (!policy) return result("blocked", ["policy_not_found"]);
    const verdict = policy.evaluateSender(senderContext);
    const reasons = verdict.reasons.map((reason) => reason.code);
    switch (verdict.code) {
      case "REGISTRATION_REJECTED":
      case "REGISTRATION_SUSPENDED":
        return result("blocked", reasons);
      case "REGISTRATION_PENDING":
        return result("pending", reasons);
      case "REGISTRATION_REQUIRED":
      case "POLICY_ACTION_REQUIRED":
        return result("action_required", reasons);
      case "ALLOW": {
        // In its grace period, a sender that lacks registration still needs action, though it may send.
        if (reasons.includes("us_registration_grace")) return result("action_required", reasons);
        policyReady = true;
        // Policy ready, transport not: the provider-side configuration is what remains.
        if (senderTransport && senderTransport.status !== "ready") {
          return result(senderTransport.status === "disabled" ? "blocked" : "action_required", senderTransport.reasons);
        }
        const relevant = snapshots.filter((snapshot) => policy.registrationTypes.includes(snapshot.type));
        if (relevant.length > 0 && relevant.every((snapshot) => registrationUsable(snapshot, now))) return result("ready", []);
        return result(policy.metadata.enforcement === "legacy_compatible" ? "legacy" : "ready", reasons);
      }
      default:
        return result("blocked", reasons);
    }
  }

  /** The organization's senders, each with its readiness and the registrations it relies on. */
  async listEndpoints(orgId: string, query: { phoneNumberId?: string | undefined }) {
    const filters: SQL[] = [eq(messagingEndpoints.orgId, orgId)];
    if (query.phoneNumberId) filters.push(eq(messagingEndpoints.phoneNumberId, query.phoneNumberId));
    const rows = await this.database.db.select().from(messagingEndpoints).where(and(...filters))
      .orderBy(desc(messagingEndpoints.active), desc(messagingEndpoints.id)).limit(100);
    return { items: await Promise.all(rows.map((row) => this.presentEndpoint(endpointRef(row)))) };
  }

  async getEndpoint(orgId: string, id: string) {
    const endpoint = await endpointById(this.database.db, orgId, id);
    if (!endpoint) throw new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
    return this.presentEndpoint(endpoint);
  }

  private async presentEndpoint(endpoint: MessagingEndpointRef) {
    const rows = await this.registrations.rowsForEndpoint(this.database.db, endpoint.orgId, endpoint.id);
    return {
      id: endpoint.id,
      kind: endpoint.kind,
      address: endpoint.address,
      country: endpointCountry(endpoint),
      provider: endpoint.provider,
      providerAccountId: endpoint.providerAccountId,
      senderClass: endpoint.senderClass,
      phoneNumberId: endpoint.phoneNumberId,
      active: endpoint.active,
      // Where the sender's inbound texts go, for providers that route through a binding; null otherwise.
      inboundRoute: endpointCapabilities(this.providers, endpoint).inboundRouting === "provider_binding"
        ? { status: endpoint.inboundRouteStatus ?? "unverified", failureCode: endpoint.inboundRouteFailureCode ?? null }
        : null,
      messagingCompliance: await this.readiness(endpoint),
      registrations: rows.map((row) => presentRegistration(row)),
    };
  }
}
