import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  assistants, assistantVersions, organizationConcurrencyLimits, phoneNumbers, squads,
} from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";
import type { InboundMediaTransaction } from "./inbound/inbound-telephony-transport.js";

/**
 * Deciding whether to answer an inbound carrier call, before answering it.
 *
 * Answering is the moment a call becomes connected and billable. Everything knowable must
 * therefore be known first: an unrouted number, a deleted Assistant, an organization already at
 * its concurrency limit. Discovering any of those afterwards means a customer paid for a leg
 * that was never going to run.
 *
 * ## What may run here, and what may not
 *
 * ONLY local PostgreSQL state. No model, transcriber, voice or LiveKit request may sit on this
 * path -- not a verification probe, not a room provisioning call, not a warm-up. A caller is
 * listening to silence while this executes, and a slow third party must not be able to hold
 * them there.
 *
 * That is a rule about the SHAPE of the code, not a performance target that can be traded away
 * later: answering early to hide latency does not remove the latency, it converts it into the
 * customer's money.
 *
 * ## Why refusal is not failure
 *
 * Every outcome here is a decision. A refusal is the system working -- it is the cheap half of
 * the reason this stage exists -- so refusals carry a normalized code rather than an exception,
 * and the caller of this service decides what the carrier hears.
 */

/** Every way an inbound call can be refused before it is answered. */
export type InboundRefusalCode =
  | "number_unknown"
  | "number_not_registered"
  | "number_not_routed"
  | "route_target_missing"
  | "route_target_unpublished"
  | "organization_concurrency_exhausted"
  /**
   * The organization has no concurrency row. Migration 0013 creates one per organization by
   * trigger, so its absence is corruption -- and corruption must not read as unlimited
   * capacity. Refused, and named distinctly so an operator sees an invariant breach rather
   * than a customer at their limit.
   */
  | "concurrency_invariant_missing";

export type InboundAdmissionDecision =
  | {
      readonly outcome: "admit";
      readonly orgId: string;
      readonly phoneNumberId: string;
      readonly assistantId: string;
      readonly assistantVersionId: string;
    }
  | {
      readonly outcome: "refuse";
      readonly code: InboundRefusalCode;
      /** Acalys' words about a category. Never a carrier's body. */
      readonly message: string;
      /** Present when resolution got far enough to know whose call this was. */
      readonly orgId?: string;
      readonly phoneNumberId?: string;
    };

const REFUSAL_MESSAGES: Record<InboundRefusalCode, string> = {
  number_unknown: "No registration matches the dialled number.",
  number_not_registered: "This number holds no carrier credentials, so a call on it cannot be answered.",
  number_not_routed: "This number has no Assistant or Squad configured to answer it.",
  route_target_missing: "The Assistant or Squad this number routes to no longer exists.",
  route_target_unpublished: "The Assistant this number routes to has no published version.",
  organization_concurrency_exhausted: "This organization is already at its concurrent call limit.",
  concurrency_invariant_missing: "This organization has no concurrency allocation, so no call can be admitted.",
};

@Injectable()
export class InboundAdmissionService {
  constructor(private readonly database: Database) {}

  /**
   * Decide, from local state alone, whether this call may be answered.
   *
   * Gates run cheapest-first and stop at the first refusal. That ordering is not only
   * performance: a number that does not exist has no organization, so asking about its
   * concurrency limit would be meaningless as well as wasteful.
   */
  async decide(dialled: string): Promise<InboundAdmissionDecision> {
    return this.database.db.transaction((tx) => this.decideTx(tx, dialled));
  }

  /**
   * Decide while holding the caller's transaction.
   *
   * Inbound ingress uses this form so the concurrency allocation row stays locked from the
   * headroom check through creation of the Call and its capacity lease. A standalone decision
   * still receives the same transaction semantics through `decide` above.
   */
  async decideTx(tx: InboundMediaTransaction, dialled: string): Promise<InboundAdmissionDecision> {
    const [number] = await tx.select({
      id: phoneNumbers.id,
      orgId: phoneNumbers.orgId,
      registrationStatus: phoneNumbers.registrationStatus,
      hasCarrierCredential: sql<boolean>`${phoneNumbers.providerSecretCiphertext} IS NOT NULL
        OR ${phoneNumbers.telephonyProviderAccountId} IS NOT NULL`,
      inboundAssistantId: phoneNumbers.inboundAssistantId,
      inboundSquadId: phoneNumbers.inboundSquadId,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.number, dialled),
      // A deleted registration is not a number this deployment answers. Matching it and then
      // refusing later would be the same answer at more cost.
      isNull(phoneNumbers.deletedAt),
    )).limit(1);

    if (!number) return this.refuse("number_unknown");

    // A STRUCTURAL gate: credentials exist, so there is material to authenticate the carrier
    // with. It does not prove the carrier account is currently valid -- nothing local can, and
    // asking the carrier would put a network call on the ringing path. The authoritative local
    // check is the webhook signature, which runs immediately before this.
    //
    // The gate is CARRIER CREDENTIALS, not the status label.
    //
    // `requires_setup` reads like an incomplete state and is not: it is what `register()`
    // writes for a properly registered number, and the name refers to activation pending on
    // the CARRIER's side. `legacy` is the historical rows, which carry no credentials at all.
    // Refusing on the label would have refused every correctly registered number and admitted
    // the ones with nothing to authenticate a carrier with.
    if (!number.hasCarrierCredential) {
      return this.refuse("number_not_registered", number.orgId, number.id);
    }

    /**
     * A Squad answers at its ENTRY member, which is an Assistant like any other.
     *
     * Resolved here rather than refused as unsupported. `squads.entry_assistant_id` is a real
     * column with an organization-scoped composite foreign key, so the entry Assistant is
     * knowable from local state exactly as a directly-routed one is -- and reporting an
     * existing Squad as "unpublished" would name a reason that is simply false.
     */
    let targetAssistantId: string;
    if (number.inboundSquadId !== null) {
      const [squad] = await tx.select({ entryAssistantId: squads.entryAssistantId })
        .from(squads).where(and(
          eq(squads.orgId, number.orgId),
          eq(squads.id, number.inboundSquadId),
          isNull(squads.deletedAt),
        )).limit(1);
      if (!squad) return this.refuse("route_target_missing", number.orgId, number.id);
      targetAssistantId = squad.entryAssistantId;
    } else if (number.inboundAssistantId !== null) {
      targetAssistantId = number.inboundAssistantId;
    } else {
      return this.refuse("number_not_routed", number.orgId, number.id);
    }

    const [assistant] = await tx.select({ id: assistants.id })
      .from(assistants).where(and(
        eq(assistants.orgId, number.orgId),
        eq(assistants.id, targetAssistantId),
        // Soft-deleted. The routing column still names it -- deliberately, so the refusal can
        // say WHICH Assistant is gone rather than reporting the number as merely unrouted.
        isNull(assistants.deletedAt),
      )).limit(1);
    if (!assistant) return this.refuse("route_target_missing", number.orgId, number.id);

    // The version an inbound Call would execute. Resolved here rather than at provisioning
    // because "this Assistant has never been published" is knowable now, and discovering it
    // after answering costs a connected leg.
    const [version] = await tx.select({ id: assistantVersions.id })
      .from(assistantVersions).where(and(
        eq(assistantVersions.orgId, number.orgId),
        eq(assistantVersions.assistantId, assistant.id),
        sql`${assistantVersions.publishedAt} IS NOT NULL`,
      )).orderBy(sql`${assistantVersions.publishedAt} DESC`).limit(1);
    if (!version) return this.refuse("route_target_unpublished", number.orgId, number.id);

    const concurrency = await this.concurrencyVerdictTx(tx, number.orgId);
    if (concurrency !== "headroom") return this.refuse(concurrency, number.orgId, number.id);

    return {
      outcome: "admit",
      orgId: number.orgId,
      phoneNumberId: number.id,
      assistantId: assistant.id,
      assistantVersionId: version.id,
    };
  }

  /**
   * Whether the organization may start one more call.
   *
   * Read from the counter the dispatcher already maintains rather than by counting live calls.
   * Counting would be a scan on the ringing path, and the counter is the same number the
   * outbound path is limited by -- inbound and outbound sharing one limit is the point.
   *
   * A MISSING row fails closed. Migration 0013 creates one per organization by trigger, so its
   * absence is corruption -- and an earlier version of this returned "headroom" for it, which
   * is the same as saying a broken invariant grants unlimited capacity. The failure an operator
   * needs to see is the missing row, not an organization quietly running without a limit.
   */
  private async concurrencyVerdictTx(
    tx: InboundMediaTransaction,
    orgId: string,
  ): Promise<"headroom" | "organization_concurrency_exhausted" | "concurrency_invariant_missing"> {
    const [row] = await tx.select({
      limit: organizationConcurrencyLimits.concurrencyLimit,
      active: organizationConcurrencyLimits.activeLeaseCount,
    }).from(organizationConcurrencyLimits)
      .where(eq(organizationConcurrencyLimits.orgId, orgId)).limit(1).for("update");
    if (!row) return "concurrency_invariant_missing";
    return hasConcurrencyHeadroom(row.limit, row.active)
      ? "headroom"
      : "organization_concurrency_exhausted";
  }

  private refuse(code: InboundRefusalCode, orgId?: string, phoneNumberId?: string): InboundAdmissionDecision {
    return {
      outcome: "refuse",
      code,
      message: REFUSAL_MESSAGES[code],
      ...(orgId ? { orgId } : {}),
      ...(phoneNumberId ? { phoneNumberId } : {}),
    };
  }
}

/** A new admission id, so callers do not reach for the id factory directly. */
export function newInboundAdmissionId(): string {
  return newId("inboundAdmission");
}

/**
 * Whether one more concurrent call fits.
 *
 * Exported as a pure comparison because the counter it reads cannot be fabricated: a trigger
 * holds `active_lease_count` equal to the number of unreleased dispatcher and inbound leases.
 * Exercising the comparison independently still keeps its at-the-boundary rule explicit; the
 * integration suite proves that real inbound admissions acquire and contend on durable rows.
 *
 * The MISSING-row case is not this function's: it is a verdict, not a comparison, and it fails
 * closed in `concurrencyVerdict`.
 *
 * At the limit is exhausted, not "one more allowed": a limit of 2 means two concurrent calls,
 * not three.
 */
export function hasConcurrencyHeadroom(limit: number, active: number): boolean {
  return active < limit;
}
