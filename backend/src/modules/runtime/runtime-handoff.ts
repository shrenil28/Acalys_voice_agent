import {
  ContextEngineeringPlanSchema,
  HANDOFF_MESSAGE_TYPES,
  HandoffMessageSchema,
  HandoffPolicySchema,
  RejectionPlanSchema,
  VariableAliasSchema,
  type HandoffCondition,
} from "../squads/squad.schemas.js";
import type {
  SquadHandoffDestinationEntity,
  SquadHandoffToolEntity,
} from "../squads/squad.types.js";
import type { RuntimeContextMessage } from "./runtime-adapters.js";
import { evaluateConditions, type ConditionContext } from "./runtime-conditions.js";
import {
  projectContext, type ContextPlan, type ContextProjection, type HistoryMode,
} from "./runtime-context-plan.js";
import { renderTemplate } from "./runtime-template.js";

/**
 * Deciding what a handoff should DO, without doing any of it.
 *
 * Everything here is a pure function of the stored configuration and the state of the call.
 * The session applies the result -- swapping snapshots, reopening adapters, speaking lines --
 * but none of those are decisions, and keeping the decisions separate is what makes "why did
 * this caller end up here" answerable from a transcript and a plan rather than from a trace.
 */

export type HandoffState = {
  /** How many handoffs this call has already made. */
  handoffsSoFar: number;
  /** How deep into Squad-to-Squad nesting the call currently is. */
  squadDepth: number;
  /** Where the current member's turn began, for `previous-assistant` context. */
  handoverIndex: number;
};

export type HandoffTarget =
  | { kind: "member"; memberName: string; assistantOverrides: Record<string, unknown> }
  | { kind: "squad"; squadId: string; entryMemberName: string | null; squadOverrides: Record<string, unknown>; assistantOverrides: Record<string, unknown> }
  | { kind: "transient-squad"; squad: Record<string, unknown>; entryMemberName: string | null; squadOverrides: Record<string, unknown>; assistantOverrides: Record<string, unknown> }
  | { kind: "dynamic"; server: Record<string, unknown>; parameters: Record<string, unknown>; assistantOverrides: Record<string, unknown> };

export type HandoffOutcome =
  /** The plan says this handoff should not happen right now. The caller stays put. */
  | { decision: "rejected"; spoken: string }
  /** The call has been passed around as far as the operator allows. */
  | { decision: "limit-reached"; action: "refuse" | "end-call"; spoken: string }
  /** Configured, but this deployment will not run it. */
  | { decision: "unsupported"; reason: string; spoken: string; failedMessage: { text: string } | null }
  /** Go ahead, and here is exactly what to carry. */
  | {
      decision: "transfer";
      target: HandoffTarget;
      context: ContextProjection;
      /**
       * The resolved plan, as durable structural truth rather than as a projection.
       *
       * Surfaced here because `performHandoff` records WHY the arriving member saw what it saw,
       * and reading the raw stored plan again there would let a Squad edited mid-call describe
       * a transfer that ran under the frozen one.
       */
      contextPlanType: HistoryMode;
      /** The allowlisted plan parameters only. Never `selectedVariables`, never content. */
      contextPlanSafeParameters: Record<string, unknown>;
      /** Spoken before control moves; `blocking` means finish speaking first. */
      startMessage: { text: string; blocking: boolean } | null;
      /** Spoken once control has moved. */
      completeMessage: { text: string; asSystemHint: boolean; endCallAfterSpoken: boolean } | null;
      /** Spoken by the member still holding the call when the transfer fails after planning. */
      failedMessage: { text: string } | null;
      /** Spoken by the member still holding the call if the transfer has not committed in time. */
      delayedMessage: { text: string; afterMilliseconds: number } | null;
    };

/**
 * When a `request-response-delayed` message states no `timingMilliseconds`.
 *
 * The schema leaves the timing optional and the dashboard sets none, so a configured delayed line
 * needs some wait rather than silently never playing. Three seconds (owner decision, 14 September
 * 2026): an ordinary transfer commits first, and a genuinely slow one does not leave dead air.
 */
export const DEFAULT_HANDOFF_DELAYED_MESSAGE_MS = 3_000;

export type PlanHandoffInput = {
  tool: SquadHandoffToolEntity;
  destination: SquadHandoffDestinationEntity;
  policy: Record<string, unknown>;
  state: HandoffState;
  messages: readonly RuntimeContextMessage[];
  variables: Record<string, unknown>;
  /** The current member's system prompt, for plans that carry it forward. */
  systemPrompt?: string;
  /** The caller's detected language, for choosing a message variant. */
  language?: string;
};

/** Parsed once per handoff. Stored plans are loose JSON; everything below needs them typed. */
function parsePolicy(policy: Record<string, unknown>) {
  const parsed = HandoffPolicySchema.safeParse(policy);
  // An unparseable stored policy must not mean "no limits". Falling back to the defaults keeps
  // the bound in place, which is the whole reason the policy exists.
  return parsed.success ? parsed.data : HandoffPolicySchema.parse({});
}

function parseContextPlan(plan: Record<string, unknown>): ContextPlan {
  const parsed = ContextEngineeringPlanSchema.safeParse(plan);
  return parsed.success
    ? (parsed.data as ContextPlan)
    : { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" };
}

/**
 * Which context plan a transfer runs under: the destination's if it stated one, else the tool's.
 *
 * Most-specific-wins, the same rule the overrides follow, and for the same reason -- the
 * destination is the only layer that knows why THIS handoff is happening. A member reached from
 * "billing escalation" may need the whole conversation where the same member reached from
 * "general enquiry" needs only the last few turns.
 *
 * `null` inherits; an empty object does NOT. A destination that stated `{}` decided to carry
 * the defaults explicitly, and treating that as "unset" would ignore a decision the author made.
 */
export function resolveContextPlan(input: {
  tool: Pick<SquadHandoffToolEntity, "contextEngineeringPlan">;
  destination: Pick<SquadHandoffDestinationEntity, "contextEngineeringPlan">;
}): ContextPlan {
  return parseContextPlan(input.destination.contextEngineeringPlan ?? input.tool.contextEngineeringPlan);
}

/**
 * The subset of a resolved `ContextPlan` that may reach a durable column.
 *
 * An allowlist built by NAMING the three safe fields, not by removing the unsafe one:
 * `selectedVariables` carries variable names, and a field added to `ContextPlan` later would
 * otherwise start travelling into the artifact the day it was introduced. `ContextSnapshotService`
 * applies the identical allowlist again on the write side, because a structural record must not
 * depend on every future caller having remembered to filter first.
 */
function safeContextPlanParameters(plan: ContextPlan): Record<string, unknown> {
  return {
    includePreviousSystemPrompt: plan.includePreviousSystemPrompt,
    variableMode: plan.variableMode,
    ...(plan.lastMessageCount === undefined ? {} : { lastMessageCount: plan.lastMessageCount }),
  };
}

/**
 * Picks the phrasing to speak for one phase.
 *
 * Language first, then the untagged fallback; among equals, one at random so a caller
 * transferred twice does not hear the same sentence verbatim.
 */
function selectVariant(
  message: { variants: Array<{ contentMode: string; content: string; blocking: boolean; language: string }> },
  language: string,
  variables: Record<string, unknown>,
): { text: string; blocking: boolean } | null {
  const matching = message.variants.filter((variant) => variant.language === language);
  const pool = matching.length > 0 ? matching : message.variants.filter((variant) => !variant.language);
  const usable = pool.length > 0 ? pool : message.variants;
  if (usable.length === 0) return null;

  const chosen = usable[Math.floor(Math.random() * usable.length)]!;
  // `none` is a decision that nothing is spoken; `default` leaves it to the caller to supply
  // a house phrase. Neither is an unfinished custom message, which is why these are distinct.
  if (chosen.contentMode === "none") return null;
  if (chosen.contentMode === "default") return null;
  return { text: renderTemplate(chosen.content, variables), blocking: chosen.blocking };
}

function messageFor(
  tool: SquadHandoffToolEntity,
  type: string,
  conditionContext: ConditionContext,
  language: string,
) {
  for (const raw of tool.messages) {
    const parsed = HandoffMessageSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type !== type) continue;
    // A phase with conditions is spoken only when they hold. An empty list means unconditional
    // here -- unlike a rejection plan, where an empty list gates an ACTION and must be false.
    if (
      parsed.data.conditions.length > 0
      && !evaluateConditions(parsed.data.conditions as HandoffCondition[], "and", conditionContext)
    ) {
      continue;
    }
    return parsed.data;
  }
  return null;
}

/** Derived variables, applied after extraction so they can build on what it produced. */
export function applyVariableAliases(
  aliases: readonly unknown[],
  variables: Record<string, unknown>,
): Record<string, unknown> {
  const output = { ...variables };
  for (const raw of aliases) {
    const parsed = VariableAliasSchema.safeParse(raw);
    if (!parsed.success) continue;
    // Aliases are applied in order and can read earlier ones, so a later alias composing an
    // earlier one is expressible rather than order-dependent by accident.
    output[parsed.data.name] = renderTemplate(parsed.data.expression, output);
  }
  return output;
}

export function planHandoff(input: PlanHandoffInput): HandoffOutcome {
  const policy = parsePolicy(input.policy);
  const language = input.language ?? "";
  // Aliases are a write stage, not a planning stage. The session applies them after dedicated
  // extraction, so an alias can depend on an extracted value and every later member sees it.
  const variables = input.variables;
  const conditionContext: ConditionContext = {
    // Conditions read what was said, not which row said it: the envelope's identity is a
    // persistence concern and has no business shaping a handoff decision.
    messages: input.messages.map((entry) => ({ role: entry.message.role, content: entry.message.content })),
    variables,
  };

  // Rejection is checked BEFORE the limit: a handoff the author said should not happen is not
  // "one the caller ran out of", and the two produce different things to say.
  const rejection = RejectionPlanSchema.safeParse(input.tool.rejectionPlan);
  if (
    rejection.success
    && rejection.data.mode === "on-condition"
    && evaluateConditions(rejection.data.conditions as HandoffCondition[], rejection.data.operator, conditionContext)
  ) {
    return { decision: "rejected", spoken: renderTemplate(rejection.data.message, variables) };
  }

  if (input.state.handoffsSoFar >= policy.maxHandoffsPerCall) {
    return {
      decision: "limit-reached",
      action: policy.onLimitReached,
      spoken: renderTemplate(input.destination.message, variables),
    };
  }

  /** One lifecycle phase's line: the message whose conditions hold, then one of its phrasings. */
  const phaseLine = (type: (typeof HANDOFF_MESSAGE_TYPES)[number]) => {
    const message = messageFor(input.tool, type, conditionContext, language);
    const variant = message ? selectVariant(message, language, variables) : null;
    return message && variant ? { message, text: variant.text, blocking: variant.blocking } : null;
  };

  const target = resolveTarget(input.destination, policy);
  if ("reason" in target) {
    const failed = phaseLine("request-failed");
    return { decision: "unsupported", reason: target.reason, spoken: "", failedMessage: failed ? { text: failed.text } : null };
  }

  if (
    (target.kind === "squad" || target.kind === "transient-squad")
    && input.state.squadDepth >= policy.maxSquadNestingDepth
  ) {
    return {
      decision: "limit-reached",
      action: policy.onLimitReached,
      spoken: renderTemplate(input.destination.message, variables),
    };
  }

  const contextPlan = resolveContextPlan(input);
  const start = phaseLine("request-start");
  const complete = phaseLine("request-complete");
  const failed = phaseLine("request-failed");
  const delayed = phaseLine("request-response-delayed");

  return {
    decision: "transfer",
    target,
    contextPlanType: contextPlan.historyMode,
    contextPlanSafeParameters: safeContextPlanParameters(contextPlan),
    context: projectContext(
      contextPlan,
      input.messages,
      variables,
      input.state.handoverIndex,
      input.systemPrompt ?? "",
    ),
    startMessage: start ? { text: start.text, blocking: start.blocking } : null,
    completeMessage: complete
      ? {
          text: complete.text,
          asSystemHint: complete.message.role === "system",
          endCallAfterSpoken: complete.message.endCallAfterSpoken,
        }
      : null,
    failedMessage: failed ? { text: failed.text } : null,
    delayedMessage: delayed
      ? { text: delayed.text, afterMilliseconds: delayed.message.timingMilliseconds ?? DEFAULT_HANDOFF_DELAYED_MESSAGE_MS }
      : null,
  };
}

function resolveTarget(
  destination: SquadHandoffDestinationEntity,
  policy: ReturnType<typeof parsePolicy>,
): HandoffTarget | { reason: string } {
  switch (destination.kind) {
    case "member":
      if (!destination.toMemberName) return { reason: "member_destination_missing_name" };
      return {
        kind: "member",
        memberName: destination.toMemberName,
        assistantOverrides: destination.assistantOverrides,
      };
    case "squad":
      if (!destination.toSquadId) return { reason: "squad_destination_missing_id" };
      return {
        kind: "squad",
        squadId: destination.toSquadId,
        entryMemberName: destination.entryMemberName,
        squadOverrides: destination.squadOverrides,
        assistantOverrides: destination.assistantOverrides,
      };
    case "transient-squad":
      // An inline Squad has no saved identity and no published version. Whether that is
      // acceptable is the operator's call, not this function's.
      if (!policy.allowTransientSquads) return { reason: "transient_squads_disabled" };
      if (!destination.transientSquad) return { reason: "transient_squad_missing_definition" };
      return {
        kind: "transient-squad",
        squad: destination.transientSquad,
        entryMemberName: destination.entryMemberName,
        squadOverrides: destination.squadOverrides,
        assistantOverrides: destination.assistantOverrides,
      };
    case "dynamic":
      if (!destination.server) return { reason: "dynamic_destination_missing_server" };
      return {
        kind: "dynamic",
        server: destination.server,
        parameters: destination.parameters,
        assistantOverrides: destination.assistantOverrides,
      };
    default:
      return { reason: `unsupported_destination_kind:${String(destination.kind)}` };
  }
}
