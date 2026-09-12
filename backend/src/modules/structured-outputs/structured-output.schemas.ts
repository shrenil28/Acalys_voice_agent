import { z } from "zod";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { RegexCompileError, SafeRegex } from "../../common/regex/safe-regex.js";
import { assertValidStructuredOutputSchema } from "./structured-output-schema.js";

/**
 * The Structured Output wire contract.
 *
 * Field names, lengths, enums and defaults are taken from the reference platform's live
 * OpenAPI document rather than from memory, so a client written against its SDK works here
 * unchanged. Where Acalys deliberately differs, the difference is commented at the field and
 * recorded in `docs/STRUCTURED_OUTPUTS_IMPLEMENTATION_LEDGER.md`.
 *
 * The rule this file enforces throughout: NOTHING IS ACCEPTED THAT THE RUNTIME IGNORES. A model
 * configuration on a regex output, a provider this deployment cannot execute, a prompt that
 * references no conversation -- each is refused at the API boundary with a reason, rather than
 * stored and silently dropped at extraction time.
 */

export const STRUCTURED_OUTPUT_LIMITS = {
  /** The reference platform's documented ceiling. */
  nameMaxLength: 40,
  descriptionMaxLength: 4_000,
  regexMaxLength: 1_000,
  /** Assistants one output may be attached to in a single write. */
  maxAssistantIds: 100,
  /** Conditions on one output. Each is an AND, so a long list can only narrow further. */
  maxConditions: 20,
  /** `endedReason` values in one condition. */
  maxEndedReasonValues: 100,
  /** Custom extraction prompt messages. */
  maxModelMessages: 20,
  /** One prompt message's content. Generous: a prompt can legitimately be long. */
  maxModelMessageLength: 50_000,
  /** Calls one non-preview run may target, per the reference platform. */
  maxRunCallIds: 100,
} as const;

/* ------------------------------------------------------------------------------------- */
/* Conditions                                                                              */
/* ------------------------------------------------------------------------------------- */

export const MinMessagesConditionSchema = z.object({
  type: z.literal("minMessages"),
  /**
   * 0 is meaningful and is NOT the same as omitting the condition: it removes Acalys' runtime
   * default minimum, so the output runs however short the conversation was.
   */
  count: z.number().int().min(0).max(10_000),
}).strict();

export const MinCallDurationConditionSchema = z.object({
  type: z.literal("minCallDuration"),
  seconds: z.number().min(0).max(86_400),
}).strict();

export const EndedReasonConditionSchema = z.object({
  type: z.literal("endedReason"),
  operator: z.enum(["oneOf", "notOneOf"]),
  /**
   * Any string is accepted, exactly as the reference platform documents, so a configuration
   * does not break when a new ended reason is introduced. It is compared against the Call's own
   * `endedReason`, which is free text in Acalys too.
   */
  values: z.array(z.string().trim().min(1).max(256)).min(1).max(STRUCTURED_OUTPUT_LIMITS.maxEndedReasonValues),
}).strict();

export const StructuredOutputConditionSchema = z.discriminatedUnion("type", [
  MinMessagesConditionSchema,
  MinCallDurationConditionSchema,
  EndedReasonConditionSchema,
]);

export type StructuredOutputCondition = z.infer<typeof StructuredOutputConditionSchema>;

/* ------------------------------------------------------------------------------------- */
/* Model configuration                                                                     */
/* ------------------------------------------------------------------------------------- */

/**
 * Providers the reference platform accepts for extraction.
 *
 * Listing one here does NOT make it executable: `assertExecutableExtractionModel` decides that
 * against what this deployment can actually drive, and refuses the rest by name. The list
 * exists so the refusal can say "this deployment cannot execute anthropic" rather than
 * "unknown provider", and so the field's shape stays recognisable to a client written against
 * the reference SDK.
 */
export const EXTRACTION_MODEL_PROVIDERS = ["openai", "anthropic", "anthropic-bedrock", "google", "custom-llm"] as const;
export type ExtractionModelProvider = (typeof EXTRACTION_MODEL_PROVIDERS)[number];

export const ExtractionMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool", "function"]),
  content: z.string().max(STRUCTURED_OUTPUT_LIMITS.maxModelMessageLength).nullable(),
}).strict();

export const ExtractionModelSchema = z.object({
  provider: z.enum(EXTRACTION_MODEL_PROVIDERS),
  /**
   * OPTIONAL, which is a deliberate superset of the reference platform's required field.
   *
   * A client that names a model gets exactly that model. A client that names only a provider
   * -- which is what the Acalys dashboard's own provider selector expresses -- gets that
   * provider's configured default extraction model, resolved at execution time and RECORDED on
   * the run, so the API never reports a model that did not run. The alternative was to have
   * the dashboard invent a model identifier on the customer's behalf, which would be a lie
   * with a version number in it.
   *
   * Every client written against the reference SDK always sends this, so accepting its absence
   * breaks nothing. Recorded as divergence A6 in the ledger.
   */
  model: z.string().trim().min(1).max(100).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(50).max(10_000).optional(),
  messages: z.array(ExtractionMessageSchema).max(STRUCTURED_OUTPUT_LIMITS.maxModelMessages).optional(),
}).strict();

export type ExtractionModel = z.infer<typeof ExtractionModelSchema>;

/* ------------------------------------------------------------------------------------- */
/* Compliance                                                                              */
/* ------------------------------------------------------------------------------------- */

export const ComplianceOverrideSchema = z.object({
  /**
   * Storage behaviour under organization compliance mode -- NOT a compliance certification.
   * False (the default) means the result is computed and delivered but never persisted.
   */
  forceStoreOnHipaaEnabled: z.boolean().optional(),
}).strict();

/* ------------------------------------------------------------------------------------- */
/* Create / update                                                                         */
/* ------------------------------------------------------------------------------------- */

const NameSchema = z.string().trim().min(1).max(STRUCTURED_OUTPUT_LIMITS.nameMaxLength);
const DescriptionSchema = z.string().max(STRUCTURED_OUTPUT_LIMITS.descriptionMaxLength);
const RegexSchema = z.string().min(1).max(STRUCTURED_OUTPUT_LIMITS.regexMaxLength);
const AssistantIdsSchema = z.array(z.string().trim().min(1).max(100)).max(STRUCTURED_OUTPUT_LIMITS.maxAssistantIds);
const ConditionsSchema = z.array(StructuredOutputConditionSchema).max(STRUCTURED_OUTPUT_LIMITS.maxConditions);

/**
 * `workflowIds` is a real current field on the reference platform's resource, and Acalys has no
 * Workflow execution domain.
 *
 * Accepting and ignoring it would be the worst option: a customer would attach outputs to
 * workflows and see nothing ever run, with no error to explain it. It is therefore refused with
 * a dedicated, stable code, and the ledger records it as a cross-domain dependency rather than
 * as "not a current Vapi feature", which would be false.
 */
function refuseWorkflowIds(value: unknown, path: string[] = ["workflowIds"]): never | void {
  if (value === undefined) return;
  if (Array.isArray(value) && value.length === 0) return;
  throw new ApiError(
    422,
    "STRUCTURED_OUTPUT_WORKFLOWS_UNSUPPORTED",
    "This deployment has no Workflow execution domain, so a structured output cannot be linked to workflows. Attach it to assistants instead.",
    { field: path.join(".") },
  );
}

/**
 * An INLINE structured output, as it appears on an Assistant's artifact plan.
 *
 * The same definition a saved output has, minus the two fields that only make sense for a
 * saved one: it cannot be attached to other assistants (it belongs to this one), and it has no
 * workflow linkage. Everything else -- schema, regex, model, conditions, compliance -- means
 * exactly what it means on a saved output, because it is executed by the same code.
 */
export const InlineStructuredOutputSchema = z.object({
  name: NameSchema,
  schema: z.record(z.string(), z.unknown()),
  description: DescriptionSchema.optional(),
  type: z.enum(["ai", "regex"]).default("ai"),
  regex: RegexSchema.optional(),
  model: ExtractionModelSchema.optional(),
  compliancePlan: ComplianceOverrideSchema.optional(),
  conditions: ConditionsSchema.nullable().optional(),
}).strict();

export type InlineStructuredOutputInput = z.infer<typeof InlineStructuredOutputSchema>;

/** An inline definition, as the executable definition every other path also produces. */
export function inlineToDefinition(input: InlineStructuredOutputInput): StructuredOutputDefinition {
  return {
    name: input.name,
    description: input.description ?? "",
    type: input.type,
    schema: input.schema,
    regex: input.regex ?? null,
    model: input.model ?? null,
    compliancePlan: input.compliancePlan ?? {},
    conditions: input.conditions ?? [],
  };
}

const CreateBodySchema = z.object({
  name: NameSchema,
  schema: z.record(z.string(), z.unknown()),
  description: DescriptionSchema.optional(),
  type: z.enum(["ai", "regex"]).default("ai"),
  regex: RegexSchema.optional(),
  /**
   * `null` and omitted both mean "the Acalys managed default extraction model".
   *
   * Nullable on create, not only on update. A client that reads a definition, changes a field
   * and posts the whole object back is sending the shape it was given -- and a saved definition
   * with no model reports `model: null`. Accepting that on update while refusing it on create
   * made the same value legal or illegal depending on which verb carried it, which is not a
   * rule anyone can hold in their head. The dashboard's "Use default (Acalys managed)" sends
   * exactly this.
   */
  model: ExtractionModelSchema.nullable().optional(),
  compliancePlan: ComplianceOverrideSchema.optional(),
  /** `null` clears a saved gate; omitted and `[]` both mean "no user-defined gate". */
  conditions: ConditionsSchema.nullable().optional(),
  assistantIds: AssistantIdsSchema.optional(),
  workflowIds: z.unknown().optional(),
}).strict();

export const CreateStructuredOutputSchema = CreateBodySchema.superRefine(assertDefinitionCoherent);

const UpdateBodySchema = z.object({
  name: NameSchema.optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  description: DescriptionSchema.optional(),
  type: z.enum(["ai", "regex"]).optional(),
  regex: RegexSchema.optional(),
  model: ExtractionModelSchema.nullable().optional(),
  compliancePlan: ComplianceOverrideSchema.optional(),
  conditions: ConditionsSchema.nullable().optional(),
  assistantIds: AssistantIdsSchema.optional(),
  workflowIds: z.unknown().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "At least one field must be provided.",
});

export const UpdateStructuredOutputSchema = UpdateBodySchema;

export type CreateStructuredOutputInput = z.infer<typeof CreateStructuredOutputSchema>;
export type UpdateStructuredOutputInput = z.infer<typeof UpdateStructuredOutputSchema>;

/**
 * Cross-field rules that a create must satisfy on its own.
 *
 * An update cannot use these as written, because it is a PARTIAL: `type: "regex"` may arrive
 * without `regex` when the stored row already has one. The service therefore re-checks the
 * MERGED definition with `assertMergedDefinitionCoherent` below, which is the same rule applied
 * to the state that will actually be stored.
 */
function assertDefinitionCoherent(value: z.infer<typeof CreateBodySchema>, ctx: z.RefinementCtx): void {
  if (value.type === "regex") {
    if (value.regex === undefined) {
      ctx.addIssue({ code: "custom", path: ["regex"], message: "A regex structured output requires a regex pattern." });
    }
    if (value.model !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["model"],
        message: "A regex structured output makes no model call, so a model configuration would be ignored. Remove it, or use type 'ai'.",
      });
    }
  } else if (value.regex !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["regex"],
      message: "An AI structured output does not use a regex pattern. Remove it, or use type 'regex'.",
    });
  }
}

/** The stored, merged definition — the shape a run actually executes. */
export type StructuredOutputDefinition = {
  name: string;
  description: string;
  type: "ai" | "regex";
  schema: Record<string, unknown>;
  regex: string | null;
  model: ExtractionModel | null;
  compliancePlan: { forceStoreOnHipaaEnabled?: boolean };
  conditions: StructuredOutputCondition[];
};

/**
 * Hold a complete definition to every rule, whoever assembled it.
 *
 * Create, update, an inline artifact-plan entry and a transient run definition all converge
 * here, so none of them can be the one path that admits something the worker cannot run.
 */
export function assertDefinitionExecutable(definition: StructuredOutputDefinition, field = "structuredOutput"): void {
  assertValidStructuredOutputSchema(definition.schema, `${field}.schema`);

  if (definition.type === "regex") {
    if (!definition.regex) {
      throw Errors.validation({ [`${field}.regex`]: "A regex structured output requires a regex pattern." });
    }
    if (definition.model) {
      throw Errors.validation({
        [`${field}.model`]: "A regex structured output makes no model call, so a model configuration would be ignored.",
      });
    }
    assertRegexExecutable(definition.regex, definition.schema, `${field}.regex`);
    return;
  }

  if (definition.regex) {
    throw Errors.validation({ [`${field}.regex`]: "An AI structured output does not use a regex pattern." });
  }
  if (definition.model) assertExtractionPromptCoherent(definition.model, `${field}.model`);
}

/**
 * A regex pattern must compile under the linear-time engine, and its result must be
 * representable in the schema's top-level type.
 *
 * The reference platform documents exactly four result shapes for regex extraction -- boolean,
 * string, number/integer and array. An object schema has no defined meaning, so it is refused
 * at configuration time rather than producing a permanently failing output.
 */
export function assertRegexExecutable(
  pattern: string,
  schema: Record<string, unknown>,
  field: string,
): void {
  try {
    SafeRegex.compile(pattern);
  } catch (error) {
    if (error instanceof RegexCompileError) {
      throw Errors.validation({ [field]: error.message });
    }
    throw error;
  }

  const type = typeof schema.type === "string" ? schema.type : null;
  const supported = ["boolean", "string", "number", "integer", "array"];
  if (type === null || !supported.includes(type)) {
    throw Errors.validation({
      [`${field.replace(/\.regex$/, "")}.schema.type`]:
        `A regex structured output can produce ${supported.join(", ")}. An object result has no defined regex meaning.`,
    });
  }
}

/**
 * Custom extraction prompts must reference the conversation AND the output being extracted.
 *
 * This is the reference platform's documented requirement, and it is enforced at save time
 * rather than discovered as an empty extraction later: a prompt that mentions neither
 * `{{transcript}}` nor `{{messages}}` asks a model to extract from nothing.
 */
export function assertExtractionPromptCoherent(model: ExtractionModel, field: string): void {
  const messages = model.messages ?? [];
  if (messages.length === 0) return;

  const combined = messages.map((message) => message.content ?? "").join("\n");
  const hasConversation = /\{\{\s*(transcript|messages)\s*(\|[^}]*)?\}\}/.test(combined);
  if (!hasConversation) {
    throw Errors.validation({
      [`${field}.messages`]: "Custom extraction messages must reference {{transcript}} or {{messages}}, or the model has no conversation to extract from.",
    });
  }

  const hasOutputReference = /\{\{\s*structuredOutput(\.[A-Za-z]+)?\s*(\|[^}]*)?\}\}/.test(combined);
  if (!hasOutputReference) {
    throw Errors.validation({
      [`${field}.messages`]: "Custom extraction messages must reference {{structuredOutput}}, {{structuredOutput.name}}, {{structuredOutput.description}} or {{structuredOutput.schema}}.",
    });
  }
}

export { refuseWorkflowIds };

/* ------------------------------------------------------------------------------------- */
/* List query                                                                              */
/* ------------------------------------------------------------------------------------- */

/**
 * The list query, matching the reference platform's parameter set exactly.
 *
 * `sortBy` accepts `duration` and `cost` because the reference API does, but Acalys sorts by
 * `createdAt` for them and says so in the OpenAPI description: a structured-output DEFINITION
 * has neither a duration nor a cost of its own, and inventing an ordering would be a lie that
 * looked like data.
 */
export const StructuredOutputListQuerySchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(STRUCTURED_OUTPUT_LIMITS.nameMaxLength).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(0).max(1_000).default(100),
  sortOrder: z.enum(["ASC", "DESC"]).default("DESC"),
  sortBy: z.enum(["createdAt", "duration", "cost"]).default("createdAt"),
  createdAtGt: z.string().datetime().optional(),
  createdAtLt: z.string().datetime().optional(),
  createdAtGe: z.string().datetime().optional(),
  createdAtLe: z.string().datetime().optional(),
  updatedAtGt: z.string().datetime().optional(),
  updatedAtLt: z.string().datetime().optional(),
  updatedAtGe: z.string().datetime().optional(),
  updatedAtLe: z.string().datetime().optional(),
}).strict();

export type StructuredOutputListQuery = z.infer<typeof StructuredOutputListQuerySchema>;

/**
 * `?schemaOverride=`.
 *
 * Only the exact string `true` enables a top-level schema type change; every other value,
 * including `1`, `TRUE` and `yes`, leaves the protection in place. That is the reference
 * platform's documented behaviour ("Other values do not enable schema type changes") and it is
 * implemented literally, because a loose truthiness test here would silently allow the exact
 * destructive change the parameter exists to gate.
 */
export function schemaOverrideRequested(raw: unknown): boolean {
  return raw === "true";
}

/* ------------------------------------------------------------------------------------- */
/* Assistant artifact plan                                                                 */
/* ------------------------------------------------------------------------------------- */

/** An Assistant may run at most this many structured outputs, saved and inline together. */
export const MAX_ARTIFACT_PLAN_OUTPUTS = 50;

/**
 * `assistant.artifactPlan`, the Assistant-side view of structured-output attachment.
 *
 * `structuredOutputIds` references saved definitions; `structuredOutputs` carries inline ones
 * that belong to this Assistant alone. Both are versioned with the Assistant, so publishing is
 * what makes a change take effect on calls -- and a Call that has already been admitted keeps
 * running the plan it was admitted with.
 */
export const ArtifactPlanPatchSchema = z.object({
  structuredOutputIds: z.array(z.string().trim().min(1).max(100)).max(MAX_ARTIFACT_PLAN_OUTPUTS).optional(),
  structuredOutputs: z.array(InlineStructuredOutputSchema).max(MAX_ARTIFACT_PLAN_OUTPUTS).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "artifactPlan must contain at least one field.",
});

export type ArtifactPlanPatchInput = z.infer<typeof ArtifactPlanPatchSchema>;

/**
 * Hold every inline definition to the same bar a saved one meets.
 *
 * An inline output is executed by the same worker, through the same executor, so an inline
 * definition that the worker could not run must be refused at exactly the same place -- not
 * discovered after a call, when the only evidence is a failed extraction.
 */
export function assertInlineArtifactPlanExecutable(outputs: readonly InlineStructuredOutputInput[]): void {
  const names = new Set<string>();
  outputs.forEach((output, index) => {
    assertDefinitionExecutable(inlineToDefinition(output), `artifactPlan.structuredOutputs[${index}]`);
    if (names.has(output.name)) {
      // Results are keyed by name for inline outputs, so two with one name would overwrite
      // each other on the Call artifact and only one would survive.
      throw Errors.validation({
        [`artifactPlan.structuredOutputs[${index}].name`]:
          `Two inline structured outputs are both named '${output.name}'. Inline results are keyed by name, so each must be unique.`,
      });
    }
    names.add(output.name);
  });
}
