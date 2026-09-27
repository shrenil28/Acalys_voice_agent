import type { z } from "zod";
import type { ToolMessageInputSchema } from "../tools/tool.schemas.js";
import { parseTemplatePath, readTemplatePath, renderTemplate, validateTemplate } from "./runtime-template.js";

/**
 * A Tool's lifecycle speech: the trusted lane.
 *
 * Owner decision (14 September 2026): while an `after-result` Tool could still be selected, the
 * model's own words are speculative and never reach playout. What the caller hears around the Tool
 * is deterministic, runtime- or Tool-owned speech -- the lines decided here -- and never inferred
 * from what the model said or where in its output it said it.
 *
 * Everything here is a pure function of the frozen Tool version, the call's arguments and the
 * call's variables. The session speaks the result; it decides nothing.
 */

type ToolMessageInput = z.infer<typeof ToolMessageInputSchema>;

export type ToolMessageTrigger = ToolMessageInput["trigger"];

/** One lifecycle message, frozen from the admitted Tool version with editor ids stripped. */
export type ResolvedToolMessage = {
  trigger: ToolMessageTrigger;
  option: ToolMessageInput["option"];
  variantMode: boolean;
  variants: string[];
  content: string;
  waitForSpoken: boolean;
  /** The content is a hint for the model to act on, not a line for the caller (reference `role: system`). */
  aiGenerated: boolean;
  endCallAfterSpoken: boolean;
  timingMs: number;
  conditions: Array<{ parameter: string; operator: ToolMessageInput["conditions"][number]["operator"]; value: string }>;
};

/**
 * What a `request-start` message with the `default` option says, and what a Tool with no
 * `request-start` message at all says: the reference filler set. English, so spoken only when the
 * caller's language is English or unset -- an English filler in a Spanish call is not a default,
 * it is a defect.
 */
export const DEFAULT_TOOL_START_FILLERS: readonly string[] = [
  "Hold on a sec",
  "One moment",
  "Just a sec",
  "Give me a moment",
  "This'll just take a sec",
];

export type ToolLifecyclePlan = {
  /** Spoken as the call begins; `blocking` means the Tool runs only once it has been spoken. */
  start: { text: string; blocking: boolean } | null;
  /** Spoken if the result has not arrived after each wait, in order; never once the result is in. */
  delayed: Array<{ text: string; afterMilliseconds: number }>;
  /** On success. Spoken instead of asking the model, unless it is a hint for the model. */
  complete: { text: string; asSystemHint: boolean; endCallAfterSpoken: boolean } | null;
  /** On failure. The same exclusive choice as `complete`. */
  failed: { text: string; asSystemHint: boolean; endCallAfterSpoken: boolean } | null;
};

const MAX_CONDITION_ARGUMENT_BYTES = 64 * 1024;

/**
 * Freezes a Tool version's messages for the runtime, or names why they cannot run.
 *
 * Refused at resolution rather than rendered raw on a live call: a line with broken Liquid would
 * be spoken to a caller verbatim, and a condition that can never be read would silently never hold.
 */
export function freezeToolMessages(
  messages: readonly ToolMessageInput[],
): { messages: ResolvedToolMessage[] } | { refusal: string } {
  const frozen: ResolvedToolMessage[] = [];
  for (const message of messages) {
    for (const text of [message.content, ...message.variants]) {
      if (text && !validateTemplate(text).valid) return { refusal: "tool_message_template_invalid" };
    }
    const conditions: ResolvedToolMessage["conditions"] = [];
    for (const condition of message.conditions) {
      const parameter = condition.parameter.trim();
      if (!parseTemplatePath(parameter)) return { refusal: "tool_message_condition_invalid" };
      conditions.push({ parameter, operator: condition.operator, value: condition.value });
    }
    frozen.push({
      trigger: message.trigger,
      option: message.option,
      variantMode: message.variantMode,
      variants: [...message.variants],
      content: message.content,
      waitForSpoken: message.waitForSpoken,
      aiGenerated: message.aiGenerated,
      endCallAfterSpoken: message.endCallAfterSpoken,
      timingMs: message.timingMs,
      conditions,
    });
  }
  return { messages: frozen };
}

/**
 * The lines one call of a Tool speaks.
 *
 * - `request-start`: the first message whose conditions hold. Variants pick one; `none` is silence;
 *   `custom` speaks its content; `default` speaks a filler. A Tool with no `request-start` message
 *   speaks a filler too. Never for an async Tool.
 * - `request-response-delayed`: every message whose conditions hold. Messages sharing a timing are
 *   variants of one line; different timings are staged lines.
 * - `request-complete` / `request-failed`: the first message whose conditions hold. `failed` is never
 *   for an async Tool.
 *
 * Conditions are read from the call's arguments and all must hold; a message without conditions is
 * unconditional.
 */
export function planToolLifecycle(
  messages: readonly ResolvedToolMessage[],
  input: {
    arguments: string;
    variables: Record<string, unknown>;
    language: string;
    async: boolean;
    random?: () => number;
    /**
     * Whether a Tool with no `request-start` message says a filler. Off for in-call controls:
     * "one moment" before a hang-up, a keypad press or a transfer is noise the caller did not ask
     * for. An explicitly configured `default` start line still says one.
     */
    defaultFiller?: boolean;
  },
): ToolLifecyclePlan {
  const random = input.random ?? Math.random;
  const args = parseArguments(input.arguments);
  const english = !input.language || /^en\b/i.test(input.language);
  const applicable = (trigger: ToolMessageTrigger) => messages.filter((message) =>
    message.trigger === trigger && message.conditions.every((condition) => conditionHolds(condition, args)),
  );
  const render = (text: string) => renderTemplate(text, input.variables).trim();
  const pick = (pool: readonly string[]) => {
    const usable = pool.map((text) => text.trim()).filter(Boolean);
    return usable.length ? usable[Math.min(usable.length - 1, Math.floor(random() * usable.length))]! : null;
  };
  const filler = () => (english ? pick(DEFAULT_TOOL_START_FILLERS) : null);

  let start: ToolLifecyclePlan["start"] = null;
  if (!input.async) {
    const configured = messages.some((message) => message.trigger === "request-start");
    const message = applicable("request-start")[0];
    if (!configured) {
      const text = input.defaultFiller === false ? null : filler();
      start = text ? { text, blocking: false } : null;
    } else if (message) {
      const chosen = message.variantMode
        ? pick(message.variants)
        : message.option === "custom"
          ? pick([message.content])
          : message.option === "default"
            ? filler()
            : null;
      const text = chosen && (message.option === "default" && !message.variantMode ? chosen : render(chosen));
      start = text ? { text, blocking: message.waitForSpoken } : null;
    }
  }

  const byTiming = new Map<number, string[]>();
  for (const message of applicable("request-response-delayed")) {
    if (message.option === "none") continue;
    const pool = message.variants.some((variant) => variant.trim()) ? message.variants : [message.content];
    byTiming.set(message.timingMs, [...(byTiming.get(message.timingMs) ?? []), ...pool]);
  }
  const delayed = [...byTiming.entries()]
    .sort(([left], [right]) => left - right)
    .flatMap(([afterMilliseconds, pool]) => {
      const chosen = pick(pool);
      const text = chosen ? render(chosen) : "";
      return text ? [{ text, afterMilliseconds }] : [];
    });

  const outcome = (trigger: "request-complete" | "request-failed") => {
    const message = applicable(trigger)[0];
    if (!message || message.option === "none") return null;
    const text = render(message.content);
    if (!text) return null;
    return {
      text,
      asSystemHint: message.aiGenerated,
      // A hint hands the turn back to the model, so there is nothing spoken to end the call after.
      endCallAfterSpoken: !message.aiGenerated && message.endCallAfterSpoken,
    };
  };

  return {
    start,
    delayed,
    complete: outcome("request-complete"),
    failed: input.async ? null : outcome("request-failed"),
  };
}

function parseArguments(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  if (Buffer.byteLength(raw, "utf8") > MAX_CONDITION_ARGUMENT_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * One condition against the call's arguments.
 *
 * Numbers compare as numbers when both sides are numeric; otherwise only `==` and `!=` apply, as
 * exact text. An argument the model did not send -- or one that is not a plain value -- satisfies
 * no condition, `!=` included: a line gated on something unknown is not spoken.
 */
function conditionHolds(condition: ResolvedToolMessage["conditions"][number], args: Record<string, unknown> | null): boolean {
  const actual = args ? readTemplatePath(args, condition.parameter) : undefined;
  if (typeof actual !== "string" && typeof actual !== "number" && typeof actual !== "boolean") return false;
  const left = typeof actual === "number" ? actual : typeof actual === "string" && actual.trim() ? Number(actual) : Number.NaN;
  const right = condition.value.trim() ? Number(condition.value) : Number.NaN;
  if (Number.isFinite(left) && Number.isFinite(right)) {
    switch (condition.operator) {
      case "==": return left === right;
      case "!=": return left !== right;
      case ">": return left > right;
      case ">=": return left >= right;
      case "<": return left < right;
      case "<=": return left <= right;
    }
  }
  if (condition.operator === "==") return String(actual) === condition.value;
  if (condition.operator === "!=") return String(actual) !== condition.value;
  return false;
}
