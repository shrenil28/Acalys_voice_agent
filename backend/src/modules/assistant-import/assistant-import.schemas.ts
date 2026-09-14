import { z } from "zod";

/**
 * The Vapi import request bodies.
 *
 * `source` is deliberately `unknown`: the preview must always succeed with a report, so anything
 * wrong with the pasted Assistant -- a wrong type, an unknown field, a nesting bomb -- is reported
 * by the converter, never refused here. Only the envelope itself is validated, and the global body
 * limit bounds its size.
 */
const SourceSchema = z.unknown().refine((value) => value !== undefined, { message: "source is required." });

export const VapiImportPreviewSchema = z.object({
  source: SourceSchema,
}).strict();

export const VapiImportApplySchema = z.object({
  source: SourceSchema,
  /**
   * Every acknowledgeable omission the preview reported, by path. Apply requires exactly that set:
   * a missing path is an omission nobody accepted, and an extra one is a stale acknowledgement
   * that could hide a changed source.
   */
  acknowledgedOmissions: z.array(z.string().max(1_000)).max(20_000).default([]),
}).strict();

export type VapiImportApplyInput = z.infer<typeof VapiImportApplySchema>;
