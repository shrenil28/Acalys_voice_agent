import { z } from "zod";
import { ApiError } from "../../common/errors/api-error.js";
import {
  InlineStructuredOutputSchema,
  STRUCTURED_OUTPUT_LIMITS,
} from "./structured-output.schemas.js";

/**
 * `POST /structured-output/run`.
 *
 * One endpoint, two genuinely different operations, which is why the request shape gates them
 * against each other rather than trusting a caller to combine them sensibly:
 *
 *   previewEnabled: true    exactly one Call, executed now, answered now, NOTHING persisted
 *   previewEnabled: false   up to 100 Calls, executed in the background, artifacts updated
 *
 * The definition is either a saved one by id, or a transient one supplied inline. Exactly one,
 * because "which definition ran" must have a single answer.
 */
export const StructuredOutputRunSchema = z.object({
  /** Defaults to false, matching the reference platform: a run WRITES unless asked not to. */
  previewEnabled: z.boolean().default(false),
  structuredOutputId: z.string().trim().min(1).max(100).optional(),
  structuredOutput: InlineStructuredOutputSchema.optional(),
  callIds: z.array(z.string().trim().min(1).max(100)).min(1).max(STRUCTURED_OUTPUT_LIMITS.maxRunCallIds),
}).strict().superRefine((value, ctx) => {
  const hasSaved = value.structuredOutputId !== undefined;
  const hasTransient = value.structuredOutput !== undefined;
  if (hasSaved === hasTransient) {
    ctx.addIssue({
      code: "custom",
      path: ["structuredOutputId"],
      message: "Provide exactly one of structuredOutputId or structuredOutput.",
    });
  }
  if (value.previewEnabled && value.callIds.length !== 1) {
    ctx.addIssue({
      code: "custom",
      path: ["callIds"],
      message: "A preview runs against exactly one call.",
    });
  }
  // Deduplicated so a caller cannot ask for the same Call a hundred times and be charged for
  // a hundred extractions of one conversation.
  if (new Set(value.callIds).size !== value.callIds.length) {
    ctx.addIssue({ code: "custom", path: ["callIds"], message: "callIds must not repeat a call." });
  }
});

export type StructuredOutputRunInput = z.infer<typeof StructuredOutputRunSchema>;

/**
 * The preview response.
 *
 * Shaped exactly as the reference platform's: results keyed by structured-output id at the top
 * level, with a `skipped` map beside them. Unusual, but it is the contract a client written
 * against their SDK deserialises, so Acalys does not improve on it.
 */
export type StructuredOutputPreviewResponse = Record<string, unknown> & {
  skipped?: Record<string, { name: string; unmetCondition: unknown }>;
};

/** The non-preview response: work accepted, not results. */
export type StructuredOutputRerunResponse = {
  message: string;
  /** The id of the batch doing the work, so a caller can correlate it in their own logs. */
  rerunId: string;
  /** Acalys-native: how many runs were actually scheduled. */
  scheduledRunCount: number;
};

/** Refuse a preview of a Call that produced nothing to extract from, with a stated reason. */
export function previewUnavailable(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new ApiError(422, code, message, details);
}
