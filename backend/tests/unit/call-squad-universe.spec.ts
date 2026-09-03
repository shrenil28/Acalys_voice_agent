import { describe, expect, it } from "vitest";
import {
  DEFAULT_SQUAD_UNIVERSE_BUDGET,
  SquadUniverseTooLargeError,
  computeSquadClosure,
  type SquadClosureNode,
} from "../../src/modules/calls/call-squad-universe.js";
import type { SquadHandoffToolEntity } from "../../src/modules/squads/squad.types.js";

/**
 * Round C.4 -- deciding which Squads belong to a Call's frozen configuration universe.
 *
 * The invariant: every Squad the Call could reach through a `squad`-kind destination is named
 * here, exactly once, deterministically, and the walk terminates on any graph an operator can
 * build -- including cycles.
 */

const squadTool = (...toSquadIds: Array<string | null>): SquadHandoffToolEntity => ({
  name: "handoff",
  destinations: toSquadIds.map((toSquadId) => ({ kind: "squad", toSquadId })),
} as unknown as SquadHandoffToolEntity);

const otherTool = (kind: string): SquadHandoffToolEntity => ({
  name: "handoff",
  destinations: [{ kind, toSquadId: "should-not-be-walked", toMemberName: "m" }],
} as unknown as SquadHandoffToolEntity);

function graph(nodes: Record<string, SquadHandoffToolEntity[]>, memberCount = 1) {
  return (squadId: string): SquadClosureNode | undefined =>
    nodes[squadId] ? { squadId, handoffTools: nodes[squadId]!, memberCount } : undefined;
}

describe("computeSquadClosure", () => {
  it("freezes the admitted Squad alone when nothing reaches outside it", async () => {
    expect(await computeSquadClosure("A", graph({ A: [] }))).toEqual({ squadIds: ["A"] });
  });

  it("follows a squad destination into the Squad it names", async () => {
    const result = await computeSquadClosure("A", graph({ A: [squadTool("B")], B: [] }));
    expect(result.squadIds).toEqual(["A", "B"]);
  });

  it("walks transitively, so a Squad two hops away is still frozen", async () => {
    const result = await computeSquadClosure("A", graph({ A: [squadTool("B")], B: [squadTool("C")], C: [] }));
    expect(result.squadIds).toEqual(["A", "B", "C"]);
  });

  it("terminates on a cycle rather than walking it forever", async () => {
    // A -> B -> A is a legal Squad graph an operator can build, and the reason the walk
    // de-duplicates by id rather than trusting the shape.
    const result = await computeSquadClosure("A", graph({ A: [squadTool("B")], B: [squadTool("A")] }));
    expect(result.squadIds).toEqual(["A", "B"]);
  });

  it("names a Squad reachable by two routes exactly once", async () => {
    const result = await computeSquadClosure("A", graph({
      A: [squadTool("B", "C")], B: [squadTool("D")], C: [squadTool("D")], D: [],
    }));
    expect(result.squadIds).toEqual(["A", "B", "C", "D"]);
  });

  it("orders discovery by stable identity, not by the order destinations arrive", async () => {
    /**
     * Traversal must not inherit PostgreSQL's return order. The same graph presented with its
     * destinations in the opposite order has to produce the SAME universe ordering, or a retried
     * admission could freeze an identical universe under a different `origin`/order and stop
     * being reproducible evidence.
     */
    const forward = await computeSquadClosure("A", graph({ A: [squadTool("C", "B")], B: [], C: [] }));
    const reversed = await computeSquadClosure("A", graph({ A: [squadTool("B", "C")], B: [], C: [] }));
    expect(forward.squadIds).toEqual(["A", "B", "C"]);
    expect(reversed.squadIds).toEqual(forward.squadIds);
  });

  it("ignores destination kinds that do not name a saved Squad", async () => {
    /**
     * `member` stays inside the current Squad. `transient-squad` carries its definition inline,
     * so it is frozen with the destination itself and has no saved identity to key a row on.
     * `dynamic` resolves through a routing server mid-call and is unknowable at admission.
     */
    const result = await computeSquadClosure("A", graph({
      A: [otherTool("member"), otherTool("transient-squad"), otherTool("dynamic")],
    }));
    expect(result.squadIds).toEqual(["A"]);
  });

  it("skips a squad destination that names nothing", async () => {
    const result = await computeSquadClosure("A", graph({ A: [squadTool(null)] }));
    expect(result.squadIds).toEqual(["A"]);
  });

  it("still names a Squad that will not load, leaving the decision to admission", async () => {
    // Pruning the branch silently would let a deleted destination Squad shrink the universe
    // without anyone noticing; admission needs to see it to fail deterministically.
    const result = await computeSquadClosure("A", graph({ A: [squadTool("MISSING")] }));
    expect(result.squadIds).toEqual(["A", "MISSING"]);
  });

  it("REFUSES rather than truncating when the Squad budget is exceeded", async () => {
    /**
     * Truncation is the one outcome that must never happen. A universe missing Squads the Call
     * can still reach sends the runtime back to live storage exactly when the caller takes an
     * unusual route -- the failure this whole round exists to remove. Refusing the Call is the
     * honest answer.
     */
    const nodes: Record<string, SquadHandoffToolEntity[]> = {};
    const total = DEFAULT_SQUAD_UNIVERSE_BUDGET.maxSquads + 10;
    for (let index = 0; index < total; index += 1) {
      nodes[`S${String(index).padStart(4, "0")}`] =
        index + 1 < total ? [squadTool(`S${String(index + 1).padStart(4, "0")}`)] : [];
    }
    await expect(computeSquadClosure("S0000", graph(nodes))).rejects.toBeInstanceOf(SquadUniverseTooLargeError);
  });

  it("budgets MEMBERS as well as Squads, because Squad count is a poor proxy for cost", async () => {
    // One Squad with twenty thousand members is a far larger freeze than fifty Squads with five
    // each, and a count-only ceiling would wave the first one straight through.
    const huge = graph({ A: [] }, DEFAULT_SQUAD_UNIVERSE_BUDGET.maxMembers + 1);
    await expect(computeSquadClosure("A", huge)).rejects.toBeInstanceOf(SquadUniverseTooLargeError);
    try {
      await computeSquadClosure("A", huge);
    } catch (error) {
      expect((error as SquadUniverseTooLargeError).dimension).toBe("members");
      // Names the dimension and the limit, never a Squad id or member name, so it is safe to log.
      expect((error as Error).message).not.toContain("A");
    }
  });

  it("budgets DESTINATIONS, which a single Squad can inflate on its own", async () => {
    const many = Array.from({ length: DEFAULT_SQUAD_UNIVERSE_BUDGET.maxDestinations + 1 }, () => null);
    await expect(computeSquadClosure("A", graph({ A: [squadTool(...many)] })))
      .rejects.toBeInstanceOf(SquadUniverseTooLargeError);
  });
});
