import { z } from "zod";

/**
 * The canonical runtime condition, and the rejection plan built from it (owner decision, 15 September
 * 2026): one condition vocabulary for handoff rejection, Tool rejection and conditional lifecycle
 * messages, rather than one per feature.
 *
 * Deliberately NOT a free-text instruction for the model to interpret. Whether an action was refused,
 * or a particular line was spoken, has to be answerable after the fact from the configuration and the
 * transcript alone -- a prompt that a model reads differently on different days is not something a
 * customer can test, and not something support can explain.
 *
 * `regex` matches message text; `template` evaluates a Liquid expression against the call's variables,
 * `messages` and `now`, and must produce exactly "true"; `group` combines the others.
 */

/** Bounded so a condition tree cannot be nested deeply enough to be expensive to evaluate. */
export const MAX_CONDITION_DEPTH = 4;
export const MAX_CONDITIONS_PER_GROUP = 20;
/**
 * The furthest a regex may reach into the transcript by index, in either direction. The evaluator tests
 * at most this many messages, so a position beyond it could never match anything.
 */
export const MAX_CONDITION_MESSAGE_POSITION = 200;

/**
 * Which message a regex tests: any of them, the first or the most recent, or one by index -- 0 is the
 * first message, -1 the most recent, -2 the one before it. Stored handoff plans hold only the named
 * forms, and they keep their meaning.
 */
export type ConditionPosition = "any" | "first" | "last" | number;

export type RuntimeCondition =
  | { kind: "regex"; pattern: string; role: "any" | "user" | "assistant" | "system"; position: ConditionPosition; negate: boolean }
  | { kind: "template"; expression: string; negate: boolean }
  | { kind: "group"; operator: "and" | "or"; conditions: RuntimeCondition[]; negate: boolean };

const RegexConditionSchema = z
  .object({
    kind: z.literal("regex"),
    /**
     * Bounded in length, and compiled once at admission rather than per turn. A pattern that
     * backtracks catastrophically would otherwise stall a live call.
     */
    pattern: z.string().min(1).max(1000),
    role: z.enum(["any", "user", "assistant", "system"]).default("any"),
    position: z
      .union([
        z.enum(["any", "first", "last"]),
        z.number().int().min(-MAX_CONDITION_MESSAGE_POSITION).max(MAX_CONDITION_MESSAGE_POSITION - 1),
      ])
      .default("any"),
    negate: z.boolean().default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      new RegExp(value.pattern, "u");
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "pattern is not a valid regular expression.",
        path: ["pattern"],
      });
    }
  });

const TemplateConditionSchema = z
  .object({
    kind: z.literal("template"),
    /** Must evaluate to exactly "true" or "false". Anything else is treated as false. */
    expression: z.string().min(1).max(4000),
    negate: z.boolean().default(false),
  })
  .strict();

export const RuntimeConditionSchema: z.ZodType<RuntimeCondition> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    RegexConditionSchema,
    TemplateConditionSchema,
    z
      .object({
        kind: z.literal("group"),
        operator: z.enum(["and", "or"]).default("and"),
        conditions: z.array(RuntimeConditionSchema).min(1).max(MAX_CONDITIONS_PER_GROUP),
        negate: z.boolean().default(false),
      })
      .strict(),
  ]),
);

/** Rejects a tree deeper than the runtime is willing to evaluate on a live turn. */
export function conditionDepth(condition: RuntimeCondition): number {
  if (condition.kind !== "group") return 1;
  return 1 + Math.max(...condition.conditions.map(conditionDepth));
}

export function assertConditionDepth(
  conditions: readonly RuntimeCondition[],
  ctx: z.RefinementCtx,
  path: (string | number)[],
): void {
  conditions.forEach((condition, index) => {
    if (conditionDepth(condition) > MAX_CONDITION_DEPTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Condition nesting exceeds the maximum depth of ${MAX_CONDITION_DEPTH}.`,
        path: [...path, index],
      });
    }
  });
}

/** Every leaf condition of a tree, in order, with its path -- what publish checks one by one. */
export function* conditionLeaves(
  conditions: readonly RuntimeCondition[],
  path: (string | number)[] = [],
): Generator<{ condition: Exclude<RuntimeCondition, { kind: "group" }>; path: (string | number)[] }> {
  for (const [index, condition] of conditions.entries()) {
    if (condition.kind === "group") yield* conditionLeaves(condition.conditions, [...path, index, "conditions"]);
    else yield { condition, path: [...path, index] };
  }
}

/**
 * When an action is refused rather than performed -- a handoff, or a reusable Tool call.
 *
 * A refusal has to fail as a decision, with something to say to the caller -- otherwise it is
 * indistinguishable from a broken transfer or a Tool that failed.
 */
export const RejectionPlanSchema = z
  .object({
    mode: z.enum(["never", "on-condition"]).default("never"),
    /**
     * Required by `on-condition`. Structured rather than a sentence for the model to weigh: "why was
     * this refused" has to be answerable from the configuration and the transcript, months later,
     * without rerunning a model.
     */
    conditions: z.array(RuntimeConditionSchema).max(MAX_CONDITIONS_PER_GROUP).default([]),
    /** How the conditions combine. */
    operator: z.enum(["and", "or"]).default("and"),
    /** Spoken when the action is refused, and recorded in the transcript. */
    message: z.string().max(4000).default(""),
  })
  .strict()
  .superRefine((value, ctx) => {
    assertConditionDepth(value.conditions, ctx, ["conditions"]);
    if (value.mode === "on-condition" && value.conditions.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "mode \"on-condition\" requires at least one condition.",
        path: ["conditions"],
      });
    }
    if (value.mode === "never" && value.conditions.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "conditions apply only to mode \"on-condition\".",
        path: ["conditions"],
      });
    }
  });

export type RejectionPlan = z.infer<typeof RejectionPlanSchema>;
