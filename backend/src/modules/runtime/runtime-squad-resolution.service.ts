import { Injectable } from "@nestjs/common";
import { ApiError } from "../../common/errors/api-error.js";
import { AssistantVersionSnapshotSchema, type AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { SquadService } from "../squads/squad.service.js";
import type { SquadHandoffToolEntity, SquadMemberEntity } from "../squads/squad.types.js";

/**
 * Turning a stored Squad into something a call can actually execute.
 *
 * The control plane owns a Squad that people edit. This produces the frozen graph one Call
 * runs against: every member resolved to a published version, every handoff target known to
 * exist, decided once at admission and never re-read mid-conversation.
 */

export type RuntimeSquadMember = {
  memberName: string;
  /** Null for a transient member, which has no saved Assistant behind it. */
  assistantId: string | null;
  /** Null for a transient member, whose configuration is not a published version. */
  assistantVersionId: string | null;
  snapshot: AssistantVersionSnapshot;
  handoffTools: readonly SquadHandoffToolEntity[];
  /** Member-level overrides, layered under a destination's own. */
  assistantOverrides: Record<string, unknown>;
};

export type RuntimeSquadGraph = {
  squadId: string;
  entryMemberName: string;
  members: readonly RuntimeSquadMember[];
  /** Squad-wide overrides, the outermost layer. */
  overrides: Record<string, unknown>;
  policy: Record<string, unknown>;
};

@Injectable()
export class RuntimeSquadResolutionService {
  constructor(
    private readonly squads: SquadService,
    private readonly assistants: AssistantRuntimeResolver,
  ) {}

  /**
   * Resolves a saved Squad, or fails.
   *
   * Deliberately ALL-OR-NOTHING. A Squad of five members where four resolve is a different
   * multi-agent system than the one that was configured, and running it would mean a caller
   * silently never reaching the specialist who was removed. Admission is the place to find
   * that out -- the alternative is discovering it mid-conversation, on a live call.
   */
  async resolveSavedSquad(
    orgId: string,
    squadId: string,
    source: "inbound" | "outbound" | "web",
  ): Promise<RuntimeSquadGraph> {
    const { entity } = await this.squads.get(orgId, squadId);

    const members: RuntimeSquadMember[] = [];
    for (const member of entity.members) {
      members.push(await this.resolveMember(orgId, squadId, member, source));
    }

    // Entry is validated here rather than trusted from storage: a Squad whose entry member was
    // renamed would otherwise admit and then have nowhere to start.
    if (!members.some((member) => member.memberName === entity.entryMemberName)) {
      throw new ApiError(409, "SQUAD_ENTRY_MEMBER_MISSING", "The Squad's entry member is not one of its members.", {
        squadId,
      });
    }

    this.assertHandoffTargetsExist(squadId, members);

    return {
      squadId,
      entryMemberName: entity.entryMemberName,
      members,
      overrides: entity.overrides,
      policy: entity.handoffPolicy,
    };
  }

  private async resolveMember(
    orgId: string,
    squadId: string,
    member: SquadMemberEntity,
    source: "inbound" | "outbound" | "web",
  ): Promise<RuntimeSquadMember> {
    if (member.assistantId) {
      // Published versions only. The resolver never reads drafts, which is what keeps a call
      // from executing something an author was still editing.
      const resolved = await this.assistants.resolve(orgId, member.assistantId, { source });
      return {
        memberName: member.memberName,
        assistantId: member.assistantId,
        assistantVersionId: resolved.assistantVersionId,
        snapshot: resolved.snapshot,
        handoffTools: member.handoffTools,
        assistantOverrides: member.assistantOverrides,
      };
    }

    // A transient member has no published version to freeze, so its configuration IS the
    // frozen thing -- and it has to survive the same validation a published one did, or an
    // inline definition would be a way to run configuration nothing ever checked.
    const parsed = AssistantVersionSnapshotSchema.safeParse(member.transientAssistant);
    if (!parsed.success) {
      throw new ApiError(409, "SQUAD_MEMBER_UNRESOLVABLE", "A transient Squad member is not a valid Assistant configuration.", {
        squadId,
        memberName: member.memberName,
      });
    }
    return {
      memberName: member.memberName,
      assistantId: null,
      assistantVersionId: null,
      snapshot: parsed.data,
      handoffTools: member.handoffTools,
      assistantOverrides: member.assistantOverrides,
    };
  }

  /**
   * Every member-kind handoff must name a member that exists.
   *
   * The database already enforces this at write time. Checking again here catches the case it
   * cannot: a member renamed or removed by a later edit, leaving a destination pointing at
   * nobody. Finding that at admission costs a Call that never starts; finding it at runtime
   * costs a caller who asked for billing and was told nothing.
   */
  private assertHandoffTargetsExist(squadId: string, members: readonly RuntimeSquadMember[]): void {
    const names = new Set(members.map((member) => member.memberName));
    for (const member of members) {
      for (const tool of member.handoffTools) {
        for (const destination of tool.destinations) {
          if (destination.kind !== "member") continue;
          if (destination.toMemberName && names.has(destination.toMemberName)) continue;
          throw new ApiError(409, "SQUAD_HANDOFF_TARGET_MISSING", "A handoff names a member this Squad does not have.", {
            squadId,
            memberName: member.memberName,
            toolName: tool.name,
          });
        }
      }
    }
  }
}
