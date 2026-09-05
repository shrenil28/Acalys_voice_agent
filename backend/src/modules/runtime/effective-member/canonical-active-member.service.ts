import { Injectable } from "@nestjs/common";
import { and, desc, eq } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { ApiError } from "../../../common/errors/api-error.js";
import {
  callHandoffBoundaries, callRuntimeArrivals, callRuntimeResolutions,
} from "../../../common/db/schema.js";
import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";
import { RuntimeSquadResolutionService } from "../runtime-squad-resolution.service.js";

/** The exact member a Call is currently being served by, and how that was established. */
export type CanonicalActiveMember = {
  memberName: string;
  snapshot: AssistantVersionSnapshot;
  assistantVersionId: string | null;
  /** The frozen universe node the member belongs to; null before any handoff. */
  squadNodeKey: string | null;
  /** The arrival that made this member active; null while the entry member still holds the Call. */
  arrivalId: string | null;
  /** Structural provenance, for explainability -- never an input to any policy decision. */
  source: "admitted_entry" | "completed_arrival" | "pre_arrival_boundary";
};

/**
 * One answer to "who is serving this Call right now", for every runtime consumer.
 *
 * Before this, each consumer reconstructed the active member for itself, and each one could be
 * subtly wrong in a different way -- from a member name that two nodes may share, from whichever
 * arrival happened to be newest, from live control-plane state, or from the presence of artifact
 * rows that a privacy-suppressed member would never have produced.
 *
 * The chain, and every link is exact:
 *
 *   latest COMPLETED boundary -> its arrival_id -> the frozen node and member that arrival names
 *
 * A `prepared` boundary is deliberately not consulted. It records that a transfer was about to be
 * attempted, not that it happened, so the source member is still authoritative until the
 * transition linearizes. An orphan arrival -- one no boundary references -- never becomes active
 * for the same reason.
 */
@Injectable()
export class CanonicalActiveMemberService {
  constructor(
    private readonly database: Database,
    private readonly resolution: RuntimeSquadResolutionService,
  ) {}

  async resolveActive(input: {
    orgId: string;
    callId: string;
    /** The Call's admitted entry, used only while no handoff has completed. */
    entry: { memberName: string; snapshot: AssistantVersionSnapshot; assistantVersionId: string | null };
    /**
     * Resolves a member by name within the ADMITTED graph, for Calls that predate arrival truth.
     * Never consulted when the Call owns any arrival.
     */
    resolveLegacyMember?: (memberName: string) => { snapshot: AssistantVersionSnapshot; assistantVersionId: string | null } | undefined;
  }): Promise<CanonicalActiveMember> {
    const [boundary] = await this.database.db.select({
      arrivalId: callHandoffBoundaries.arrivalId,
      toMemberName: callHandoffBoundaries.toMemberName,
    })
      .from(callHandoffBoundaries)
      .where(and(
        eq(callHandoffBoundaries.orgId, input.orgId),
        eq(callHandoffBoundaries.callId, input.callId),
        // COMPLETED only. A prepared boundary is evidence of an attempt, and treating it as a
        // transition would hand the Call to a member it never actually reached.
        eq(callHandoffBoundaries.state, "completed"),
      ))
      .orderBy(desc(callHandoffBoundaries.handoffNumber))
      .limit(1);

    if (!boundary) {
      return {
        memberName: input.entry.memberName,
        snapshot: input.entry.snapshot,
        assistantVersionId: input.entry.assistantVersionId,
        squadNodeKey: null,
        arrivalId: null,
        source: "admitted_entry",
      };
    }

    if (!boundary.arrivalId) {
      /**
       * A completed transfer that names no arrival means one of two opposite things, and the
       * Call itself says which -- it is not inferred.
       *
       * Asking "does this Call own any arrivals" was the first attempt and it decays into a
       * trap: a future bug that stops arrivals being written produces a Call with zero arrivals,
       * indistinguishable from a historical one, and the compatibility path would quietly absorb
       * a live regression. Compatibility must not become an escape hatch for corruption.
       *
       * So the Call records what it was ADMITTED under. A Call admitted under arrival semantics
       * that reaches here has a gap in its record, and there is no safe guess: falling back would
       * claim it is served by a member it demonstrably left.
       */
      const [resolution] = await this.database.db
        .select({ version: callRuntimeResolutions.arrivalTruthVersion })
        .from(callRuntimeResolutions)
        .where(and(
          eq(callRuntimeResolutions.orgId, input.orgId),
          eq(callRuntimeResolutions.callId, input.callId),
        )).limit(1);
      if (resolution?.version != null) {
        throw new ApiError(409, "RUNTIME_ACTIVE_MEMBER_UNATTRIBUTABLE", "This Call completed a handoff that names no arrival, so its active member cannot be identified.", {});
      }

      const legacy = boundary.toMemberName ? input.resolveLegacyMember?.(boundary.toMemberName) : undefined;
      if (!legacy) {
        return {
          memberName: input.entry.memberName, snapshot: input.entry.snapshot,
          assistantVersionId: input.entry.assistantVersionId,
          squadNodeKey: null, arrivalId: null, source: "admitted_entry",
        };
      }
      return {
        memberName: boundary.toMemberName!,
        snapshot: legacy.snapshot,
        assistantVersionId: legacy.assistantVersionId,
        squadNodeKey: null,
        arrivalId: null,
        source: "pre_arrival_boundary",
      };
    }

    const [arrival] = await this.database.db.select().from(callRuntimeArrivals)
      .where(and(
        eq(callRuntimeArrivals.orgId, input.orgId),
        eq(callRuntimeArrivals.callId, input.callId),
        eq(callRuntimeArrivals.id, boundary.arrivalId),
      )).limit(1);
    if (!arrival) {
      // The boundary names an arrival that does not exist. Fail closed: guessing here would put
      // the Call under a policy nobody chose.
      throw new ApiError(409, "RUNTIME_ARRIVAL_MISSING", "A completed handoff references an arrival this Call does not own.", {
        arrivalId: boundary.arrivalId,
      });
    }

    const frozen = arrival.frozenInputs as {
      resolvedMemberName?: string;
      resolvedSquadNodeKey?: string | null;
      resolvedAssistantVersionId?: string | null;
    };
    const memberName = frozen.resolvedMemberName;
    const nodeKey = frozen.resolvedSquadNodeKey ?? null;
    if (!memberName) {
      throw new ApiError(409, "RUNTIME_ARRIVAL_INCOMPLETE", "A frozen arrival does not name the member it resolved to.", {
        arrivalId: arrival.id,
      });
    }

    if (!nodeKey) {
      // A Call that never entered a Squad node: the arrival named an Assistant directly, so its
      // own frozen evidence is the whole answer.
      return {
        memberName,
        snapshot: input.entry.snapshot,
        assistantVersionId: frozen.resolvedAssistantVersionId ?? null,
        squadNodeKey: null,
        arrivalId: arrival.id,
        source: "completed_arrival",
      };
    }

    // The node is read frozen. Whether it was admitted, reachable, transient or dynamically
    // routed is invisible from here, and deliberately so: a consumer must behave identically
    // however the member was reached.
    const graph = await this.resolution.resolveFrozenSquad(input.orgId, input.callId, nodeKey);
    const member = graph.members.find((candidate) => candidate.memberName === memberName);
    if (!member) {
      throw new ApiError(409, "RUNTIME_ACTIVE_MEMBER_MISSING", "The frozen node for this Call does not contain the member its arrival names.", {
        arrivalId: arrival.id,
      });
    }

    return {
      memberName: member.memberName,
      snapshot: member.snapshot,
      assistantVersionId: member.assistantVersionId,
      squadNodeKey: nodeKey,
      arrivalId: arrival.id,
      source: "completed_arrival",
    };
  }
}
