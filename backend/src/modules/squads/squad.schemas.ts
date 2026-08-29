import { z } from "zod";

/**
 * Request contracts for Squads.
 *
 * Every object is `.strict()`. An unknown key is a client sending something this
 * version does not understand, and silently dropping it is how a customer ends
 * up believing they configured a handoff that was never stored. It is also what
 * keeps `__proto__` and `constructor` from riding in through a JSON body: the
 * schema rejects the key rather than trusting a later sanitiser to catch it.
 */

const Text = (max: number) => z.string().max(max);
const NonEmpty = (max: number) => z.string().trim().min(1).max(max);

/** Bounded so a single request cannot be used to write an unbounded graph. */
export const MAX_SQUAD_MEMBERS = 100;
export const MAX_HANDOFF_TOOLS_PER_MEMBER = 50;
export const MAX_HANDOFF_DESTINATIONS_PER_TOOL = 50;
export const MAX_SQUAD_OVERRIDE_BYTES = 64 * 1024;
const MAX_VARIABLES = 200;

/**
 * Free-form provider configuration.
 *
 * Kept as an open object because provider settings differ per provider and are
 * the adapter's business, not the control plane's -- but with the prototype keys
 * refused outright, and a depth bound so a deeply nested body cannot be used to
 * exhaust the stack of anything that later walks it.
 */
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const JsonObject: z.ZodType<Record<string, unknown>> = z.lazy(() =>
  z.record(z.string(), JsonValue).superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (POLLUTING_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Key "${key}" is not allowed.`,
          path: [key],
        });
      }
    }
  }),
);

const JsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValue), JsonObject]),
);

const OverrideObject = JsonObject.superRefine((value, ctx) => {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SQUAD_OVERRIDE_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Overrides may not exceed ${MAX_SQUAD_OVERRIDE_BYTES} bytes when serialized.`,
    });
  }
});

/**
 * Rejects `__proto__`, `constructor` and `prototype` anywhere in a request body.
 *
 * This runs on the RAW body, before any schema parses it, and that placement is the whole
 * point. `.strict()` does not catch these keys: Zod decides whether a key is known by looking
 * it up on the shape object, and `shape["__proto__"]` resolves to `Object.prototype` -- truthy
 * -- so the key reads as a declared field. A `superRefine` cannot catch it either, because by
 * then the key has already been dropped from the parsed output. `JSON.parse` genuinely creates
 * it as an own property, so a request really can carry one.
 *
 * Nothing is polluted either way -- the key never reaches the output object -- but a key this
 * file promises to reject must be reported, not silently swallowed, which is the same
 * guarantee every other unknown key gets.
 */
function refuseProtoKeysDeep(value: unknown, ctx: z.RefinementCtx, path: (string | number)[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => refuseProtoKeysDeep(item, ctx, [...path, index]));
    return;
  }
  if (value === null || typeof value !== "object") return;

  for (const key of Object.keys(value)) {
    if (POLLUTING_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Key "${key}" is not allowed.`,
        path: [...path, key],
      });
      continue;
    }
    refuseProtoKeysDeep((value as Record<string, unknown>)[key], ctx, [...path, key]);
  }
}

/** Wraps a request schema so the raw body is screened before it is parsed. */
function withProtoKeyGuard<T extends z.ZodTypeAny>(schema: T) {
  return z.any().superRefine(refuseProtoKeysDeep).pipe(schema);
}

export const SquadVariableSchema = z
  .object({
    name: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,119}$/, "Variable names must be identifiers."),
    value: Text(4000).default(""),
  })
  .strict();

/* -------------------------------------------------------------------------- */
/* Handoff messages                                                            */
/* -------------------------------------------------------------------------- */

export const HANDOFF_MESSAGE_TYPES = [
  "request-start",
  "request-complete",
  "request-failed",
  "request-response-delayed",
] as const;

/** Bounded so one phase cannot carry an unbounded list of phrasings. */
const MAX_VARIANTS_PER_PHASE = 20;

/* -------------------------------------------------------------------------- */
/* Conditions                                                                  */
/* -------------------------------------------------------------------------- */

/** Bounded so a condition tree cannot be nested deeply enough to be expensive to evaluate. */
export const MAX_HANDOFF_CONDITION_DEPTH = 4;
const MAX_CONDITIONS_PER_GROUP = 20;

/**
 * A rule the runtime can decide for itself.
 *
 * Deliberately NOT a free-text instruction for the model to interpret. Whether a handoff was
 * refused, or a particular line was spoken, has to be answerable after the fact from the
 * configuration and the transcript alone -- a prompt that a model reads differently on
 * different days is not something a customer can test, and not something support can explain.
 *
 * `regex` matches message text; `template` evaluates an expression against the call's
 * variables and must produce exactly "true" or "false"; `group` combines the others.
 */
export type HandoffCondition =
  | { kind: "regex"; pattern: string; role: "any" | "user" | "assistant" | "system"; position: "any" | "first" | "last"; negate: boolean }
  | { kind: "template"; expression: string; negate: boolean }
  | { kind: "group"; operator: "and" | "or"; conditions: HandoffCondition[]; negate: boolean };

const RegexConditionSchema = z
  .object({
    kind: z.literal("regex"),
    /**
     * Bounded in length, and compiled once at admission rather than per turn. A pattern that
     * backtracks catastrophically would otherwise stall a live call.
     */
    pattern: z.string().min(1).max(1000),
    role: z.enum(["any", "user", "assistant", "system"]).default("any"),
    /** Which message in the transcript to test: any of them, the first, or the most recent. */
    position: z.enum(["any", "first", "last"]).default("any"),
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

export const HandoffConditionSchema: z.ZodType<HandoffCondition> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    RegexConditionSchema,
    TemplateConditionSchema,
    z
      .object({
        kind: z.literal("group"),
        operator: z.enum(["and", "or"]).default("and"),
        conditions: z.array(HandoffConditionSchema).min(1).max(MAX_CONDITIONS_PER_GROUP),
        negate: z.boolean().default(false),
      })
      .strict(),
  ]),
);

/** Rejects a tree deeper than the runtime is willing to evaluate on a live turn. */
export function conditionDepth(condition: HandoffCondition): number {
  if (condition.kind !== "group") return 1;
  return 1 + Math.max(...condition.conditions.map(conditionDepth));
}

export function assertConditionDepth(
  conditions: readonly HandoffCondition[],
  ctx: z.RefinementCtx,
  path: (string | number)[],
): void {
  conditions.forEach((condition, index) => {
    if (conditionDepth(condition) > MAX_HANDOFF_CONDITION_DEPTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Condition nesting exceeds the maximum depth of ${MAX_HANDOFF_CONDITION_DEPTH}.`,
        path: [...path, index],
      });
    }
  });
}

/**
 * One phrasing of a phase message.
 *
 * `contentMode` is three-way rather than "empty means silent". An empty custom string is a
 * message the author has not written yet; `none` is a decision that nothing should be spoken.
 * Collapsing them would turn unfinished work into deliberate silence on a live call.
 */
export const HandoffMessageVariantSchema = z
  .object({
    contentMode: z.enum(["default", "none", "custom"]).default("default"),
    content: Text(4000).default(""),
    /** Hold the transfer until the line finishes. Only meaningful on `request-start`. */
    blocking: z.boolean().default(false),
    /**
     * BCP-47 tag this phrasing is for, or empty for the fallback.
     *
     * The runtime picks by the caller's detected language and falls back to the untagged
     * variant, so a multilingual Squad does not need a separate handoff tool per language.
     */
    language: z.string().trim().max(35).default(""),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.contentMode === "custom" && value.content.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A custom message must have content. Use contentMode \"none\" for silence.",
        path: ["content"],
      });
    }
  });

/**
 * What the caller hears at one phase of a handoff.
 *
 * A phase carries a LIST of phrasings, not one string: the editor lets an author write several
 * and the runtime picks between them, so a caller transferred twice does not hear the same
 * sentence verbatim. Modelled as one section per phase holding many variants rather than many
 * messages sharing a phase, because "two request-start sections" is a contradiction while "two
 * ways of saying it" is the actual feature.
 */
export const HandoffMessageSchema = z
  .object({
    type: z.enum(HANDOFF_MESSAGE_TYPES),
    variants: z.array(HandoffMessageVariantSchema).min(1).max(MAX_VARIANTS_PER_PHASE),
    /** `request-response-delayed` only: how long to wait before speaking. */
    timingMilliseconds: z.number().int().min(0).max(600_000).optional(),
    /**
     * Spoken to the caller, or handed to the model as a system hint it should act on.
     *
     * Only `request-complete` may be a system hint: the other phases exist to say something
     * out loud, and a silent note in their place would leave the caller in dead air.
     */
    role: z.enum(["assistant", "system"]).default("assistant"),
    /** End the Call once this line finishes. `request-complete` only. */
    endCallAfterSpoken: z.boolean().default(false),
    /** Every condition must hold for this phase to be spoken at all. */
    conditions: z.array(HandoffConditionSchema).max(MAX_CONDITIONS_PER_GROUP).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    assertConditionDepth(value.conditions, ctx, ["conditions"]);
    if (value.role === "system" && value.type !== "request-complete") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Only a request-complete message may be delivered as a system hint.",
        path: ["role"],
      });
    }
    if (value.endCallAfterSpoken && value.type !== "request-complete") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "endCallAfterSpoken applies only to request-complete messages.",
        path: ["endCallAfterSpoken"],
      });
    }
    if (value.timingMilliseconds !== undefined && value.type !== "request-response-delayed") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "timingMilliseconds applies only to request-response-delayed messages.",
        path: ["timingMilliseconds"],
      });
    }
    if (value.type !== "request-start" && value.variants.some((variant) => variant.blocking)) {
      // The transfer has already happened by every later phase, so there is nothing left to
      // hold. Accepting it would store a setting that silently never applies.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "blocking applies only to request-start messages.",
        path: ["variants"],
      });
    }
  });

/* -------------------------------------------------------------------------- */
/* Handoff plans                                                               */
/* -------------------------------------------------------------------------- */

/**
 * What moves with the caller when control passes to another member.
 *
 * The point of a Squad is that a handoff is not a new call: the caller should not have to
 * repeat themselves. But carrying the entire transcript into every member defeats the other
 * half of the point, which is that each member gets a small, clean context it can be good at.
 * So this is an explicit contract rather than a free-form object -- the runtime has to know
 * exactly how much history to replay, and "some JSON the client sent" is not something a
 * runtime can implement against.
 *
 * Every field is optional so an empty object stays valid: that is what every existing handoff
 * tool holds, and it means "carry everything", which is the safe default for a feature whose
 * failure mode is a caller being asked their name twice.
 */
export const ContextEngineeringPlanSchema = z
  .object({
    /**
     * `user-assistant` keeps the spoken conversation and drops system prompts, tool calls and
     * tool results. `previous-assistant` carries what happened BEFORE the current member took
     * over and drops that member's own turns -- the mode for a member who handled something
     * the next one must not see.
     */
    historyMode: z
      .enum(["full", "none", "last-n", "summary", "user-assistant", "previous-assistant"])
      .default("full"),
    /** Required by `last-n`, meaningless otherwise. */
    lastMessageCount: z.number().int().min(1).max(200).optional(),
    /** Required by `summary`: how the prior conversation is condensed before it is carried. */
    summaryPrompt: Text(4000).optional(),
    /** Whether the previous member's system prompt travels too. Rarely wanted. */
    includePreviousSystemPrompt: z.boolean().default(false),
    variableMode: z.enum(["all", "none", "selected"]).default("all"),
    /** Required by `selected`: the variable names that cross the handoff. */
    selectedVariables: z.array(NonEmpty(120)).max(MAX_VARIABLES).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.historyMode === "last-n" && value.lastMessageCount === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "historyMode \"last-n\" requires lastMessageCount.",
        path: ["lastMessageCount"],
      });
    }
    if (value.historyMode !== "last-n" && value.lastMessageCount !== undefined) {
      // Storing a count that never applies is how a setting silently does nothing.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "lastMessageCount applies only to historyMode \"last-n\".",
        path: ["lastMessageCount"],
      });
    }
    if (value.historyMode === "summary" && !value.summaryPrompt?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "historyMode \"summary\" requires a summaryPrompt.",
        path: ["summaryPrompt"],
      });
    }
    if (value.variableMode === "selected" && (value.selectedVariables?.length ?? 0) === 0) {
      // An empty selection means nothing crosses, which `none` already says plainly.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "variableMode \"selected\" requires at least one variable. Use \"none\" to carry nothing.",
        path: ["selectedVariables"],
      });
    }
    if (value.variableMode !== "selected" && value.selectedVariables !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "selectedVariables applies only to variableMode \"selected\".",
        path: ["selectedVariables"],
      });
    }
  });

/**
 * Structured data pulled out of the conversation and carried across the handoff.
 *
 * Named and typed rather than free-form, because the receiving member's prompt refers to these
 * by name -- an extraction whose shape the control plane never checked is a template variable
 * that renders as `undefined` mid-call.
 *
 * Composite on purpose. A caller who reads out a delivery address, or lists three order
 * numbers, produces one value with structure, and flattening that into `address_line_1`,
 * `address_line_2` ... makes the author enumerate in advance something the conversation
 * decides. `object` carries named `fields`; `array` carries the `items` an element may look
 * like. Both are bounded in depth and in total node count, because a plan is walked on a live
 * turn and an unbounded tree is a way to make one expensive.
 */
export const VARIABLE_EXTRACTION_TYPES = [
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
] as const;

export type VariableExtractionType = (typeof VARIABLE_EXTRACTION_TYPES)[number];

export type VariableExtractionField = {
  /**
   * The key the value is stored under.
   *
   * Required and identifier-shaped wherever it is a KEY -- at the top level of a plan and
   * inside an object's `fields`. Array elements are positional and have no key, so an item's
   * name is a label the editor shows and nothing reads back; it may be empty.
   */
  name: string;
  type: VariableExtractionType;
  description: string;
  required: boolean;
  /** Constrains a string field to a fixed set. */
  enumValues?: string[];
  /** `object` only: the named properties the value carries. Empty means unconstrained. */
  fields?: VariableExtractionField[];
  /**
   * `array` only: what an element may look like.
   *
   * A list rather than a single schema because the editor lets an author describe more than
   * one acceptable element shape. Semantics are ALTERNATIVES, not positions: an element must
   * match at least one entry. One entry -- the ordinary case -- is therefore exactly
   * "every element looks like this", and zero entries is "any element".
   */
  items?: VariableExtractionField[];
};

/** Bounded so a plan cannot be nested deeply enough to be expensive to walk on a live turn. */
export const MAX_EXTRACTION_DEPTH = 5;
/** Bounded across the WHOLE tree, so nesting cannot be used to smuggle past the field cap. */
export const MAX_EXTRACTION_NODES = 500;
const MAX_EXTRACTION_CHILDREN = 100;

const EXTRACTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Rejects a child list whose names are absent, malformed, or repeated. */
function assertNamedChildren(
  children: readonly VariableExtractionField[],
  ctx: z.RefinementCtx,
  path: (string | number)[],
): void {
  const seen = new Set<string>();
  children.forEach((child, index) => {
    if (!EXTRACTION_NAME.test(child.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Must be a valid variable name.",
        path: [...path, index, "name"],
      });
      return;
    }
    if (seen.has(child.name)) {
      // Two fields with one name cannot both be read back.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate extracted variable "${child.name}".`,
        path: [...path, index, "name"],
      });
    }
    seen.add(child.name);
  });
}

export const VariableExtractionFieldSchema: z.ZodType<VariableExtractionField> = z.lazy(() =>
  z
    .object({
      // Not identifier-checked here: whether this node's name is a key or a label depends on
      // where it sits, and only the parent knows that. The parent checks it.
      name: Text(120).default(""),
      type: z.enum(VARIABLE_EXTRACTION_TYPES).default("string"),
      /** What the model should look for. Without it, extraction is guesswork. */
      description: Text(2000).default(""),
      required: z.boolean().default(false),
      enumValues: z.array(NonEmpty(200)).max(50).optional(),
      fields: z.array(VariableExtractionFieldSchema).max(MAX_EXTRACTION_CHILDREN).optional(),
      items: z.array(VariableExtractionFieldSchema).max(MAX_EXTRACTION_CHILDREN).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.enumValues !== undefined && value.type !== "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "enumValues applies only to string fields.",
          path: ["enumValues"],
        });
      }
      // A child list on a scalar is configuration that could never be read: storing it is how
      // an author ends up believing they described a shape the runtime never sees.
      if (value.fields !== undefined && value.type !== "object") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "fields applies only to object fields.",
          path: ["fields"],
        });
      }
      if (value.items !== undefined && value.type !== "array") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "items applies only to array fields.",
          path: ["items"],
        });
      }
      if (value.type === "object" && value.fields) {
        assertNamedChildren(value.fields, ctx, ["fields"]);
      }
    }),
);

/** How deep a plan's tree goes, counting the field itself as one level. */
export function extractionDepth(field: VariableExtractionField): number {
  const children = [...(field.fields ?? []), ...(field.items ?? [])];
  if (children.length === 0) return 1;
  return 1 + Math.max(...children.map(extractionDepth));
}

/** How many nodes a plan's tree holds in total. */
export function extractionNodeCount(field: VariableExtractionField): number {
  const children = [...(field.fields ?? []), ...(field.items ?? [])];
  return 1 + children.reduce((total, child) => total + extractionNodeCount(child), 0);
}

export const VariableExtractionPlanSchema = z
  .object({
    fields: z.array(VariableExtractionFieldSchema).max(MAX_VARIABLES).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    assertNamedChildren(value.fields, ctx, ["fields"]);

    value.fields.forEach((field, index) => {
      if (extractionDepth(field) > MAX_EXTRACTION_DEPTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Extracted variables may not nest more than ${MAX_EXTRACTION_DEPTH} levels deep.`,
          path: ["fields", index],
        });
      }
    });

    const nodes = value.fields.reduce((total, field) => total + extractionNodeCount(field), 0);
    if (nodes > MAX_EXTRACTION_NODES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `An extraction plan may not describe more than ${MAX_EXTRACTION_NODES} values.`,
        path: ["fields"],
      });
    }
  });

/**
 * When the handoff is refused rather than performed.
 *
 * A handoff the receiving member should not accept has to fail as a decision, with something
 * to say to the caller -- otherwise a refusal is indistinguishable from a broken transfer.
 */
export const RejectionPlanSchema = z
  .object({
    mode: z.enum(["never", "on-condition"]).default("never"),
    /**
     * Required by `on-condition`. Structured rather than a sentence for the model to weigh:
     * "why was this handoff refused" has to be answerable from the configuration and the
     * transcript, months later, without rerunning a model.
     */
    conditions: z.array(HandoffConditionSchema).max(MAX_CONDITIONS_PER_GROUP).default([]),
    /** How the conditions combine. */
    operator: z.enum(["and", "or"]).default("and"),
    /** Spoken when the handoff is refused, and recorded in the transcript. */
    message: Text(4000).default(""),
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

/* -------------------------------------------------------------------------- */
/* Destinations                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Where a handoff can send control.
 *
 * A discriminated union rather than one wide optional object: the database has a
 * CHECK that permits exactly one field set per kind, and a schema that accepted
 * `{kind: "member", server: {...}}` would produce a request that always fails at
 * the constraint with a database error instead of a field-level one.
 */
/**
 * Configuration layered onto whatever a destination resolves to.
 *
 * Three layers can apply to one member: the Squad's own overrides, the member's, and the
 * destination's. Precedence is MOST SPECIFIC WINS -- destination over member over squad --
 * because the destination is the only one that knows why this particular handoff is happening.
 * The same member reached from "billing escalation" and from "general enquiry" can legitimately
 * need different settings, and that is exactly what a member-level override cannot express.
 */
const DestinationOverridesSchema = OverrideObject.default({});

/**
 * The two plans a destination may state for itself.
 *
 * Optional, and absent is NOT the same as empty. Absent means "whatever the tool says", which
 * is what every handoff configured before this existed means and must keep meaning. An empty
 * plan is a decision -- carry no history, extract nothing -- and a destination that made that
 * decision must not silently inherit the tool's instead.
 *
 * Precedence is the same most-specific-wins rule the overrides already follow: the destination
 * knows why THIS handoff is happening, and the same member reached from "billing escalation"
 * and from "general enquiry" can legitimately need a different slice of the conversation and a
 * different set of values carried across.
 */
const DestinationPlanFields = {
  contextEngineeringPlan: ContextEngineeringPlanSchema.optional(),
  variableExtractionPlan: VariableExtractionPlanSchema.optional(),
} as const;

export const HandoffDestinationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("member"),
      /** Members are addressed by name, so a transient member is reachable. */
      toMemberName: NonEmpty(120),
      /** Applied to the destination member for this handoff only. */
      assistantOverrides: DestinationOverridesSchema,
      ...DestinationPlanFields,
      condition: Text(4000).default(""),
      message: Text(4000).default(""),
    })
    .strict(),
  z
    .object({
      kind: z.literal("dynamic"),
      /** Asked at call time which member to hand off to. */
      server: JsonObject,
      /**
       * Extra arguments the model fills in and the server receives alongside the call context
       * -- caller intent, sentiment, an issue category. This is what lets a routing server
       * make a decision the Squad author could not enumerate in advance.
       */
      parameters: JsonObject.default({}),
      assistantOverrides: DestinationOverridesSchema,
      ...DestinationPlanFields,
      condition: Text(4000).default(""),
      message: Text(4000).default(""),
    })
    .strict(),
  z
    .object({
      kind: z.literal("squad"),
      toSquadId: NonEmpty(100),
      /**
       * Which member of the target Squad answers. Optional: omitted, the caller lands on that
       * Squad's own entry member, which is what its author already decided.
       */
      entryMemberName: NonEmpty(120).optional(),
      /** Applied across every member of the target Squad. */
      squadOverrides: DestinationOverridesSchema,
      /** Applied to the entry member specifically, on top of the Squad-wide overrides. */
      assistantOverrides: DestinationOverridesSchema,
      ...DestinationPlanFields,
      condition: Text(4000).default(""),
      message: Text(4000).default(""),
    })
    .strict(),
  z
    .object({
      kind: z.literal("transient-squad"),
      /**
       * A Squad defined inline, with no saved identity.
       *
       * Deliberately depth-bounded at the API: a transient Squad's members may carry handoff
       * tools of their own, and without a limit one request could describe an arbitrarily deep
       * tree that only reveals its size when a live call walks into it.
       */
      squad: JsonObject,
      entryMemberName: NonEmpty(120).optional(),
      squadOverrides: DestinationOverridesSchema,
      assistantOverrides: DestinationOverridesSchema,
      ...DestinationPlanFields,
      condition: Text(4000).default(""),
      message: Text(4000).default(""),
    })
    .strict(),
]);

/* -------------------------------------------------------------------------- */
/* Handoff tools                                                               */
/* -------------------------------------------------------------------------- */

/**
 * A variable derived from ones the call already holds.
 *
 * Extraction answers "what did the caller tell us"; an alias answers "what do we want to call
 * it, or make of it". Kept separate because an alias cannot fail -- it is a rewrite of data
 * already in hand -- while an extraction can, and a required extraction that fails has to be
 * reportable on its own.
 */
export const VariableAliasSchema = z
  .object({
    name: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "Alias names must start with a letter and be at most 40 letters, numbers, or underscores."),
    /** Evaluated against the call's variables. */
    expression: z.string().min(1).max(4000),
  })
  .strict();

export const HandoffToolSchema = z
  .object({
    /**
     * Tool-call name, so it must be a valid identifier: the model emits it
     * verbatim and a name with a space or a quote in it cannot be called.
     */
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Must be a valid function name."),
    parameters: z.record(z.string().min(1).max(128), z.unknown()).default({ type: "object", properties: {}, additionalProperties: false }),
    /** Spoken when the runtime returns no result of its own. */
    defaultResultMessage: Text(4000).default(""),
    messages: z.array(HandoffMessageSchema).max(HANDOFF_MESSAGE_TYPES.length).default([]),
    // Spelled out rather than `{}` so the stored default is visible here: a handoff with no
    // plan configured refuses nothing, carries the whole conversation, and extracts nothing.
    rejectionPlan: RejectionPlanSchema.default({ mode: "never", conditions: [], operator: "and", message: "" }),
    contextEngineeringPlan: ContextEngineeringPlanSchema.default({
      historyMode: "full",
      includePreviousSystemPrompt: false,
      variableMode: "all",
    }),
    variableExtractionPlan: VariableExtractionPlanSchema.default({ fields: [] }),
    /** Derived variables, applied after extraction so they can build on what it produced. */
    variableAliases: z.array(VariableAliasSchema).max(MAX_VARIABLES).default([]),
    destinations: z.array(HandoffDestinationSchema).max(MAX_HANDOFF_DESTINATIONS_PER_TOOL).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    // A tool speaks at most once per phase. Two `request-start` sections could
    // never both apply, so the pair is a contradiction rather than a preference.
    const seen = new Set<string>();
    value.messages.forEach((message, index) => {
      if (seen.has(message.type)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate message phase "${message.type}".`,
          path: ["messages", index, "type"],
        });
      }
      seen.add(message.type);
    });
  });

/* -------------------------------------------------------------------------- */
/* Members                                                                     */
/* -------------------------------------------------------------------------- */

export const SquadMemberSchema = z
  .object({
    /**
     * A member is EITHER a saved Assistant or a transient one defined inline.
     * Both, or neither, is not a member.
     */
    assistantId: NonEmpty(100).optional(),
    transientAssistant: JsonObject.optional(),
    /** How handoffs address this member; unique within the Squad. */
    memberName: NonEmpty(120),
    assistantOverrides: OverrideObject.default({}),
    description: Text(4000).default(""),
    canvasX: z.number().finite().default(0),
    canvasY: z.number().finite().default(0),
    handoffTools: z.array(HandoffToolSchema).max(MAX_HANDOFF_TOOLS_PER_MEMBER).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasSaved = value.assistantId !== undefined;
    const hasTransient = value.transientAssistant !== undefined;
    if (hasSaved === hasTransient) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A member must have exactly one of assistantId or transientAssistant.",
        path: ["assistantId"],
      });
    }
  });

/* -------------------------------------------------------------------------- */
/* Squad                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * How far a caller may be passed around, and what happens when they have been passed enough.
 *
 * A chain has to be bounded: A hands to B, B hands back to A, and the call burns provider
 * spend until the maximum duration catches it. Where the bound sits is a business decision --
 * a triage Squad might legitimately route a caller through six specialists, while a two-member
 * Squad should never hand off twice -- so it is configuration, with defaults generous enough
 * that nobody meets them by accident and tight enough that a loop is caught in seconds.
 */
export const HandoffPolicySchema = z
  .object({
    maxHandoffsPerCall: z.number().int().min(1).max(1000).default(25),
    /** How deep a chain of Squad-to-Squad destinations may go. */
    maxSquadNestingDepth: z.number().int().min(1).max(20).default(5),
    /** Whether inline, unsaved Squad destinations may be executed at all. */
    allowTransientSquads: z.boolean().default(true),
    /**
     * What the caller experiences at the limit.
     *
     * `refuse` keeps them with the member they are on, which can still answer or apologise;
     * `end-call` hangs up. Refusing is the default because a caller mid-sentence should not be
     * cut off by a limit they cannot see.
     */
    onLimitReached: z.enum(["refuse", "end-call"]).default("refuse"),
  })
  .strict();

const DEFAULT_HANDOFF_POLICY = {
  maxHandoffsPerCall: 25,
  maxSquadNestingDepth: 5,
  allowTransientSquads: true,
  onLimitReached: "refuse",
} as const;

const CreateSquadSchemaBody = z
  .object({
    name: NonEmpty(120),
    /**
     * The member the call starts at, named rather than given as an Assistant id
     * for the same reason destinations are: a transient member has no Assistant
     * row to name.
     *
     * Optional: omitted, the FIRST member answers. Order is execution semantics.
     */
    entryMemberName: NonEmpty(120).optional(),
    overrides: OverrideObject.default({}),
    variables: z.array(SquadVariableSchema).max(MAX_VARIABLES).default([]),
    handoffPolicy: HandoffPolicySchema.default(DEFAULT_HANDOFF_POLICY),
    members: z.array(SquadMemberSchema).min(1).max(MAX_SQUAD_MEMBERS),
  })
  .strict()
  .superRefine(validateComposition);

/** Squad-level fields only. Composition is replaced through its own endpoint. */
const PatchSquadSchemaBody = z
  .object({
    name: NonEmpty(120).optional(),
    entryMemberName: NonEmpty(120).optional(),
    overrides: OverrideObject.optional(),
    variables: z.array(SquadVariableSchema).max(MAX_VARIABLES).optional(),
    handoffPolicy: HandoffPolicySchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });

/**
 * The whole graph, replaced atomically.
 *
 * A canvas save is one edit to one object. Sending it as a stream of per-member
 * writes would leave the Squad observably half-saved between requests, and a
 * failure partway through would leave it that way permanently.
 */
const ReplaceSquadCompositionSchemaBody = z
  .object({
    /** Optional: omitted, the first member answers. */
    entryMemberName: NonEmpty(120).optional(),
    members: z.array(SquadMemberSchema).min(1).max(MAX_SQUAD_MEMBERS),
  })
  .strict()
  .superRefine(validateComposition);

/**
 * Which member answers when a Squad is entered without being told.
 *
 * Member order is EXECUTION semantics, not presentation: the first member is the one a caller
 * reaches. Reordering a Squad therefore changes who picks up, which is why this is a single
 * function rather than a `?? members[0]` repeated at each entry path — a fallback that drifted
 * in one place would send callers somewhere the author did not choose.
 *
 * An explicit name is never overridden. An explicit name that is wrong is an error, not a
 * reason to fall back: silently answering as somebody else is worse than refusing.
 */
export function resolveEntryMemberName(
  explicit: string | undefined,
  members: readonly { memberName: string }[],
): string | undefined {
  if (explicit !== undefined) return explicit;
  return members[0]?.memberName;
}

/**
 * Cross-member rules the per-member schema cannot see.
 *
 * These are checked here as well as in the database. The database is what makes
 * them true; this is what turns "constraint violation" into a message naming the
 * member at fault.
 */
function validateComposition(
  value: { entryMemberName?: string; members: z.infer<typeof SquadMemberSchema>[] },
  ctx: z.RefinementCtx,
): void {
  const names = new Set<string>();
  const assistantIds = new Set<string>();

  value.members.forEach((member, index) => {
    if (names.has(member.memberName)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate member name "${member.memberName}".`,
        path: ["members", index, "memberName"],
      });
    }
    names.add(member.memberName);

    if (member.assistantId) {
      if (assistantIds.has(member.assistantId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "The same Assistant cannot be a member of a Squad twice.",
          path: ["members", index, "assistantId"],
        });
      }
      assistantIds.add(member.assistantId);
    }

    const toolNames = new Set<string>();
    member.handoffTools.forEach((tool, toolIndex) => {
      if (toolNames.has(tool.name)) {
        // Two tools with one name are ambiguous to the model that has to call one.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate handoff tool name "${tool.name}" on member "${member.memberName}".`,
          path: ["members", index, "handoffTools", toolIndex, "name"],
        });
      }
      toolNames.add(tool.name);
    });
  });

  // Resolved first, so an omitted entry is checked as the first member rather than as absent.
  const entry = resolveEntryMemberName(value.entryMemberName, value.members);
  if (entry === undefined || !names.has(entry)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Entry member "${entry ?? ""}" is not a member of this Squad.`,
      path: ["entryMemberName"],
    });
  }

  // Resolved after every name is known, so member order in the request does not
  // decide whether a forward reference is valid.
  value.members.forEach((member, index) => {
    member.handoffTools.forEach((tool, toolIndex) => {
      tool.destinations.forEach((destination, destinationIndex) => {
        const path = ["members", index, "handoffTools", toolIndex, "destinations", destinationIndex];
        if (destination.kind !== "member") return;
        if (!names.has(destination.toMemberName)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Handoff target "${destination.toMemberName}" is not a member of this Squad.`,
            path: [...path, "toMemberName"],
          });
        }
        if (destination.toMemberName === member.memberName) {
          // A member handing off to itself never terminates.
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "A member cannot hand off to itself.",
            path: [...path, "toMemberName"],
          });
        }
      });
    });
  });
}

export const SquadListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(500).optional(),
    search: z.string().trim().max(120).optional(),
  })
  .strict();

export type CreateSquadInput = z.infer<typeof CreateSquadSchemaBody>;
export type PatchSquadInput = z.infer<typeof PatchSquadSchemaBody>;
export type ReplaceSquadCompositionInput = z.infer<typeof ReplaceSquadCompositionSchemaBody>;
export type SquadMemberInput = z.infer<typeof SquadMemberSchema>;
export type HandoffToolInput = z.infer<typeof HandoffToolSchema>;
export type HandoffDestinationInput = z.infer<typeof HandoffDestinationSchema>;
export type SquadListQuery = z.infer<typeof SquadListQuerySchema>;


/* -------------------------------------------------------------------------- */
/* Exported request contracts                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every request body is screened for prototype keys before its schema parses it. See
 * `refuseProtoKeysDeep`: `.strict()` cannot do this on its own.
 */
export const CreateSquadSchema = withProtoKeyGuard(CreateSquadSchemaBody);
export const PatchSquadSchema = withProtoKeyGuard(PatchSquadSchemaBody);
export const ReplaceSquadCompositionSchema = withProtoKeyGuard(ReplaceSquadCompositionSchemaBody);
