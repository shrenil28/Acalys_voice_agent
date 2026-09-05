import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type { SquadHandoffToolEntity } from "../squads/squad.types.js";
import type { HandoffTarget } from "./runtime-handoff.js";
import type { RuntimeVariableSource } from "./runtime-variable-bag.js";

/**
 * What a live session needs to know about the Squad it is running.
 *
 * An interface rather than a service because the session must stay testable without a
 * database, and because resolving a target is genuinely different work depending on the kind:
 * a member is a lookup, a Squad destination is another Squad's entry, and a dynamic
 * destination is a network call to somebody else's server.
 */
export interface SquadRuntimeDirectory {
  /** Which member answers when the Call connects. */
  entryMemberName(): string;

  /** The handoff tools the given member exposes to its model. */
  handoffToolsFor(memberName: string): readonly SquadHandoffToolEntity[];

  /** Tool-only member and Squad overrides, applied in that order. */
  toolOverridesFor(memberName: string): AssistantVersionSnapshot["tools"];

  /** Variable layers for a member, in increasing precedence order. */
  variableOverridesFor?(memberName: string): ReadonlyArray<{
    source: Extract<RuntimeVariableSource, "SQUAD_OVERRIDE" | "MEMBER_OVERRIDE">;
    values: Record<string, unknown>;
  }>;

  /** The Squad's operator-configured limits, as stored. */
  policy(): Record<string, unknown>;

  /**
   * Resolves a decided target to the published version that will run, with overrides applied.
   *
   * Returns null when the target cannot be run -- a member that no longer exists, a Squad that
   * was deleted, a routing server that answered with nothing. The session treats that as a
   * failed handoff the assistant can talk around, never as a reason to drop the call.
   */
  resolveTarget(target: HandoffTarget): Promise<ResolvedHandoffTarget | null>;
}

export type ResolvedHandoffTarget = {
  /** How the new member is addressed inside its Squad. */
  memberName: string;
  /** The published version that will run. */
  snapshot: AssistantVersionSnapshot;
  /**
   * The published version's identity, when there is one.
   *
   * Null for a transient member, whose configuration is inline and was never published. Carried
   * so a captured artifact message can name the exact configuration that produced it -- member
   * name alone is mutable, and a rename would orphan the provenance.
   */
  assistantVersionId?: string | null;
  /**
   * WHICH frozen universe node this member belongs to.
   *
   * A member name is only unique inside one node -- two transient Squads may each define a
   * `specialist` -- so a consumer reconstructing the active member later needs the node as well
   * as the name. Carried here so the arrival can freeze it and nothing has to guess afterwards.
   */
  squadNodeKey?: string | null;
  /**
   * Whether this handoff moved the call into a different Squad.
   *
   * Tracked because Squad-to-Squad nesting is bounded separately from the handoff count: ten
   * transfers inside one Squad is a busy call, three Squads deep is a structure nobody meant.
   */
  enteredSquad: boolean;
  /** Destination/member/Squad static values, in increasing precedence order. */
  variableOverrides?: ReadonlyArray<{
    source: Extract<RuntimeVariableSource, "SQUAD_OVERRIDE" | "MEMBER_OVERRIDE">;
    values: Record<string, unknown>;
  }>;
};
