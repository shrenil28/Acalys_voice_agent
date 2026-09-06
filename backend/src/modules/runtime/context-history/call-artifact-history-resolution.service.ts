import { Injectable } from "@nestjs/common";
import { and, desc, eq } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  assistantVersions,
  callHandoffBoundaries,
  callRuntimeResolutions,
} from "../../../common/db/schema.js";
import { CanonicalActiveMemberService } from "../effective-member/canonical-active-member.service.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";
import { verifyAssistantVersionSnapshot } from "../../assistants/assistant-version-integrity.js";
import { RuntimeSquadResolutionService } from "../runtime-squad-resolution.service.js";
import {
  ArtifactHistorySelectorService,
  HistoryDegradedError,
  type ArtifactMessageRow,
} from "./artifact-history-selector.service.js";
import {
  deriveEffectiveFullMessageHistoryPlan,
  type EffectiveFullMessageHistoryPlan,
} from "./full-message-history-plan.js";
import { resolveFullMessageHistoryEffective, type HistorySelectionMode } from "./full-message-history-policy.js";

/**
 * Round 4D.2: THE boundary that turns a finished Call into the history its artifact should
 * carry.
 *
 * Everything here reads durable state only -- `call_runtime_resolutions` for what the Call was
 * ADMITTED with, `call_handoff_boundaries` for where it actually went. There is no live session
 * to ask by the time this runs, and deliberately no live Assistant or Squad read: an edit or a
 * deletion after admission must not change what an already-finished Call's artifact says.
 *
 * Future consumers -- post-call analysis, artifact export, a dashboard history view -- call
 * THIS rather than choosing a selector themselves. Duplicating the choice is how one consumer
 * ends up honouring `fullMessageHistoryEnabled` and another silently ignoring it.
 */

/**
 * The final active member named a member the admitted graph does not contain.
 *
 * Distinct from `HistoryDegradedError` on purpose: the structural record is intact and
 * self-consistent here. What failed is MAPPING its final member back to a frozen configuration,
 * which is a different operational story -- most plausibly a Call that handed off into a Squad
 * reached mid-conversation, whose members were never part of the originally admitted graph and
 * therefore have no frozen artifact policy recorded anywhere.
 *
 * It fails closed rather than falling back to the entry member. Entry fallback is only correct
 * when NO completed handoff exists; using it after one did would answer with the wrong member's
 * policy while looking entirely well formed.
 */
export class FinalActiveMemberUnresolvedError extends Error {
  constructor(readonly memberName: string) {
    super("The Call's final active member is not part of its admitted configuration; a history mode cannot be resolved.");
    this.name = "FinalActiveMemberUnresolvedError";
  }
}

/** Where a resolved final active member came from, for diagnosis without leaking content. */
export type FinalActiveMemberSource =
  /** A standalone Assistant Call: the admitted Assistant IS the final active member. */
  | "standalone_assistant"
  /** A Squad Call that never completed a handoff: the admitted entry member is final. */
  | "squad_entry_member"
  /** A Squad Call whose last completed handoff names this member. */
  | "squad_handoff_destination";

export type ResolvedFinalActiveMember = {
  readonly source: FinalActiveMemberSource;
  /** Null for a standalone Call, which has no Squad member identity. */
  readonly memberName: string | null;
  /** Null for a transient member, whose configuration is not a published version. */
  readonly assistantVersionId: string | null;
  readonly snapshot: AssistantVersionSnapshot;
};

export type ResolvedHistorySelection = {
  readonly mode: HistorySelectionMode;
  readonly member: ResolvedFinalActiveMember;
  readonly plan: EffectiveFullMessageHistoryPlan;
};

@Injectable()
export class CallArtifactHistoryResolutionService {
  constructor(
    private readonly canonical: CanonicalActiveMemberService,
    private readonly database: Database,
    private readonly squads: RuntimeSquadResolutionService,
    private readonly selector: ArtifactHistorySelectorService,
  ) {}

  /**
   * Which member's policy governs this Call's artifact history, and the history itself.
   *
   * The one entry point a consumer needs. Both selectors stay exactly as Round 4D.1 proved
   * them; 4D.2 only decides which one applies.
   */
  async selectHistory(input: { orgId: string; callId: string }): Promise<ArtifactMessageRow[]> {
    const { mode } = await this.resolveHistorySelection(input);
    return mode === "full"
      ? this.selector.selectFullHistory(input)
      : this.selector.selectFinalContext(input);
  }

  /**
   * The decision, without reading any conversation content.
   *
   * Exposed separately so a caller can record or surface WHY a Call resolved the way it did --
   * and so the decision is testable without asserting over messages.
   */
  async resolveHistorySelection(input: { orgId: string; callId: string }): Promise<ResolvedHistorySelection> {
    const member = await this.resolveFinalActiveMember(input);
    const plan = deriveEffectiveFullMessageHistoryPlan({
      // A transient member has no published version, and the absence is recorded rather than
      // filled with a placeholder that would name a version which does not exist.
      assistantVersionId: member.assistantVersionId,
      snapshot: member.snapshot,
    });
    return { mode: resolveFullMessageHistoryEffective(plan.fullMessageHistoryEnabled), member, plan };
  }

  /**
   * The member that was holding the Call when it ended, from structural truth alone.
   *
   * Deliberately NOT from an artifact producer. Recording, transcript and logging can each be
   * legitimately disabled for the final member, so "the last member that produced a row" is a
   * different question with a different answer -- Round 4E's separation of structural truth
   * from producer truth applies here unchanged.
   */
  async resolveFinalActiveMember(input: { orgId: string; callId: string }): Promise<ResolvedFinalActiveMember> {
    /**
     * Integrity FIRST, and more strictly than the selectors themselves apply it.
     *
     * `selectFullHistory` legitimately ignores the structural record -- it asks nothing of it.
     * But this service must READ that record to decide which member's policy applies at all,
     * so a corrupt one leaves member identity unknown, and an unknown member cannot be allowed
     * to resolve to a plausible-looking mode. A surviving `prepared` row or a boundary gap
     * means the last completed boundary may simply not be the last handoff that happened.
     */
    const integrity = await this.selector.checkIntegrity(input);
    if (!integrity.valid) throw new HistoryDegradedError(integrity.reason);

    const [resolution] = await this.database.db.select().from(callRuntimeResolutions).where(and(
      eq(callRuntimeResolutions.orgId, input.orgId),
      eq(callRuntimeResolutions.callId, input.callId),
    )).limit(1);
    // No durable resolution means this Call was never admitted under this organization. There
    // is nothing frozen to read a policy from, and guessing one would invent the answer.
    if (!resolution) throw Errors.notFound("call_runtime_resolution");

    const [lastCompleted] = await this.database.db.select().from(callHandoffBoundaries).where(and(
      eq(callHandoffBoundaries.orgId, input.orgId),
      eq(callHandoffBoundaries.callId, input.callId),
      eq(callHandoffBoundaries.state, "completed"),
    )).orderBy(desc(callHandoffBoundaries.handoffNumber)).limit(1);

    // Matches how `RuntimeExecutionService` decides a Call is a Squad Call, so the two cannot
    // disagree about what was admitted.
    const isSquadCall = Boolean(resolution.squadId && resolution.squadEntryMemberName);

    if (!isSquadCall) {
      /**
       * A standalone Assistant Call cannot hand off -- it has no Squad to hand off within. A
       * completed boundary here means the structural record and the admitted resolution
       * describe two different Calls, so neither can be trusted to name the final member.
       */
      if (lastCompleted) throw new HistoryDegradedError("snapshot_mismatch");
      return {
        source: "standalone_assistant",
        memberName: null,
        assistantVersionId: resolution.assistantVersionId,
        snapshot: await this.admittedStandaloneSnapshot(input.orgId, resolution.assistantVersionId),
      };
    }

    const graph = await this.squads.resolveAdmittedSquad(input.orgId, {
      squadId: resolution.squadId!,
      entryMemberName: resolution.squadEntryMemberName!,
      overrides: resolution.squadOverrides,
      variables: resolution.squadVariables,
      policy: resolution.squadPolicy,
      members: resolution.squadMembers,
    });

    const entryMember = graph.members.find((candidate) => candidate.memberName === graph.entryMemberName);
    if (!entryMember) throw new FinalActiveMemberUnresolvedError(graph.entryMemberName);

    /**
     * Delegated to the canonical resolver rather than resolved here.
     *
     * This used to key on the completed boundary's `to_member_name` against the ADMITTED graph,
     * justified by member names being unique within one graph. C.4D made that false: a Call can
     * now complete a handoff into a transient or dynamically routed node, and a member called
     * `specialist` there is a different member from the `specialist` the Call was admitted with.
     * Resolving by name would have quietly applied the wrong member's history policy.
     *
     * The canonical resolver answers from the arrival the completed boundary names, so the node
     * is exact and the name is only ever read inside it.
     */
    /**
     * The canonical resolver reports an arrival naming a member no frozen node contains with its
     * own code. Translated here rather than leaked: this service's callers have always been told
     * "the final active member is not part of this Call's admitted configuration", and letting a
     * lower layer's error class through would change a public contract for an internal reason.
     */
    const active = await this.resolveActiveOrTranslate({
      orgId: input.orgId,
      callId: input.callId,
      entry: {
        memberName: entryMember.memberName,
        snapshot: entryMember.snapshot,
        assistantVersionId: entryMember.assistantVersionId,
      },
      // For Calls that predate arrival truth: the admitted graph is the only universe such a
      // Call can have been in, because leaving it is what would have produced an arrival.
      resolveLegacyMember: (memberName) => {
        const found = graph.members.find((candidate) => candidate.memberName === memberName);
        // A boundary naming a member the admitted graph does not contain is unresolvable, not a
        // reason to fall back to the entry member: the Call demonstrably left it.
        if (!found) throw new FinalActiveMemberUnresolvedError(memberName);
        return { snapshot: found.snapshot, assistantVersionId: found.assistantVersionId };
      },
    });

    return {
      source: active.source === "admitted_entry" ? "squad_entry_member" : "squad_handoff_destination",
      memberName: active.memberName,
      assistantVersionId: active.assistantVersionId,
      snapshot: active.snapshot,
    };
  }

  private async resolveActiveOrTranslate(
    input: Parameters<CanonicalActiveMemberService["resolveActive"]>[0],
  ): Promise<Awaited<ReturnType<CanonicalActiveMemberService["resolveActive"]>>> {
    try {
      return await this.canonical.resolveActive(input);
    } catch (error) {
      if (error instanceof ApiError && error.code === "RUNTIME_ACTIVE_MEMBER_MISSING") {
        throw new FinalActiveMemberUnresolvedError(input.entry.memberName);
      }
      throw error;
    }
  }

  /**
   * The standalone Call's admitted version, verified the same way the runtime verifies it.
   *
   * Read by the FROZEN version id from the durable resolution, never by the Assistant's current
   * published version: republishing after the Call ended must not change its artifact.
   */
  private async admittedStandaloneSnapshot(orgId: string, assistantVersionId: string): Promise<AssistantVersionSnapshot> {
    const [version] = await this.database.db.select().from(assistantVersions).where(and(
      eq(assistantVersions.orgId, orgId),
      eq(assistantVersions.id, assistantVersionId),
    )).limit(1);
    // The admitted version is gone. Substituting the current one would answer with a policy
    // this Call never ran under, so this fails rather than quietly upgrading -- the same rule
    // `resolveAdmittedSquad` applies to a missing member version.
    if (!version) throw Errors.notFound("assistant_version");
    return verifyAssistantVersionSnapshot(version);
  }
}
