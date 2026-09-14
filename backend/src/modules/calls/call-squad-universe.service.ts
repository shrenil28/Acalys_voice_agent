import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { callRuntimeSquadGraphs, squads } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import type { SquadHandoffToolEntity } from "../squads/squad.types.js";
import { deriveTransientSquadId } from "../runtime/runtime-squad-resolution.service.js";
import {
  assertProviderCompliance,
  handoffOverrideLayers,
  overrideLayerComplianceIssues,
  providerComplianceIssues,
  type ComplianceMode,
  type ProviderSelections,
} from "../model-catalog/provider-compliance.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";
import { assertMemberConfigurationPublishable } from "../model-catalog/catalogue-conformance.js";
import { assertExecutableMembers } from "../runtime/runtime-pipeline-support.js";
import { assertModelsNotRetiredTx } from "../model-catalog/model-lifecycle.js";
import { AssistantVersionSnapshotSchema as MemberSnapshotSchema } from "../assistants/assistant-version.schemas.js";

/**
 * What a normalized inline Squad contributes to the frozen universe.
 *
 * Structurally what a saved Squad contributes, minus `revision`: an inline definition has no
 * control-plane row to be a revision OF, which is precisely why it needed freezing here.
 */
type TransientFrozenGraph = {
  entryMemberName: string;
  members: unknown;
  overrides?: Record<string, unknown>;
  variables?: unknown;
  policy?: Record<string, unknown>;
};
import {
  DEFAULT_SQUAD_UNIVERSE_BUDGET,
  SquadUniverseTooLargeError,
  computeSquadClosure,
  type SquadUniverseBudget,
} from "./call-squad-universe.js";

/**
 * Freezing the Squad universe a Call may enter, once, at admission.
 *
 * The control plane may read mutable configuration DURING admission. Runtime may not. This
 * service is the boundary between those two statements: after it commits, every Squad the Call
 * can statically reach has an immutable row, and the runtime never looks at `squads` again.
 */

/**
 * A Squad in the universe changed while the universe was being built.
 *
 * The application runs at READ COMMITTED, so one transaction is not one snapshot. Every Squad is
 * read `FOR SHARE` -- which blocks writers, since all of them bump `squads.revision` under that
 * same row lock -- and every revision is re-verified after the WHOLE closure is captured. Raised
 * rather than committing a universe that mixes one Squad as it was before an edit with another
 * as it was after.
 */
export class SquadUniverseIncoherentError extends ApiError {
  constructor(squadId: string) {
    super(
      409,
      "SQUAD_UNIVERSE_INCOHERENT",
      "A Squad changed while the Call's configuration universe was being frozen.",
      { squadId },
      true,
    );
  }
}

type FrozenSquadGraph = {
  squadId: string;
  revision: number;
  entryMemberName: string;
  overrides: Record<string, unknown>;
  variables: Array<{ name: string; value: string }>;
  policy: Record<string, unknown>;
  members: Array<{
    memberName: string;
    assistantId: string | null;
    assistantVersionId: string | null;
    handoffTools: unknown[];
    assistantOverrides: Record<string, unknown>;
    transientAssistant: Record<string, unknown> | null;
  }>;
};

@Injectable()
export class CallSquadUniverseService {
  /**
   * Capture, verify, then write -- strictly in that order.
   *
   * ```
   *   lock/read/capture every Squad in the closure
   *   budget checks
   *   re-verify EVERY captured revision
   *   insert the immutable rows
   * ```
   *
   * Re-verification happens after the WHOLE closure is captured, not per node as it is read.
   * Verifying node A at the moment A is read says nothing about A changing while B and C are
   * still being walked, which is exactly the window a long closure opens.
   *
   * Runs inside the caller's admission transaction and writes nothing of its own on failure, so
   * a Call has either its entire static universe or none of it. There is no state in which some
   * Squads are frozen and the rest would be resolved live.
   */
  async freezeTx(
    tx: any,
    input: {
      orgId: string;
      callId: string;
      admittedSquadId: string;
      /** Reads and LOCKS one Squad, returning its frozen layers and coherence token. */
      loadSquad: (squadId: string) => Promise<FrozenSquadGraph>;
      /**
       * Normalizes one inline Squad definition into a frozen graph, resolving any saved
       * Assistant it references under this Call's organization. Absent for callers that cannot
       * reach transient destinations.
       */
      resolveTransient?: (definition: Record<string, unknown>) => Promise<TransientFrozenGraph>;
      budget?: SquadUniverseBudget;
    },
  ): Promise<{ frozenSquadIds: string[] }> {
    const captured = new Map<string, FrozenSquadGraph>();

    const closure = await computeSquadClosure(
      input.admittedSquadId,
      async (squadId) => {
        // Throws for a Squad that is missing or deleted, which fails admission deterministically
        // rather than freezing a smaller universe than the Call can reach.
        const graph = await input.loadSquad(squadId);
        captured.set(squadId, graph);
        return {
          squadId,
          handoffTools: graph.members.flatMap(
            (member) => (member.handoffTools ?? []) as SquadHandoffToolEntity[],
          ),
          memberCount: graph.members.length,
        };
      },
      input.budget ?? DEFAULT_SQUAD_UNIVERSE_BUDGET,
    );

    /**
     * The coherence gate. Every captured Squad must still be at the revision it was read at.
     *
     * `FOR SHARE` already blocks writers for the rest of the transaction, so this catches the
     * remaining window: a writer that committed between an early node's read and a later node's,
     * which no lock taken afterwards can undo.
     */
    for (const squadId of closure.squadIds) {
      const graph = captured.get(squadId);
      if (!graph) continue;
      const [live] = await tx.select({ revision: squads.revision }).from(squads)
        .where(and(eq(squads.orgId, input.orgId), eq(squads.id, squadId))).limit(1);
      if (!live || live.revision !== graph.revision) throw new SquadUniverseIncoherentError(squadId);
    }

    for (const squadId of closure.squadIds) {
      const graph = captured.get(squadId);
      if (!graph) continue;
      await tx.insert(callRuntimeSquadGraphs).values({
        id: newId("callRuntimeSquadGraph"),
        orgId: input.orgId,
        callId: input.callId,
        squadId,
        origin: squadId === input.admittedSquadId ? "admitted" : "reachable",
        entryMemberName: graph.entryMemberName,
        // The Squad-wide override LAYER, stored as an input to the canonical resolver. Never a
        // resolved effective member: precedence lives in exactly one place, and freezing its
        // output would make every future precedence correction a compatibility problem.
        membersOverrides: graph.overrides ?? {},
        variables: graph.variables ?? [],
        policy: graph.policy ?? {},
        members: graph.members,
        squadRevision: graph.revision,
      });
    }

    /**
     * Inline Squad definitions become ordinary frozen nodes, keyed by the digest of the
     * definition as declared.
     *
     * Without this an inline Squad was the one piece of configuration still parsed and resolved
     * at handoff time -- the sole live read left in a runtime that is otherwise frozen-only. It
     * is knowable now, so it is resolved now.
     *
     * Deduplicated by digest: the same definition reached twice in one admission is one node,
     * which is also what guarantees a saved Assistant it names cannot resolve to two different
     * versions inside one Call universe.
     */
    const transientIds: string[] = [];
    if (input.resolveTransient) {
      const budget = input.budget ?? DEFAULT_SQUAD_UNIVERSE_BUDGET;
      const pending: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();

      const discover = (tools: readonly SquadHandoffToolEntity[]) => {
        for (const tool of tools) {
          for (const destination of tool.destinations) {
            if (destination.kind !== "transient-squad" || !destination.transientSquad) continue;
            const digest = deriveTransientSquadId(destination.transientSquad);
            if (seen.has(digest)) continue;
            seen.add(digest);
            pending.push(destination.transientSquad);
          }
        }
      };

      for (const squadId of closure.squadIds) {
        const graph = captured.get(squadId);
        if (!graph) continue;
        for (const member of graph.members) {
          discover((member.handoffTools ?? []) as SquadHandoffToolEntity[]);
        }
      }

      /**
       * A worklist rather than a recursive call, so ONE budget governs the whole expansion.
       *
       * A fresh counter per level is the classic way a depth bound stops bounding anything: each
       * call sees a small number and the aggregate grows without limit. The saved closure and the
       * inline definitions it reaches expand the same universe, so they are counted together.
       */
      const normalized = new Map<string, Awaited<ReturnType<NonNullable<typeof input.resolveTransient>>>>();
      let complianceMode: ComplianceMode | undefined;
      while (pending.length > 0) {
        const definition = pending.shift()!;
        const digest = deriveTransientSquadId(definition);
        if (closure.squadIds.length + normalized.size >= budget.maxSquads) {
          throw new SquadUniverseTooLargeError("squads", budget.maxSquads);
        }
        const graph = await input.resolveTransient(definition);
        /**
         * HIPAA provider enforcement for an inline Squad's members, judged on the normalized
         * snapshots -- the configuration that would actually run if a handoff reached it. Read
         * once, and only when a transient Squad exists, so a Call without one pays nothing.
         */
        complianceMode ??= await readComplianceModeTx(tx, input.orgId);
        const mode = complianceMode;
        const transientMembers = graph.members as ReadonlyArray<{
          memberName: string; snapshot: unknown; assistantOverrides?: unknown; handoffTools?: unknown;
        }>;
        assertProviderCompliance(mode, [
          ...transientMembers.flatMap((member) => providerComplianceIssues(mode, (member.snapshot ?? {}) as ProviderSelections, member.memberName)),
          // Every override layer that could replace a member's provider after admission.
          ...overrideLayerComplianceIssues(mode, [
            { path: "squad.overrides", document: graph.overrides },
            ...transientMembers.flatMap((member) => [
              { path: "assistantOverrides", document: member.assistantOverrides, member: member.memberName },
              ...handoffOverrideLayers(member.handoffTools, member.memberName),
            ]),
          ]),
        ]);
        /**
         * The members of an inline Squad are reachable members too. Each must be executable here,
         * and an inline member -- one naming no saved Assistant, so never published -- is held to
         * the publish gates. A member naming a saved Assistant carries a published snapshot, which
         * passed them when it was published.
         */
        const judged = (graph.members as ReadonlyArray<{ memberName: string; assistantId?: string | null; snapshot: unknown }>)
          .flatMap((member) => {
            const parsed = MemberSnapshotSchema.safeParse(member.snapshot);
            if (!parsed.success) return [];
            if (!member.assistantId) assertMemberConfigurationPublishable(member.memberName, parsed.data);
            return [{ memberName: member.memberName, snapshot: parsed.data }];
          });
        assertExecutableMembers(judged);
        await assertModelsNotRetiredTx(tx, judged);
        normalized.set(digest, graph);
        // Nested inline definitions are discovered from the NORMALIZED members, so a transient
        // member's own destinations expand the universe exactly as a saved member's do.
        for (const member of graph.members as ReadonlyArray<{ handoffTools?: unknown[] }>) {
          discover((member.handoffTools ?? []) as SquadHandoffToolEntity[]);
        }
      }

      // Sorted, so a retried admission freezes the same universe in the same order.
      for (const digest of [...normalized.keys()].sort()) {
        const graph = normalized.get(digest)!;
        await tx.insert(callRuntimeSquadGraphs).values({
          id: newId("callRuntimeSquadGraph"),
          orgId: input.orgId,
          callId: input.callId,
          squadId: null,
          transientDigest: digest,
          origin: "transient",
          entryMemberName: graph.entryMemberName,
          membersOverrides: graph.overrides ?? {},
          variables: graph.variables ?? [],
          policy: graph.policy ?? {},
          /**
           * Stored in the same shape a saved Squad freezes, so `resolveFrozenSquad` reads one
           * kind of member and nothing downstream needs a transient special case. An inline
           * member's configuration IS its `transientAssistant`; a member that named a saved
           * Assistant carries the exact version resolved at admission.
           */
          members: (graph.members as ReadonlyArray<{
            memberName: string; assistantId: string | null; assistantVersionId: string | null;
            snapshot: unknown; assistantOverrides: Record<string, unknown>; handoffTools?: unknown[];
          }>).map((member) => ({
            memberName: member.memberName,
            assistantId: member.assistantId,
            assistantVersionId: member.assistantVersionId,
            transientAssistant: member.assistantId ? null : member.snapshot,
            assistantOverrides: member.assistantOverrides,
            handoffTools: member.handoffTools ?? [],
          })),
          squadRevision: null,
        });
        transientIds.push(digest);
      }
    }

    return { frozenSquadIds: [...closure.squadIds, ...transientIds] };
  }
}
