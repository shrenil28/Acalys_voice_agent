import { VariableExtractionPlanSchema } from "../squads/squad.schemas.js";
import type { RuntimeConversationMessage } from "./runtime-adapters.js";

/**
 * Pulling structured values out of the conversation when control passes to another member.
 *
 * Three separate mechanisms put variables in front of a destination, and they are deliberately
 * not merged into one:
 *
 *   handoff arguments   the model fills them in on the SAME call it requests the handoff
 *   extraction          a DEDICATED model round trip against the transcript (this file)
 *   templates           deterministic substitution of what the call already holds
 *
 * Collapsing them would change latency and failure behaviour. Extraction costs an extra model
 * call and can fail; the other two cannot.
 */

/** A field the plan asks for, flattened from the stored contract. */
export type ExtractionField = {
  name: string;
  type: "string" | "number" | "boolean";
  description: string;
  required: boolean;
  enumValues?: string[];
};

export type ExtractionRequest = {
  fields: readonly ExtractionField[];
  /**
   * The FULL canonical conversation, not the history the destination is about to receive.
   *
   * These are different transformations and must stay different. A member may hand off with a
   * context plan that deliberately withholds its own turns from the next member -- the mode
   * that exists for a member which handled a card number. Extraction still reads the whole
   * transcript, because what it produces is a small set of named values the author asked for,
   * not the transcript itself.
   */
  transcript: readonly RuntimeConversationMessage[];
  signal: AbortSignal;
};

export type ExtractionOutcome =
  | { outcome: "extracted"; values: Record<string, unknown> }
  | { outcome: "failed"; reason: ExtractionFailure };

/** Low cardinality on purpose: these become a metric label. */
export type ExtractionFailure =
  | "provider_timeout"
  | "provider_rate_limited"
  | "provider_unavailable"
  | "provider_error"
  | "malformed_output"
  | "non_object_output"
  | "schema_validation_failed"
  | "cancelled";

/** The provider boundary. Everything above it is Acalys policy; below it is one vendor. */
export interface StructuredVariableExtractor {
  extract(request: ExtractionRequest): Promise<ExtractionOutcome>;
}

/** Bounded so one handoff cannot build an unbounded structured-output request. */
const MAX_TRANSCRIPT_MESSAGES = 400;
const MAX_MESSAGE_CHARACTERS = 8_000;
const MAX_VALUE_CHARACTERS = 8_000;
const POLLUTING = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Reads the stored plan.
 *
 * Returns null when nothing was asked for. An empty plan is a no-op that must not reach a
 * provider: paying for a model call to extract zero fields is pure cost, and a failure from it
 * would be a failure nobody requested.
 */
export function readExtractionPlan(plan: unknown): ExtractionField[] | null {
  const parsed = VariableExtractionPlanSchema.safeParse(plan ?? {});
  // A stored plan that no longer parses is corrupt history, not a reason to fail a handoff.
  if (!parsed.success) return null;
  if (parsed.data.fields.length === 0) return null;
  return parsed.data.fields.map((field) => ({
    name: field.name,
    type: field.type,
    description: field.description,
    required: field.required,
    ...(field.enumValues ? { enumValues: field.enumValues } : {}),
  }));
}

/**
 * The transcript snapshot one extraction reads.
 *
 * Taken at the handoff point and bounded, so a long call cannot build an unbounded request and
 * concurrent runtime work cannot race messages into it.
 */
export function transcriptSnapshot(
  messages: readonly RuntimeConversationMessage[],
): RuntimeConversationMessage[] {
  return messages.slice(-MAX_TRANSCRIPT_MESSAGES).map((message) => ({
    ...message,
    content: message.content.length > MAX_MESSAGE_CHARACTERS
      ? message.content.slice(0, MAX_MESSAGE_CHARACTERS)
      : message.content,
  }));
}

/**
 * Validates what a provider returned, before any of it is merged.
 *
 * All or nothing. A half-merged result would leave the call holding some values the author
 * asked for and some it did not, with nothing recording which -- so an invalid result merges
 * nothing at all and the handoff carries on without it.
 */
export function validateExtraction(
  fields: readonly ExtractionField[],
  raw: unknown,
): { valid: true; values: Record<string, unknown> } | { valid: false; reason: ExtractionFailure } {
  // A whole-result null, array or primitive is not an extraction. A property-level null may be
  // legitimate, which is why this checks the container and the members separately.
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, reason: "non_object_output" };
  }

  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (POLLUTING.has(field.name)) return { valid: false, reason: "schema_validation_failed" };
    if (!Object.prototype.hasOwnProperty.call(raw, field.name)) {
      // Absent is fine unless the author said the value has to be there.
      if (field.required) return { valid: false, reason: "schema_validation_failed" };
      continue;
    }

    const value = (raw as Record<string, unknown>)[field.name];
    if (value === null) {
      if (field.required) return { valid: false, reason: "schema_validation_failed" };
      continue;
    }
    if (!matchesType(value, field)) return { valid: false, reason: "schema_validation_failed" };
    if (typeof value === "string" && value.length > MAX_VALUE_CHARACTERS) {
      return { valid: false, reason: "schema_validation_failed" };
    }
    values[field.name] = value;
  }
  return { valid: true, values };
}

function matchesType(value: unknown, field: ExtractionField): boolean {
  if (field.type === "number") return typeof value === "number" && Number.isFinite(value);
  if (field.type === "boolean") return typeof value === "boolean";
  if (typeof value !== "string") return false;
  // An enum the author declared is the whole set of answers they will accept.
  return !field.enumValues || field.enumValues.includes(value);
}

/**
 * Commits extracted values into the call's variable bag.
 *
 * A newly extracted value REPLACES an existing one of the same name: the later extraction is
 * the more recent answer, and a caller who corrects themselves should be believed the second
 * time. Returns a new bag rather than mutating, so a rejected result cannot leave a partial
 * write behind.
 */
export function mergeExtracted(
  variables: Record<string, unknown>,
  extracted: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...variables };
  for (const [name, value] of Object.entries(extracted)) {
    if (POLLUTING.has(name)) continue;
    merged[name] = value;
  }
  return merged;
}
