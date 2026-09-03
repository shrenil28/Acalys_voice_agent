import type { SquadHandoffToolEntity } from "../squads/squad.types.js";

/**
 * Which Squads a Call may actually enter, decided once at admission.
 *
 * A Call's admitted Squad is not the whole configuration universe it can reach: a `squad`-kind
 * handoff destination carries the caller into a DIFFERENT Squad, and that Squad's members, their
 * overrides and its own destinations were, until Round C.4, read live at the moment of transfer.
 * This computes the transitive closure so all of it can be frozen together, in one transaction,
 * from one coherent view of the control plane.
 *
 * Pure traversal: it decides WHICH Squads to freeze and never reads or writes anything itself.
 */

/**
 * Bounds, because the closure is a graph an operator controls and Squads may reference each
 * other in a cycle.
 *
 * `maxSquadNestingDepth` bounds how deep a single CALL may descend at runtime; it deliberately
 * does not bound this. A Squad reachable only via a route deeper than the limit still has to be
 * frozen, because whether the limit is hit depends on the conversation, and a universe that
 * omitted it would send the runtime back to live storage exactly when the caller took an unusual
 * path. The ceiling here is a resource bound on admission, not a routing rule.
 */
export const MAX_FROZEN_SQUADS_PER_CALL = 50;

export type SquadClosureNode = {
  readonly squadId: string;
  /** Handoff tools of every member, which is where `squad`-kind destinations live. */
  readonly handoffTools: readonly SquadHandoffToolEntity[];
};

export type SquadClosureResult = {
  /** Squad ids to freeze, admitted Squad first, then discovery order. Deterministic. */
  readonly squadIds: readonly string[];
  /** True when the bound stopped the walk, so the caller can fail rather than freeze a partial universe. */
  readonly truncated: boolean;
};

/**
 * Walk `squad`-kind destinations breadth-first from the admitted Squad.
 *
 * Breadth-first and de-duplicated by squad id, so a cycle (A -> B -> A) terminates and a diamond
 * (A -> B, A -> C, both -> D) freezes D exactly once. Order is deterministic so a retry of the
 * same admission produces the same universe rather than a differently-ordered one.
 *
 * `transient-squad` destinations are deliberately NOT walked: an inline Squad definition is
 * already stored verbatim on the destination, so it is frozen the moment the destination is,
 * and it has no saved identity to key a row on. `dynamic` destinations are not walked either --
 * what they resolve to is decided by a routing server mid-call and is unknowable here; that is
 * recorded as the remaining gap rather than guessed at.
 */
export function computeSquadClosure(
  admittedSquadId: string,
  load: (squadId: string) => SquadClosureNode | undefined,
): SquadClosureResult {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [admittedSquadId];

  while (queue.length > 0) {
    const squadId = queue.shift()!;
    if (seen.has(squadId)) continue;
    if (ordered.length >= MAX_FROZEN_SQUADS_PER_CALL) {
      return { squadIds: ordered, truncated: true };
    }
    seen.add(squadId);
    ordered.push(squadId);

    const node = load(squadId);
    // A Squad that will not load is the caller's problem to report; the walk records what it
    // reached and lets admission decide, rather than silently pruning the branch.
    if (!node) continue;

    for (const tool of node.handoffTools) {
      for (const destination of tool.destinations) {
        if (destination.kind !== "squad") continue;
        const target = destination.toSquadId;
        if (!target || seen.has(target)) continue;
        queue.push(target);
      }
    }
  }

  return { squadIds: ordered, truncated: false };
}
