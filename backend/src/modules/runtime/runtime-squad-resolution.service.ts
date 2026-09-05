import { Injectable } from "@nestjs/common";
import { ApiError } from "../../common/errors/api-error.js";
import { z } from "zod";
import { AssistantVersionSnapshotSchema, type AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { SquadService } from "../squads/squad.service.js";
import { Database } from "../../common/db/database.js";
import { assistantVersions, callRuntimeSquadGraphs } from "../../common/db/schema.js";
import { and, eq, inArray, or } from "drizzle-orm";
import { verifyAssistantVersionSnapshot } from "../assistants/assistant-version-integrity.js";
import { HandoffToolSchema, MAX_HANDOFF_TOOLS_PER_MEMBER } from "../squads/squad.schemas.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { deriveArtifactId } from "./artifacts/derived-identity.js";
import type { SquadHandoffToolEntity, SquadMemberEntity } from "../squads/squad.types.js";

/**
 * Turning a stored Squad into something a call can actually execute.
 *
 * The control plane owns a Squad that people edit. This produces the frozen graph one Call
 * runs against: every member resolved to a published version, every handoff target known to
 * exist, decided once at admission and never re-read mid-conversation.
 */

/**
 * A Squad written inline on a destination.
 *
 * Bounded on purpose: an inline definition arrives as untyped JSON from stored configuration,
 * and an unbounded one would let a single destination describe an arbitrarily large graph that
 * only reveals its size when a live call walks into it.
 */
const TransientSquadSchema = z
  .object({
    entryMemberName: z.string().trim().min(1).max(120).optional(),
    members: z
      .array(
        z.object({
          memberName: z.string().trim().min(1).max(120),
          /**
           * EITHER a saved Assistant referenced by id or one defined inline -- the same
           * either/or a saved Squad member has always had.
           *
           * Refusing `assistantId` was safer than an unscoped lookup but still an externally
           * visible divergence from Vapi's `SquadMemberDTO`. Tenancy is answered by scoping the
           * lookup to the Call's organization, not by refusing the feature.
           */
          assistantId: z.string().trim().min(1).max(100).optional(),
          assistant: AssistantVersionSnapshotSchema.optional(),
          assistantOverrides: z.record(z.string(), z.unknown()).optional(),
          /**
           * A transient member's own onward handoffs.
           *
           * Vapi's `SquadMemberDTO` carries `assistantDestinations`, so a member defined inline
           * can hand off like any other. Without this an inline member was a dead end: it could
           * be arrived at and never left.
           */
          handoffTools: z.array(HandoffToolSchema).max(MAX_HANDOFF_TOOLS_PER_MEMBER).default([]),
        }).strict(),
      )
      .min(1)
      .max(25),
    /**
     * The Squad-global override tier, applied LAST by the canonical resolver.
     *
     * A saved Squad has always been able to express this; an inline one could not, so a
     * definition Vapi accepts was rejected here outright. Since an arrival freezes resolution
     * inputs, a language we refuse to parse is also one we cannot freeze truthfully.
     */
    membersOverrides: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const names = new Set<string>();
    value.members.forEach((member, index) => {
      if ((member.assistantId !== undefined) === (member.assistant !== undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A transient Squad member must have exactly one of assistantId or assistant.",
          path: ["members", index],
        });
      }
      if (names.has(member.memberName)) {
        // Two members under one name make the entry selector ambiguous, and silently picking
        // one is how a caller lands somewhere nobody chose.
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate member name "${member.memberName}".`, path: ["members", index, "memberName"] });
      }
      names.add(member.memberName);
    });
  });

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function containsPrototypeKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPrototypeKey);
  if (value === null || typeof value !== "object") return false;
  return Object.keys(value).some((key) =>
    PROTOTYPE_KEYS.has(key) || containsPrototypeKey((value as Record<string, unknown>)[key]));
}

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
  variables?: ReadonlyArray<{ name: string; value: string }>;
  policy: Record<string, unknown>;
};

/**
 * The identity of one inline Squad definition, derived from what it IS.
 *
 * Content-derived rather than minted, so the same definition resolves to the same graph id on a
 * replay while two different definitions can never collide -- including the case that motivated
 * C.4D, where both name their entry member `specialist`.
 *
 * Canonical JSON, so key order in the caller's payload cannot change the identity of an
 * otherwise identical Squad.
 */
export function deriveTransientSquadId(definition: unknown): string {
  // Digested first: an identity component may not contain spaces or exceed 256 characters, and
  // a serialized Squad is comfortably both.
  const digest = createHash("sha256").update(canonicalJson(definition), "utf8").digest("hex");
  return deriveArtifactId("tsq", "acalys.squad.transient.v1", [digest]);
}

@Injectable()
export class RuntimeSquadResolutionService {
  constructor(
    private readonly squads: SquadService,
    private readonly assistants: AssistantRuntimeResolver,
    private readonly database: Database,
  ) {}

  /**
   * Rebuilds the graph a Call was ADMITTED with, from the identities frozen on its resolution.
   *
   * Deliberately not `resolveSavedSquad`: that reads what the Squad is now. This reads what the
   * Call agreed to run. An Assistant republished mid-call, or a member's version moved on, must
   * not change what the caller is already talking to.
   *
   * The handoff TOPOLOGY is frozen too, and read from the admitted record rather than from the
   * Squad. Routing is part of what a Call agreed to: a member's reachable destinations changing
   * mid-conversation would send a caller somewhere this Call never consented to. Overrides,
   * transient definitions and policy are frozen as well. Re-reading any part of the
   * mutable Squad would let an update or delete change an already admitted Call.
   */
  async resolveAdmittedSquad(
    orgId: string,
    admitted: {
      squadId: string;
      entryMemberName: string;
      overrides?: Record<string, unknown>;
      variables?: ReadonlyArray<{ name: string; value: string }>;
      policy?: Record<string, unknown>;
      members: ReadonlyArray<{
        memberName: string;
        assistantId: string | null;
        assistantVersionId: string | null;
        handoffTools?: unknown[];
        assistantOverrides?: Record<string, unknown>;
        transientAssistant?: Record<string, unknown> | null;
      }>;
    },
  ): Promise<RuntimeSquadGraph> {
    const versionIds = admitted.members
      .map((member) => member.assistantVersionId)
      .filter((id): id is string => Boolean(id));
    const rows = versionIds.length
      ? await this.database.db.select().from(assistantVersions).where(and(
          eq(assistantVersions.orgId, orgId),
          inArray(assistantVersions.id, versionIds),
        ))
      : [];
    const versionsById = new Map(rows.map((row) => [row.id, row]));

    const members: RuntimeSquadMember[] = [];
    for (const member of admitted.members) {
      const handoffTools = (member.handoffTools ?? []) as RuntimeSquadMember["handoffTools"];
      if (member.assistantVersionId) {
        const row = versionsById.get(member.assistantVersionId);
        // The admitted version is gone. Substituting the current one would run something this
        // Call never agreed to, so this fails rather than quietly upgrading.
        if (!row) {
          throw new ApiError(409, "SQUAD_ADMITTED_VERSION_MISSING", "An admitted Squad member version is no longer available.", {
            squadId: admitted.squadId,
            memberName: member.memberName,
          });
        }
        members.push({
          memberName: member.memberName,
          assistantId: member.assistantId,
          assistantVersionId: member.assistantVersionId,
          snapshot: verifyAssistantVersionSnapshot(row),
          handoffTools,
          assistantOverrides: member.assistantOverrides ?? {},
        });
        continue;
      }

      const parsed = containsPrototypeKey(member.transientAssistant)
        ? { success: false as const }
        : AssistantVersionSnapshotSchema.safeParse(member.transientAssistant);
      if (!parsed.success) {
        throw new ApiError(409, "SQUAD_MEMBER_UNRESOLVABLE", "A transient Squad member is not a valid Assistant configuration.", {
          squadId: admitted.squadId,
          memberName: member.memberName,
        });
      }
      members.push({
        memberName: member.memberName,
        assistantId: null,
        assistantVersionId: null,
        snapshot: parsed.data,
        handoffTools,
        assistantOverrides: member.assistantOverrides ?? {},
      });
    }

    this.assertHandoffTargetsExist(admitted.squadId, members);

    return {
      squadId: admitted.squadId,
      entryMemberName: admitted.entryMemberName,
      members,
      overrides: admitted.overrides ?? {},
      variables: admitted.variables ?? [],
      policy: admitted.policy ?? {},
    };
  }

  /**
   * A Squad the Call can reach has no frozen row.
   *
   * Raised instead of reading live storage. The whole value of the frozen universe is that a Call
   * runs the configuration it was admitted with, so "the frozen node is missing" must surface as
   * a degraded runtime resolution -- never as a helpful fetch of whatever the Squad looks like
   * now, which is the exact behaviour Round C.4 removed.
   */
  static readonly FROZEN_SQUAD_MISSING = "CALL_FROZEN_SQUAD_MISSING";

  /**
   * The Squad as the CALL was admitted to it, from the frozen universe alone.
   *
   * No live `squads` / `squad_members` / destination read happens here, and there is deliberately
   * no fallback: an absent row is an error, because silently resolving live configuration would
   * reintroduce exactly the mid-call mutability this round exists to remove.
   */
  async resolveFrozenSquad(orgId: string, callId: string, squadId: string): Promise<RuntimeSquadGraph> {
    const [frozen] = await this.database.db.select().from(callRuntimeSquadGraphs).where(and(
      eq(callRuntimeSquadGraphs.orgId, orgId),
      eq(callRuntimeSquadGraphs.callId, callId),
      // Either identity: a saved node is addressed by its Squad id, an inline one by the digest
      // of the definition admission froze. One lookup, so the runtime path is identical for both.
      or(
        eq(callRuntimeSquadGraphs.squadId, squadId),
        eq(callRuntimeSquadGraphs.transientDigest, squadId),
      ),
    )).limit(1);
    if (!frozen) {
      throw new ApiError(
        409,
        RuntimeSquadResolutionService.FROZEN_SQUAD_MISSING,
        "This Call has no frozen configuration for the Squad it is trying to enter.",
        { squadId },
      );
    }

    // Rebuilt through the SAME admitted path a Call's entry Squad uses, so an entered Squad and
    // the admitted one cannot drift into two different resolution behaviours.
    return this.resolveAdmittedSquad(orgId, {
      // Whichever identity this node carries. A transient node is addressed by its digest, which
      // is what the runtime asked for and what a later reader needs to find it again.
      squadId: frozen.squadId ?? frozen.transientDigest!,
      entryMemberName: frozen.entryMemberName,
      overrides: frozen.membersOverrides,
      variables: frozen.variables,
      policy: frozen.policy,
      members: frozen.members,
    });
  }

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
      variables: entity.variables as Array<{ name: string; value: string }>,
      policy: entity.handoffPolicy,
    };
  }

  /**
   * Resolves a Squad defined inline on a handoff destination.
   *
   * It has no saved identity and no published version, so its configuration IS the frozen
   * thing -- and every member has to survive the same validation a published one did. An
   * inline definition must not become a way to run configuration nothing ever checked.
   *
   * Saved Assistant references inside it are deliberately NOT supported: resolving one would
   * need an organization to scope it to, and a destination that reached into another tenant's
   * Assistants by id is exactly the hole that must not exist. Inline members only.
   */
  async resolveTransientSquad(input: {
    orgId: string;
    source: "inbound" | "outbound" | "web";
    definition: Record<string, unknown>;
  }): Promise<RuntimeSquadGraph> {
    return normalizeTransientSquadForAdmission(
      input.definition,
      (assistantId) => this.assistants.resolve(input.orgId, assistantId, { source: input.source }),
    );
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

/**
 * An inline member's tools, in the entity shape a saved member's tools already have.
 *
 * Deliberately NOT a second traversal model: once normalized, the runtime cannot tell an inline
 * member's destinations from a saved one's, which is the whole point -- there is one handoff
 * engine, not one per origin.
 *
 * Identities are derived rather than minted so a retried admission produces the identical frozen
 * node. A minted id would make two admissions of the same definition differ in a field nothing
 * semantic depends on.
 */
function normalizeTransientTools(
  squadDigest: string,
  memberName: string,
  tools: ReadonlyArray<z.infer<typeof HandoffToolSchema>>,
): SquadHandoffToolEntity[] {
  return tools.map((tool) => ({
    id: deriveArtifactId("sht", "acalys.squad.transient.tool.v1", [squadDigest, memberName, tool.name]),
    name: tool.name,
    parameters: tool.parameters,
    defaultResultMessage: tool.defaultResultMessage,
    messages: tool.messages as Record<string, unknown>[],
    rejectionPlan: tool.rejectionPlan as Record<string, unknown>,
    contextEngineeringPlan: tool.contextEngineeringPlan as Record<string, unknown>,
    variableExtractionPlan: tool.variableExtractionPlan as Record<string, unknown>,
    variableAliases: tool.variableAliases,
    destinations: tool.destinations.map((destination, index) => ({
      id: deriveArtifactId("shd", "acalys.squad.transient.destination.v1", [
        squadDigest, memberName, tool.name, String(index),
      ]),
      kind: destination.kind,
      toMemberName: destination.kind === "member" ? destination.toMemberName : null,
      // An inline member names siblings by NAME only. There is no org-scoped assistant id to
      // enforce against, because an inline Squad's members are not saved rows.
      toAssistantId: null,
      toSquadId: destination.kind === "squad" ? destination.toSquadId : null,
      entryMemberName:
        destination.kind === "squad" || destination.kind === "transient-squad"
          ? destination.entryMemberName ?? null
          : null,
      server: destination.kind === "dynamic" ? destination.server : null,
      transientSquad: destination.kind === "transient-squad" ? destination.squad : null,
      parameters: destination.kind === "dynamic" ? destination.parameters : {},
      assistantOverrides: destination.assistantOverrides,
      squadOverrides:
        destination.kind === "squad" || destination.kind === "transient-squad"
          ? destination.squadOverrides
          : {},
      contextEngineeringPlan: destination.contextEngineeringPlan ?? null,
      variableExtractionPlan: destination.variableExtractionPlan ?? null,
      condition: destination.condition,
      message: destination.message,
    })),
  }));
}

/**
 * Normalize one inline Squad definition into a frozen graph. ADMISSION ONLY.
 *
 * A free function taking a resolver callback rather than a service method, so the callers that
 * already hold an `AssistantRuntimeResolver` -- admission and dispatch -- can use it without
 * pulling the runtime module into the calls module.
 *
 * There is deliberately no runtime counterpart. Everything an inline definition needs is knowable
 * at admission, so resolving any part of it later would reintroduce the live read C.4 removed.
 */
export async function normalizeTransientSquadForAdmission(
  definition: Record<string, unknown>,
  resolveAssistant: (assistantId: string) => Promise<{ assistantVersionId: string; snapshot: AssistantVersionSnapshot }>,
): Promise<RuntimeSquadGraph> {
  {
    const squad = definition;
    const parsed = containsPrototypeKey(squad)
      ? { success: false as const, error: { issues: [{ message: "Prototype keys are not allowed." }] } }
      : TransientSquadSchema.safeParse(squad);
    if (!parsed.success) {
      throw new ApiError(409, "TRANSIENT_SQUAD_INVALID", "A transient Squad destination is not a valid Squad definition.", {
        issue: parsed.error.issues[0]?.message ?? "schema validation failed",
      });
    }

    /**
     * Digested from the definition AS DECLARED, not as parsed.
     *
     * Admission and the runtime must land on the same key, and the runtime holds only the raw
     * destination JSON that admission froze. Hashing the raw form means the runtime never has to
     * parse an inline Squad to find its frozen node -- which is what keeps schema evolution from
     * silently repointing a Call at a different node.
     */
    const squadIdentity = deriveTransientSquadId(squad);
    const members: RuntimeSquadMember[] = [];
    for (const member of parsed.data.members) {
      if (member.assistantId) {
        /**
         * Resolved HERE, at admission, and never carried forward as an id to look up later.
         *
         * The lookup is constrained by id AND org AND not-deleted, so another tenant's Assistant
         * takes the same unresolvable path an absent one does -- no observable difference
         * between a foreign id and a nonexistent one. Capturing the exact version now is also
         * what stops a republish after admission from changing a Call already in flight.
         */
        const resolved = await resolveAssistant(member.assistantId);
        members.push({
          memberName: member.memberName,
          assistantId: member.assistantId,
          assistantVersionId: resolved.assistantVersionId,
          snapshot: resolved.snapshot,
          handoffTools: normalizeTransientTools(squadIdentity, member.memberName, member.handoffTools),
          assistantOverrides: member.assistantOverrides ?? {},
        });
        continue;
      }
      members.push({
        memberName: member.memberName,
        assistantId: null,
        assistantVersionId: null,
        snapshot: member.assistant!,
        handoffTools: normalizeTransientTools(squadIdentity, member.memberName, member.handoffTools),
        assistantOverrides: member.assistantOverrides ?? {},
      });
    }

    const entryMemberName = parsed.data.entryMemberName ?? members[0]!.memberName;
    if (!members.some((member) => member.memberName === entryMemberName)) {
      throw new ApiError(409, "TRANSIENT_SQUAD_ENTRY_MISSING", "The transient Squad's entry member is not one of its members.", {});
    }

    return {
      /**
       * Derived from the definition itself, never from the entry member's NAME.
       *
       * Two transient Squads may each legitimately call their entry member `specialist` while
       * configuring it completely differently. Naming the graph after that member made them
       * indistinguishable, which is the ambiguity this round exists to remove.
       */
      squadId: squadIdentity,
      entryMemberName,
      members,
      overrides: parsed.data.membersOverrides ?? {},
      variables: [],
      // A transient Squad does not carry its own limits: the admitted Squad's policy governs
      // the whole call, so an inline definition cannot raise a ceiling the operator set.
      policy: {},
    };
  }
}
