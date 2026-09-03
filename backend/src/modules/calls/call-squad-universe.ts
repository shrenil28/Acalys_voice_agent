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
 * The traversal itself decides WHICH Squads to freeze and never reads or writes anything: the
 * caller supplies the loader, so the same walk is used by the pure unit tests and by admission
 * against a real transaction. One traversal implementation, not two that can drift.
 */

/**
 * The admission budget for one Call's frozen universe.
 *
 * Named and multi-dimensional rather than a magic Squad count, because Squad count is a poor
 * proxy for cost: one Squad with twenty thousand members is a far larger freeze than fifty
 * Squads with five each, and a count-only ceiling would wave the first one through.
 *
 * `maxSquadNestingDepth` bounds how deep a single CALL may descend at runtime; it deliberately
 * does not bound this. A Squad reachable only by a route deeper than that limit still has to be
 * frozen, because whether the limit is hit depends on the conversation, and a universe that
 * omitted it would send the runtime back to live storage exactly when the caller took an unusual
 * path. This is a resource bound on admission, not a routing rule.
 */
export type SquadUniverseBudget = {
  readonly maxSquads: number;
  readonly maxMembers: number;
  readonly maxDestinations: number;
};

export const DEFAULT_SQUAD_UNIVERSE_BUDGET: SquadUniverseBudget = {
  maxSquads: 50,
  maxMembers: 1_000,
  maxDestinations: 5_000,
};

/**
 * Raised instead of returning a partial universe.
 *
 * Truncation is the one outcome that must never happen here: a universe missing Squads the Call
 * can still reach sends the runtime back to live control-plane storage exactly when the caller
 * takes an unusual route -- which is the whole failure this round exists to remove. Refusing the
 * Call is the honest answer.
 *
 * The dimension and the limit are named so an operator can act on it; no Squad id or member name
 * is carried, so the error is safe to log.
 */
export class SquadUniverseTooLargeError extends Error {
  constructor(
    readonly dimension: "squads" | "members" | "destinations",
    readonly limit: number,
  ) {
    super(`The Call's Squad resolution graph is too large: more than ${limit} ${dimension}.`);
    this.name = "SquadUniverseTooLargeError";
  }
}

export type SquadClosureNode = {
  readonly squadId: string;
  /** Handoff tools of every member, which is where `squad`-kind destinations live. */
  readonly handoffTools: readonly SquadHandoffToolEntity[];
  /** Counted against the budget: Squad count alone is a poor proxy for freeze cost. */
  readonly memberCount: number;
};

export type SquadClosureResult = {
  /** Squad ids to freeze, admitted Squad first, then discovery order. Deterministic. */
  readonly squadIds: readonly string[];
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
export async function computeSquadClosure(
  admittedSquadId: string,
  load: (squadId: string) => Promise<SquadClosureNode | undefined> | SquadClosureNode | undefined,
  budget: SquadUniverseBudget = DEFAULT_SQUAD_UNIVERSE_BUDGET,
): Promise<SquadClosureResult> {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [admittedSquadId];
  let members = 0;
  let destinations = 0;

  while (queue.length > 0) {
    const squadId = queue.shift()!;
    if (seen.has(squadId)) continue;
    if (ordered.length >= budget.maxSquads) throw new SquadUniverseTooLargeError("squads", budget.maxSquads);
    seen.add(squadId);
    ordered.push(squadId);

    const node = await load(squadId);
    // A Squad that will not load is still NAMED. Pruning the branch would quietly turn "we froze
    // everything the Call can reach" into "we froze everything we happened to find"; admission
    // needs to see it to fail deterministically.
    if (!node) continue;

    members += node.memberCount;
    if (members > budget.maxMembers) throw new SquadUniverseTooLargeError("members", budget.maxMembers);

    /**
     * Children are sorted by Squad id before enqueueing.
     *
     * Traversal order must not depend on the order PostgreSQL happened to return tools and
     * destinations in. `IN (...)` and unordered scans have no defined order, so without this a
     * retried admission could freeze the same universe under a different discovery order -- and
     * `origin`/ordering would stop being reproducible evidence.
     */
    const children: string[] = [];
    for (const tool of node.handoffTools) {
      for (const destination of tool.destinations) {
        destinations += 1;
        if (destinations > budget.maxDestinations) {
          throw new SquadUniverseTooLargeError("destinations", budget.maxDestinations);
        }
        if (destination.kind !== "squad") continue;
        const target = destination.toSquadId;
        if (!target || seen.has(target)) continue;
        children.push(target);
      }
    }
    for (const child of [...new Set(children)].sort()) queue.push(child);
  }

  return { squadIds: ordered };
}
