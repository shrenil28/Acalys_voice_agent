import { z } from "zod";
import { ToolApiTypeSchema, ToolDocumentSchema } from "./tool.schemas.js";

function findForbiddenNestedId(value: unknown, path: (string | number)[] = []): (string | number)[] | undefined {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findForbiddenNestedId(value[index], [...path, index]);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "id") return [...path, key];
    const found = findForbiddenNestedId(child, [...path, key]);
    if (found) return found;
  }
  return undefined;
}

export const ToolVersionDocumentSchema = ToolDocumentSchema.superRefine((document, ctx) => {
  const idPath = findForbiddenNestedId(document);
  if (idPath) {
    ctx.addIssue({ code: "custom", path: idPath, message: "Historical tool snapshots must not contain editor-owned nested ids." });
  }
  if (document.fn.credential !== "none") {
    ctx.addIssue({ code: "custom", path: ["fn", "credential"], message: "Credential references are stored outside the tool document snapshot." });
  }
  if (document.fn.headers.length !== 0) {
    ctx.addIssue({ code: "custom", path: ["fn", "headers"], message: "Header secret values are stored in encrypted version-header rows, not version JSON." });
  }
});

export const ToolVersionHeaderSnapshotSchema = z.object({
  name: z.string().max(512),
  encryptedValueHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export const ToolVersionSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string().max(120),
  apiType: ToolApiTypeSchema,
  description: z.string().max(1000),
  async: z.boolean(),
  strict: z.boolean(),
  credentialId: z.string().trim().min(1).max(100).nullable(),
  document: ToolVersionDocumentSchema,
  headers: z.array(ToolVersionHeaderSnapshotSchema).max(100),
}).strict();

/** Quick Publish may omit metadata; the server assigns a useful default. */
export const PublishToolVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4000).optional(),
}).strict();

export const PatchToolVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });

export type ToolVersionSnapshot = z.infer<typeof ToolVersionSnapshotSchema>;
export type PublishToolVersionInput = z.infer<typeof PublishToolVersionSchema>;
export type PatchToolVersionInput = z.infer<typeof PatchToolVersionSchema>;
