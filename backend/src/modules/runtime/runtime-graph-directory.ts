import type { HandoffTarget } from "./runtime-handoff.js";
import type { ResolvedHandoffTarget, SquadRuntimeDirectory } from "./runtime-squad-directory.js";
import type { RuntimeSquadGraph } from "./runtime-squad-resolution.service.js";
import type { SquadHandoffToolEntity } from "../squads/squad.types.js";

/**
 * The directory a live session talks to, backed by the graph frozen at admission.
 *
 * It reads from that graph and nowhere else. No database call happens mid-conversation, which
 * is the point: a Squad edited while a call is in progress must not change who the caller is
 * routed to halfway through. The Call executes the multi-agent system it was admitted with.
 */
export class RuntimeGraphDirectory implements SquadRuntimeDirectory {
  constructor(private readonly graph: RuntimeSquadGraph) {}

  entryMemberName(): string {
    return this.graph.entryMemberName;
  }

  handoffToolsFor(memberName: string): readonly SquadHandoffToolEntity[] {
    return this.graph.members.find((member) => member.memberName === memberName)?.handoffTools ?? [];
  }

  policy(): Record<string, unknown> {
    return this.graph.policy;
  }

  async resolveTarget(target: HandoffTarget): Promise<ResolvedHandoffTarget | null> {
    // Only member destinations resolve from a single Squad's own graph. Squad-to-Squad and
    // dynamic destinations reach outside it and need their own resolution path; returning null
    // makes them a failed handoff the assistant can talk around rather than a silent no-op.
    if (target.kind !== "member") return null;

    const member = this.graph.members.find((candidate) => candidate.memberName === target.memberName);
    if (!member) return null;

    return {
      memberName: member.memberName,
      snapshot: member.snapshot,
      // Still inside the same Squad, so nesting depth has not changed.
      enteredSquad: false,
    };
  }
}
