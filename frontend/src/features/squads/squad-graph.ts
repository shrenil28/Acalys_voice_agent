import type { SquadHandoffTool, SquadMember } from "@/types/acalys-squad";

/**
 * What one delete gesture on the canvas actually changes in the Squad.
 *
 * Pure, and separated from the component for the same reason the board geometry is: a
 * box-selected delete spans several members and both element kinds at once, and asserting
 * "three nodes and two wires went, and the destinations naming them went with them" through a
 * rendered React Flow canvas would test the library, not this decision.
 */

export type DeletionPlan = {
  /** Members to remove outright. */
  removedMemberIds: string[];
  /** Surviving members whose handoff tools lost a destination, with the new tool list. */
  toolPatches: { memberId: string; handoffTools: SquadHandoffTool[] }[];
};

export function planDeletion(
  members: readonly SquadMember[],
  removedNodeIds: readonly string[],
  /** Edge ids are destination ids: the canvas draws one edge per destination. */
  removedEdgeIds: readonly string[],
): DeletionPlan {
  const removedMembers = new Set(removedNodeIds);
  const removedDestinations = new Set(removedEdgeIds);
  /**
   * Members are addressed by NAME, so a destination survives its target by name alone.
   *
   * Pruning only by edge id was enough for a canvas gesture, where React Flow reports the
   * connected edges alongside the node. It is not enough for the node's own delete button,
   * which removes one member and no edges -- leaving other members holding a destination that
   * names something gone. The control plane stores that write without complaint, so the break
   * surfaces only when a live call tries to transfer.
   */
  const removedNames = new Set(
    members.filter((member) => removedMembers.has(member.id)).map((member) => member.memberName),
  );
  const toolPatches: DeletionPlan["toolPatches"] = [];

  for (const member of members) {
    // A member being deleted needs no destination surgery: it is going away with its tools.
    if (removedMembers.has(member.id)) continue;
    if (removedDestinations.size === 0 && removedNames.size === 0) continue;

    const handoffTools = member.handoffTools.map((tool) => ({
      ...tool,
      destinations: tool.destinations.filter(
        (destination) =>
          !removedDestinations.has(destination.id) &&
          !(destination.kind === "member" && removedNames.has(destination.toMemberName)),
      ),
    }));
    const changed = handoffTools.some(
      (tool, index) => tool.destinations.length !== member.handoffTools[index]!.destinations.length,
    );
    if (changed) toolPatches.push({ memberId: member.id, handoffTools });
  }

  return { removedMemberIds: [...removedMembers], toolPatches };
}
