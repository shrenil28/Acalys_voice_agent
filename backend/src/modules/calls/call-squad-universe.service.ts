import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { callRuntimeSquadGraphs, squads } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import type { SquadHandoffToolEntity } from "../squads/squad.types.js";
import {
  DEFAULT_SQUAD_UNIVERSE_BUDGET,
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

    return { frozenSquadIds: [...closure.squadIds] };
  }
}
