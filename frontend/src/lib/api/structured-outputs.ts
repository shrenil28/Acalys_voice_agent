import { api } from "@/lib/api/client";
import type { StructuredOutputDraft } from "@/types/acalys-structured-output";

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.

/**
 * The Structured Output resource, as the dashboard consumes it.
 *
 * These names mirror the public contract exactly rather than being renamed into something
 * browser-flavoured: the dashboard is one client of the platform, and a second vocabulary here
 * would be a second thing to keep in step with the API.
 *
 * The drawer's own controls are NOT this shape -- it collects a "result format" and three
 * condition fields, which is a friendlier way to say the same thing. The two mappings at the
 * bottom of this file are the only place that translation happens, so the form and the wire
 * can each stay what they should be.
 */

export type StructuredOutputType = "ai" | "regex";

export type StructuredOutputCondition =
  | { type: "minMessages"; count: number }
  | { type: "minCallDuration"; seconds: number }
  | { type: "endedReason"; operator: "oneOf" | "notOneOf"; values: string[] };

export type StructuredOutputModel = {
  provider: "openai" | "anthropic" | "anthropic-bedrock" | "google" | "custom-llm";
  /** Omitted means the deployment's default model for that provider, resolved at execution. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  messages?: { role: "system" | "user" | "assistant" | "tool" | "function"; content: string | null }[];
};

export type StructuredOutputSchema = {
  type?: string;
  description?: string;
  properties?: Record<string, unknown>;
  items?: Record<string, unknown>;
  [keyword: string]: unknown;
};

export type StructuredOutput = {
  id: string;
  orgId: string;
  createdAt: string;
  updatedAt: string;
  name: string;
  description?: string;
  type: StructuredOutputType;
  schema: StructuredOutputSchema;
  regex?: string;
  model?: StructuredOutputModel;
  compliancePlan?: { forceStoreOnHipaaEnabled?: boolean };
  conditions: StructuredOutputCondition[];
  /** The caller's own effective attachment, draft included. */
  assistantIds: string[];
  /** The shared selection every other client sees. */
  publishedAssistantIds: string[];
  hasUnpublishedAssistantChanges: boolean;
  revision: number;
};

export type StructuredOutputPage = {
  results: StructuredOutput[];
  metadata: {
    itemsPerPage: number;
    totalItems: number;
    currentPage: number;
    totalPages: number;
    hasNextPage: boolean;
    sortOrder: "ASC" | "DESC";
  };
};

export type StructuredOutputWrite = {
  name: string;
  schema: StructuredOutputSchema;
  description?: string;
  type?: StructuredOutputType;
  regex?: string;
  model?: StructuredOutputModel | null;
  compliancePlan?: { forceStoreOnHipaaEnabled?: boolean };
  conditions?: StructuredOutputCondition[] | null;
  assistantIds?: string[];
};

export function listStructuredOutputs(limit = 100): Promise<StructuredOutputPage> {
  return api.get<StructuredOutputPage>(`/structured-outputs?limit=${limit}`);
}

export function createStructuredOutput(body: StructuredOutputWrite): Promise<StructuredOutput> {
  return api.post<StructuredOutput>("/structured-outputs", body);
}

/**
 * Update a definition.
 *
 * `schemaOverride` is sent only when the caller has confirmed a top-level type change. The
 * server refuses that change without it, which is what stops an edit silently invalidating the
 * shape of every result already extracted.
 */
export function updateStructuredOutput(
  id: string,
  body: StructuredOutputWrite,
  options: { schemaOverride?: boolean } = {},
): Promise<StructuredOutput> {
  const query = options.schemaOverride ? "?schemaOverride=true" : "";
  return api.patch<StructuredOutput>(`/structured-outputs/${id}${query}`, body);
}

/**
 * Preview a definition against one historical call.
 *
 * Runs the real extractor over the real call, and updates nothing. The response is keyed by
 * structured output id (or `inline:<name>` for an unsaved definition), with `skipped` beside it
 * when conditions gated the run -- the reference platform's shape, kept as-is.
 */
export function previewStructuredOutput(body: {
  callId: string;
  structuredOutputId?: string;
  structuredOutput?: StructuredOutputWrite;
}): Promise<Record<string, unknown>> {
  return api.post<Record<string, unknown>>("/structured-outputs/run", {
    previewEnabled: true,
    callIds: [body.callId],
    ...(body.structuredOutputId ? { structuredOutputId: body.structuredOutputId } : {}),
    ...(body.structuredOutput ? { structuredOutput: toTransientDefinition(body.structuredOutput) } : {}),
  });
}

/**
 * A drawer draft as a TRANSIENT definition.
 *
 * Attachment and a null model are meaningless for a definition that is never saved, and the
 * API refuses fields it would have to ignore -- so they are dropped rather than sent.
 */
function toTransientDefinition(write: StructuredOutputWrite): Record<string, unknown> {
  const transient: Record<string, unknown> = { ...write };
  delete transient.assistantIds;
  // A null model means "use the managed default", which is what omitting it already says.
  if (!transient.model) delete transient.model;
  return transient;
}

export function deleteStructuredOutput(id: string): Promise<void> {
  return api.delete(`/structured-outputs/${id}`);
}

/* ------------------------------------------------------------------------------------- */
/* The drawer's shape <-> the wire's shape                                                 */
/* ------------------------------------------------------------------------------------- */

/** The result-format ids the drawer offers, and the JSON Schema each one means. */
const FORMAT_TO_SCHEMA: Record<string, (description: string) => StructuredOutputSchema> = {
  boolean: (description) => ({ type: "boolean", ...(description ? { description } : {}) }),
  string: (description) => ({ type: "string", ...(description ? { description } : {}) }),
  number: (description) => ({ type: "number", ...(description ? { description } : {}) }),
  integer: (description) => ({ type: "integer", ...(description ? { description } : {}) }),
  /**
   * A list. The drawer has no per-item type control, and `items` is required for an array
   * schema to mean anything, so the items are strings -- which is what "list of values" reads
   * as, and what the drawer's own example output shows.
   */
  array: (description) => ({ type: "array", items: { type: "string" }, ...(description ? { description } : {}) }),
  /**
   * Multiple fields. The drawer describes the fields in prose rather than declaring them, so
   * the schema stays open and the description carries the instruction. A future visual schema
   * builder replaces this branch without changing the wire contract.
   */
  object: (description) => ({ type: "object", properties: {}, ...(description ? { description } : {}) }),
};

export const ENDED_REASON_CONDITION_LABELS = {
  none: "No condition",
  oneOf: "Is one of",
  notOneOf: "Is not one of",
} as const;

/** A whole number from a free-text field, or undefined when it is blank or not a number. */
function parsePositiveNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The provider a drawer label selects, or null for "use the default". */
export function providerForLabel(label: string): StructuredOutputModel["provider"] | null {
  const normalized = label.toLowerCase();
  if (normalized.includes("default")) return null;
  if (normalized.includes("bedrock")) return "anthropic-bedrock";
  if (normalized.includes("anthropic")) return "anthropic";
  if (normalized.includes("google")) return "google";
  if (normalized.includes("openai")) return "openai";
  // Anything else the dropdown offers is a provider this deployment routes through a custom
  // endpoint. It is sent as-is and refused by the server if it cannot be executed, rather than
  // being silently mapped onto a provider the customer did not choose.
  return "custom-llm";
}

export function labelForProvider(model: StructuredOutputModel | undefined, labels: readonly string[]): string {
  const fallback = labels[0] ?? "";
  if (!model) return fallback;
  const wanted = model.provider;
  const match = labels.find((label) => providerForLabel(label) === wanted && !label.toLowerCase().includes("default"));
  return match ?? fallback;
}

/**
 * The drawer's draft, as the API takes it.
 *
 * Every control the drawer shows reaches the server here. Anything it cannot express is simply
 * absent rather than defaulted, so an edit never overwrites configuration the drawer never
 * offered to change.
 */
export function draftToWrite(draft: StructuredOutputDraft): StructuredOutputWrite {
  const isRegex = draft.method === "regex";
  const buildSchema = FORMAT_TO_SCHEMA[draft.format] ?? FORMAT_TO_SCHEMA.string!;
  const schema = buildSchema(isRegex ? "" : draft.formatDescription.trim());

  const conditions: StructuredOutputCondition[] = [];
  const minMessages = parsePositiveNumber(draft.minMessages);
  if (minMessages !== undefined) conditions.push({ type: "minMessages", count: Math.round(minMessages) });
  const minDuration = parsePositiveNumber(draft.minDuration);
  if (minDuration !== undefined) conditions.push({ type: "minCallDuration", seconds: minDuration });
  if (draft.endedCondition !== ENDED_REASON_CONDITION_LABELS.none && draft.endedReasons.length > 0) {
    conditions.push({
      type: "endedReason",
      operator: draft.endedCondition === ENDED_REASON_CONDITION_LABELS.notOneOf ? "notOneOf" : "oneOf",
      values: draft.endedReasons,
    });
  }

  const provider = isRegex ? null : providerForLabel(draft.modelProvider);
  const temperature = parsePositiveNumber(draft.temperature);
  const maxTokens = parsePositiveNumber(draft.maxTokens);
  const model: StructuredOutputModel | null = provider
    ? {
      provider,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { maxTokens: Math.round(maxTokens) } : {}),
    }
    : null;

  return {
    name: draft.name.trim(),
    description: draft.description,
    type: isRegex ? "regex" : "ai",
    schema,
    ...(isRegex ? { regex: draft.regexPattern.trim() } : {}),
    model,
    compliancePlan: { forceStoreOnHipaaEnabled: draft.hipaaStorage },
    // Always sent, so clearing the last condition in the drawer actually clears the gate.
    conditions,
    assistantIds: draft.assistantIds,
  };
}

/** The inverse: a saved definition, as the drawer's controls. */
export function structuredOutputToDraft(
  output: StructuredOutput,
  providerLabels: readonly string[],
): StructuredOutputDraft {
  const minMessages = output.conditions.find((condition) => condition.type === "minMessages");
  const minDuration = output.conditions.find((condition) => condition.type === "minCallDuration");
  const endedReason = output.conditions.find((condition) => condition.type === "endedReason");

  return {
    name: output.name,
    description: output.description ?? "",
    method: output.type,
    format: typeof output.schema.type === "string" ? output.schema.type : "string",
    formatDescription: typeof output.schema.description === "string" ? output.schema.description : "",
    regexPattern: output.regex ?? "",
    assistantIds: [...output.assistantIds],
    minMessages: minMessages && minMessages.type === "minMessages" ? String(minMessages.count) : "",
    minDuration: minDuration && minDuration.type === "minCallDuration" ? String(minDuration.seconds) : "",
    endedCondition: endedReason && endedReason.type === "endedReason"
      ? (endedReason.operator === "notOneOf"
        ? ENDED_REASON_CONDITION_LABELS.notOneOf
        : ENDED_REASON_CONDITION_LABELS.oneOf)
      : ENDED_REASON_CONDITION_LABELS.none,
    endedReasons: endedReason && endedReason.type === "endedReason" ? [...endedReason.values] : [],
    modelProvider: labelForProvider(output.model, providerLabels),
    temperature: output.model?.temperature === undefined ? "" : String(output.model.temperature),
    maxTokens: output.model?.maxTokens === undefined ? "" : String(output.model.maxTokens),
    hipaaStorage: output.compliancePlan?.forceStoreOnHipaaEnabled ?? false,
  };
}
