import { ApiError } from "../../common/errors/api-error.js";
import type { HandoffTarget } from "./runtime-handoff.js";
import type { ResolvedHandoffTarget, SquadRuntimeDirectory } from "./runtime-squad-directory.js";
import { isExecutionOwnershipFailure } from "./context-history/runtime-context-history-sink.js";
import { deriveTransientSquadId } from "./runtime-squad-resolution.service.js";
import type { RuntimeSquadGraph, RuntimeSquadResolutionService } from "./runtime-squad-resolution.service.js";
import type { SquadHandoffToolEntity } from "../squads/squad.types.js";
import { ToolConfigSchema } from "../assistants/assistant.schemas.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";

/** Matches the Squad handoff policy default, so an unset limit still bounds the call. */
const DEFAULT_MAX_SQUAD_NESTING = 5;
import type { RuntimeDynamicDestinationService } from "./runtime-dynamic-destination.service.js";
import { readVariableValues } from "./runtime-variable-bag.js";

/**
 * The directory a live session talks to, backed by the graph frozen at admission.
 *
 * Member destinations are answered from that graph and nowhere else -- no database read happens
 * for them mid-conversation, so a Squad edited while a call is in progress cannot reroute the
 * caller. Destinations that reach OUTSIDE the admitted Squad are different: another Squad, or
 * an inline definition, was never part of what was frozen, so they are resolved on demand and
 * the resolution is confined to that one lookup.
 */
export class RuntimeGraphDirectory implements SquadRuntimeDirectory {
  /** Squads entered mid-call, kept so a caller sent back to one is not re-resolved. */
  private readonly entered = new Map<string, RuntimeSquadGraph>();
  private current: RuntimeSquadGraph;
  /**
   * How deep into Squad-to-Squad nesting this call currently is.
   *
   * Tracked HERE as well as in the handoff planner because a dynamic destination reaches a
   * Squad by a route the planner cannot see: it decides on a `dynamic` target, which carries
   * no nesting implication, and only the routing server's answer turns it into a Squad entry.
   * Without this the bound would be sidesteppable by returning a Squad from a routing server.
   */
  private depth = 0;

  constructor(
    private readonly admitted: RuntimeSquadGraph,
    private readonly orgId?: string,
    /** Absent for a Squad that cannot reach outside itself, which needs no further lookups. */
    private readonly resolution?: Pick<RuntimeSquadResolutionService, "resolveFrozenSquad">,
    /** Absent when no destination asks a server where to route. */
    private readonly dynamic?: RuntimeDynamicDestinationService,
    /** Supplied so a routing server can decide on what was actually said. */
    private readonly context?: { callId: string; messages: () => ReadonlyArray<{ role: string; content: string }> },
    /**
     * Admits a dynamically named Squad into this Call's universe, once, under live execution
     * authority. Supplied by the session because only it holds the authority; absent for a
     * directory that cannot route dynamically.
     *
     * The fence lives on the far side of this seam deliberately: a routing request issued by a
     * worker that has since lost the Call may still return, and its answer must be inert rather
     * than merely refused later.
     */
    private readonly admitDynamicSquad?: (squadId: string) => Promise<void>,
  ) {
    this.current = admitted;
  }

  entryMemberName(): string {
    return this.admitted.entryMemberName;
  }

  handoffToolsFor(memberName: string): readonly SquadHandoffToolEntity[] {
    // Scoped to the Squad the caller is IN, which may not be the one they started in.
    return this.current.members.find((member) => member.memberName === memberName)?.handoffTools ?? [];
  }

  toolOverridesFor(memberName: string): AssistantVersionSnapshot["tools"] {
    const member = this.current.members.find((candidate) => candidate.memberName === memberName);
    return [
      ...readToolAppend(member?.assistantOverrides),
      ...readToolAppend(this.current.overrides),
    ];
  }

  variableOverridesFor(memberName: string) {
    const member = this.current.members.find((candidate) => candidate.memberName === memberName);
    const declared = Object.fromEntries((this.current.variables ?? []).map((variable) => [variable.name, variable.value]));
    return [
      { source: "SQUAD_OVERRIDE" as const, values: declared },
      { source: "MEMBER_OVERRIDE" as const, values: readVariableValues(member?.assistantOverrides) },
      { source: "SQUAD_OVERRIDE" as const, values: readVariableValues(this.current.overrides) },
    ];
  }

  policy(): Record<string, unknown> {
    // The admitted Squad's policy governs the whole call. A Squad entered mid-conversation
    // must not be able to raise the ceiling the operator set on the call that started it.
    return this.admitted.policy;
  }

  async resolveTarget(target: HandoffTarget): Promise<ResolvedHandoffTarget | null> {
    if (target.kind === "member") {
      const resolved = this.resolveMember(this.current, target.memberName, false);
      return resolved ? this.withDestinationOverrides(resolved, target.assistantOverrides) : null;
    }
    if (target.kind === "squad") {
      const resolved = await this.resolveSquad(target.squadId, target.entryMemberName);
      return resolved ? this.withDestinationOverrides(resolved, target.assistantOverrides, target.squadOverrides) : null;
    }
    if (target.kind === "transient-squad") {
      const resolved = await this.resolveTransient(target.squad, target.entryMemberName);
      return resolved ? this.withDestinationOverrides(resolved, target.assistantOverrides, target.squadOverrides) : null;
    }
    return this.resolveDynamic(target.server, target.parameters);
  }

  /**
   * Asks the customer's routing server, then resolves whatever it names.
   *
   * The answer is untrusted: it comes from outside and it decides who a caller talks to. Every
   * form it can take goes back through the same org-scoped resolution a configured destination
   * would, so a response naming another tenant resolves to nothing.
   */
  private async resolveDynamic(
    server: Record<string, unknown>,
    parameters: Record<string, unknown>,
  ): Promise<ResolvedHandoffTarget | null> {
    if (!this.dynamic || !this.orgId || !this.context) return null;

    const outcome = await this.dynamic.resolve({
      orgId: this.orgId,
      callId: this.context.callId,
      server,
      parameters,
      graph: this.current,
      messages: this.context.messages(),
    });

    if (outcome.outcome === "resolved") return outcome.target;
    // A Squad still enters through the Squad path, which owns the nesting bound -- a routing
    // server must not be able to sidestep it by naming a Squad directly.
    if (outcome.outcome === "squad") {
      /**
       * Admitted to the universe BEFORE it is entered.
       *
       * A dynamically named Squad has no frozen node -- it was not knowable at admission -- so
       * without this it resolves to nothing at all. Freezing first is also what makes the
       * decision replayable: the Call owns the answer from here on, and the routing server is
       * never consulted again about this transfer.
       */
      if (this.admitDynamicSquad) {
        try {
          await this.admitDynamicSquad(outcome.squadId);
        } catch (error) {
          // An ownership failure is fatal to this worker and must not be softened into a routing
          // miss; anything else is a handoff that did not happen.
          if (isExecutionOwnershipFailure(error)) throw error;
          return null;
        }
      }
      return this.resolveSquad(outcome.squadId, outcome.entryMemberName);
    }
    // Declined and failed are both a handoff that did not happen. The assistant hears about it
    // and carries on; neither drops the call.
    return null;
  }

  private resolveMember(
    graph: RuntimeSquadGraph,
    memberName: string,
    enteredSquad: boolean,
  ): ResolvedHandoffTarget | null {
    const member = graph.members.find((candidate) => candidate.memberName === memberName);
    if (!member) return null;
    this.current = graph;
    // Counted only on a successful entry, so a refused or unresolvable Squad does not consume
    // depth the caller never actually descended.
    if (enteredSquad) this.depth += 1;
    return {
      memberName: member.memberName,
      snapshot: member.snapshot,
      assistantVersionId: member.assistantVersionId,
      // The node this member belongs to. A name alone cannot identify a member across nodes.
      squadNodeKey: graph.squadId,
      enteredSquad,
      variableOverrides: this.variableOverridesFor(memberName),
    };
  }

  private withDestinationOverrides(
    resolved: ResolvedHandoffTarget,
    assistantOverrides: Record<string, unknown>,
    squadOverrides?: Record<string, unknown>,
  ): ResolvedHandoffTarget {
    return {
      ...resolved,
      variableOverrides: [
        ...(resolved.variableOverrides ?? []),
        ...(squadOverrides ? [{ source: "SQUAD_OVERRIDE" as const, values: readVariableValues(squadOverrides) }] : []),
        { source: "MEMBER_OVERRIDE" as const, values: readVariableValues(assistantOverrides) },
      ],
    };
  }

  private async resolveSquad(squadId: string, entryMemberName: string | null): Promise<ResolvedHandoffTarget | null> {
    if (!this.resolution || !this.orgId) return null;
    if (this.wouldExceedNesting()) return null;
    /**
     * The FROZEN universe, and nothing else.
     *
     * Deliberately not `frozen ?? resolveSavedSquad(...)`, and deliberately not wrapped in the
     * catch-to-null `load()` helper the transient path uses. A missing frozen node is a degraded
     * Call resolution, not an ordinary failed handoff: falling back to live storage would hand
     * the caller whatever the Squad looks like NOW, which is precisely the mid-call mutability
     * Round C.4 removed. It propagates.
     */
    /**
     * A directory that can be asked to enter a Squad must be able to name its Call.
     *
     * Thrown, never returned as `null`. A silent null here is indistinguishable from "the
     * destination legitimately did not resolve", so a misconfigured directory would look exactly
     * like an ordinary failed handoff and the Call would carry on against the wrong graph.
     *
     * Construction-time enforcement would be better still -- the Call identity currently rides
     * in the optional `context` parameter, which exists for dynamic routing -- and that
     * constructor refactor is recorded as follow-up rather than done at the end of this slice.
     */
    if (!this.context) {
      throw new ApiError(
        409,
        "RUNTIME_DIRECTORY_CALL_IDENTITY_MISSING",
        "This runtime directory cannot enter another Squad because it was built without a Call identity.",
        { squadId },
      );
    }
    const graph = this.entered.get(squadId)
      ?? await this.resolution.resolveFrozenSquad(this.orgId, this.context.callId, squadId);
    if (!graph) return null;
    this.entered.set(squadId, graph);
    // Omitted entry means the target Squad's own entry member -- what its author already chose.
    return this.resolveMember(graph, entryMemberName ?? graph.entryMemberName, true);
  }

  private async resolveTransient(
    squad: Record<string, unknown>,
    entryMemberName: string | null,
  ): Promise<ResolvedHandoffTarget | null> {
    if (!this.resolution || !this.orgId || !this.context) return null;
    if (this.wouldExceedNesting()) return null;
    /**
     * An inline Squad is an ordinary frozen universe node, looked up by the digest of the
     * definition admission froze on this destination.
     *
     * It is deliberately NOT parsed or resolved here. Everything an inline definition needs --
     * including any saved Assistant it references -- was knowable at admission and was resolved
     * there, so the runtime performs no control-plane read and a republish afterwards cannot
     * reach a Call already in flight.
     */
    const graph = await this.load(() => this.resolution!.resolveFrozenSquad(
      this.orgId!, this.context!.callId, deriveTransientSquadId(squad),
    ));
    if (!graph) return null;
    return this.resolveMember(graph, entryMemberName ?? graph.entryMemberName, true);
  }

  /**
   * The admitted Squad's limit governs, whatever route reached here.
   *
   * Read from the admitted policy rather than the entered Squad's, so descending cannot raise
   * the ceiling the operator set on the call that started.
   */
  private wouldExceedNesting(): boolean {
    const configured = this.admitted.policy.maxSquadNestingDepth;
    // An unset or unusable limit falls back to the shipped default rather than to no limit:
    // "no ceiling" is the one reading that must never win.
    const limit = typeof configured === "number" && Number.isInteger(configured) && configured >= 1
      ? configured
      : DEFAULT_MAX_SQUAD_NESTING;
    return this.depth >= limit;
  }

  /**
   * A Squad that will not resolve is a failed handoff, never a dropped call.
   *
   * Reaching outside the admitted graph means reaching something nobody validated at
   * admission -- a Squad since deleted, an inline definition that does not parse. The
   * assistant should be able to say so and carry on.
   */
  private async load(resolve: () => Promise<RuntimeSquadGraph>): Promise<RuntimeSquadGraph | null> {
    try {
      return await resolve();
    } catch {
      return null;
    }
  }
}

const AppendedToolSchema = ToolConfigSchema.omit({ id: true });

/** Overrides remain schemaless at rest; execution admits only complete Assistant tool configs. */
function readToolAppend(overrides: Record<string, unknown> | undefined): AssistantVersionSnapshot["tools"] {
  const value = overrides?.["tools:append"];
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const parsed = AppendedToolSchema.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });
}
