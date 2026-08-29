import { describe, expect, it } from "vitest";
import { planDeletion } from "@/features/squads/squad-graph";
import {
  newHandoffTool,
  newMemberDestination,
  type SquadHandoffTool,
  type SquadMember,
} from "@/types/acalys-squad";

/**
 * Deleting on the canvas.
 *
 * A box selection spans several members and both element kinds at once, and every failure here
 * is silent: a destination left pointing at a member that no longer exists is refused by the
 * control plane on the NEXT save, long after the edit that caused it.
 */

function toolWith(destinations: string[]): SquadHandoffTool {
  return {
    ...newHandoffTool(),
    destinations: destinations.map((name) => newMemberDestination(name)),
  };
}

function member(id: string, memberName: string, tools: SquadHandoffTool[]): SquadMember {
  return {
    id,
    assistantId: `asst_${id}`,
    assistantName: memberName,
    memberName,
    description: "",
    overrides: {},
    handoffTools: tools,
    position: { x: 0, y: 0 },
  };
}

describe("planDeletion", () => {
  const greeter = member("m_greeter", "greeter", [toolWith(["specialist", "biller"])]);
  const specialist = member("m_specialist", "specialist", [toolWith(["greeter"])]);
  const biller = member("m_biller", "biller", []);
  const members = [greeter, specialist, biller];

  it("cuts only the destination behind the deleted wire", () => {
    const [wire] = greeter.handoffTools[0]!.destinations;
    const plan = planDeletion(members, [], [wire!.id]);

    expect(plan.removedMemberIds).toEqual([]);
    expect(plan.toolPatches).toHaveLength(1);
    // The tool survives with its other destination: one tool routes to many members, so
    // removing a wire must not remove the function the model calls.
    const remaining = plan.toolPatches[0]!.handoffTools[0]!.destinations;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ kind: "member", toMemberName: "biller" });
  });

  it("handles a selection spanning several members and both element kinds", () => {
    const incoming = specialist.handoffTools[0]!.destinations[0]!;
    const plan = planDeletion(members, [biller.id], [incoming.id]);

    expect(plan.removedMemberIds).toEqual([biller.id]);
    // Both survivors are patched: the selected wire cuts specialist's destination, and
    // deleting biller cuts greeter's destination NAMING biller. That second patch is the
    // point -- a destination outlives its target by name, and leaving it behind saves a
    // transfer that resolves to nothing on a live call.
    expect(plan.toolPatches.map((patch) => patch.memberId)).toEqual([greeter.id, specialist.id]);
    const greeterDestinations = plan.toolPatches[0]!.handoffTools[0]!.destinations;
    expect(greeterDestinations).toHaveLength(1);
    expect(greeterDestinations[0]).toMatchObject({ kind: "member", toMemberName: "specialist" });
    expect(plan.toolPatches[1]!.handoffTools[0]!.destinations).toEqual([]);
  });

  it("does not patch the member it is about to delete, but does patch what pointed at it", () => {
    const outgoing = greeter.handoffTools[0]!.destinations[0]!;
    const plan = planDeletion(members, [greeter.id], [outgoing.id]);

    expect(plan.removedMemberIds).toEqual([greeter.id]);
    // The doomed member is not written: patching it would save a member the next step deletes.
    expect(plan.toolPatches.map((patch) => patch.memberId)).toEqual([specialist.id]);
    // Specialist's destination named greeter, so it goes with it.
    expect(plan.toolPatches[0]!.handoffTools[0]!.destinations).toEqual([]);
  });

  it("reports nothing to do when the selection touches no stored configuration", () => {
    // React Flow reports the gesture whether or not it changes anything; a plan that claimed
    // work here would push a history entry Undo could not visibly reverse.
    expect(planDeletion(members, [], ["edge_that_is_not_a_destination"])).toEqual({
      removedMemberIds: [],
      toolPatches: [],
    });
    expect(planDeletion(members, [], [])).toEqual({ removedMemberIds: [], toolPatches: [] });
  });
});

/**
 * Requirement G: a member can be removed without its inbound wires being part of the same
 * gesture -- the node's own delete button does exactly that. Nothing else prunes the
 * destinations naming it, so the Squad is saved with a destination pointing at a member that
 * no longer exists. The control plane accepts that write (it stores the name and leaves the
 * assistant id null), and the failure only appears when a live call tries to transfer and
 * finds nothing there -- a dangling destination that is silent until it matters.
 */
describe("removing a member that other members hand off to", () => {
  const graph = () => [
    member("m1", "greeter", [toolWith(["specialist", "billing"])]),
    member("m2", "specialist", []),
    member("m3", "billing", []),
  ];

  it("prunes destinations naming the removed member even with no edges in the gesture", () => {
    const plan = planDeletion(graph(), ["m2"], []);

    expect(plan.removedMemberIds).toEqual(["m2"]);
    const patch = plan.toolPatches.find((entry) => entry.memberId === "m1");
    expect(patch?.handoffTools[0]!.destinations.map((d) => (d as { toMemberName: string }).toMemberName))
      .toEqual(["billing"]);
  });

  it("leaves unrelated destinations alone", () => {
    const plan = planDeletion(graph(), ["m3"], []);
    const patch = plan.toolPatches.find((entry) => entry.memberId === "m1");
    expect(patch?.handoffTools[0]!.destinations.map((d) => (d as { toMemberName: string }).toMemberName))
      .toEqual(["specialist"]);
  });

  it("does not patch a member that had nothing pointing at the removal", () => {
    expect(planDeletion(graph(), ["m3"], []).toolPatches.some((p) => p.memberId === "m2")).toBe(false);
  });
});
