import { describe, expect, it } from "vitest";
import {
  MAX_FROZEN_SQUADS_PER_CALL,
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

function graph(nodes: Record<string, SquadHandoffToolEntity[]>) {
  return (squadId: string): SquadClosureNode | undefined =>
    nodes[squadId] ? { squadId, handoffTools: nodes[squadId]! } : undefined;
}

describe("computeSquadClosure", () => {
  it("freezes the admitted Squad alone when nothing reaches outside it", () => {
    const result = computeSquadClosure("A", graph({ A: [] }));
    expect(result).toEqual({ squadIds: ["A"], truncated: false });
  });

  it("follows a squad destination into the Squad it names", () => {
    const result = computeSquadClosure("A", graph({ A: [squadTool("B")], B: [] }));
    expect(result.squadIds).toEqual(["A", "B"]);
  });

  it("walks transitively, so a Squad two hops away is still frozen", () => {
    const result = computeSquadClosure("A", graph({ A: [squadTool("B")], B: [squadTool("C")], C: [] }));
    expect(result.squadIds).toEqual(["A", "B", "C"]);
  });

  it("terminates on a cycle rather than walking it forever", () => {
    // A -> B -> A is a legal Squad graph an operator can build, and the reason the walk
    // de-duplicates by id rather than trusting the shape.
    const result = computeSquadClosure("A", graph({ A: [squadTool("B")], B: [squadTool("A")] }));
    expect(result.squadIds).toEqual(["A", "B"]);
    expect(result.truncated).toBe(false);
  });

  it("names a Squad reachable by two routes exactly once", () => {
    const result = computeSquadClosure("A", graph({
      A: [squadTool("B", "C")], B: [squadTool("D")], C: [squadTool("D")], D: [],
    }));
    expect(result.squadIds).toEqual(["A", "B", "C", "D"]);
  });

  it("is deterministic, so a retried admission freezes the same universe", () => {
    const nodes = { A: [squadTool("C", "B")], B: [squadTool("D")], C: [squadTool("D")], D: [] };
    const first = computeSquadClosure("A", graph(nodes));
    const second = computeSquadClosure("A", graph(nodes));
    expect(first.squadIds).toEqual(second.squadIds);
  });

  it("ignores destination kinds that do not name a saved Squad", () => {
    /**
     * `member` stays inside the current Squad. `transient-squad` carries its definition inline,
     * so it is frozen with the destination itself and has no saved identity to key a row on.
     * `dynamic` resolves through a routing server mid-call and is unknowable at admission.
     */
    const result = computeSquadClosure("A", graph({
      A: [otherTool("member"), otherTool("transient-squad"), otherTool("dynamic")],
    }));
    expect(result.squadIds).toEqual(["A"]);
  });

  it("skips a squad destination that names nothing", () => {
    const result = computeSquadClosure("A", graph({ A: [squadTool(null)] }));
    expect(result.squadIds).toEqual(["A"]);
  });

  it("still names a Squad that will not load, leaving the decision to admission", () => {
    // Pruning the branch silently would let a deleted destination Squad shrink the universe
    // without anyone noticing; admission needs to see it to fail deterministically.
    const result = computeSquadClosure("A", graph({ A: [squadTool("MISSING")] }));
    expect(result.squadIds).toEqual(["A", "MISSING"]);
  });

  it("reports truncation rather than silently freezing a partial universe", () => {
    const nodes: Record<string, SquadHandoffToolEntity[]> = {};
    const total = MAX_FROZEN_SQUADS_PER_CALL + 10;
    for (let index = 0; index < total; index += 1) {
      nodes[`S${index}`] = index + 1 < total ? [squadTool(`S${index + 1}`)] : [];
    }
    const result = computeSquadClosure("S0", graph(nodes));
    expect(result.truncated).toBe(true);
    expect(result.squadIds).toHaveLength(MAX_FROZEN_SQUADS_PER_CALL);
    // Truncated is a REPORT, not a fallback: admission must refuse rather than run a Call whose
    // universe is missing Squads it can still reach.
  });
});
