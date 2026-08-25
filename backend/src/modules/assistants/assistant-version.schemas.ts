import { z } from "zod";
import { RuntimeServerSnapshotSchema } from "./runtime-server.schemas.js";
import {
  AdvancedConfigSchema,
  AnalysisConfigSchema,
  FileBindingSchema,
  ModelConfigSchema,
  ToolConfigSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
} from "./assistant.schemas.js";

export const AssistantReusableToolSnapshotSchema = z.object({
  toolId: z.string().trim().min(1).max(160),
  versionMode: z.enum(["latest", "pinned"]),
  toolVersionId: z.string().trim().min(1).max(160).nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.versionMode === "latest" && value.toolVersionId !== null) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Latest bindings cannot carry a pinned Tool version id." });
  }
  if (value.versionMode === "pinned" && value.toolVersionId === null) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Pinned bindings require a Tool version id." });
  }
});

const AssistantVersionSnapshotBaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  transcriber: TranscriberConfigSchema,
  model: ModelConfigSchema,
  voice: VoiceConfigSchema,
  tools: z.array(ToolConfigSchema.omit({ id: true })).max(100),
  analysis: AnalysisConfigSchema,
  /**
   * Historical snapshots published before the Runtime Server model existed carry the
   * destination here as `advanced.serverUrl`. Immutable snapshots are never rewritten, so
   * the schema must keep accepting that key or every pre-migration version would become
   * unreadable, undiffable and unrestorable. It is accepted and ignored: the current
   * destination is read from `runtimeServer`, and the legacy value is upcast on read.
   */
  advanced: AdvancedConfigSchema.omit({ serverUrlSecret: true })
    .extend({ serverUrl: z.string().max(2_048).optional() }),
  /**
   * The Runtime Server configuration frozen at publish, plus the credential IDENTITY that
   * was attached. The credential's secret is never copied here: the runtime resolves it
   * live so rotation and revocation stay enforceable for a Call pinned to this version.
   *
   * Optional because snapshots published before this model existed do not carry it, and an
   * immutable snapshot is never rewritten. Absent means "upcast from advanced.serverUrl",
   * which is what keeps every historical version readable, diffable and restorable.
   */
  runtimeServer: RuntimeServerSnapshotSchema.optional(),
  files: z.array(FileBindingSchema).max(500),
});

export const AssistantVersionSnapshotV1Schema = AssistantVersionSnapshotBaseSchema.extend({
  schemaVersion: z.literal(1),
}).strict();

export const AssistantVersionSnapshotV2Schema = AssistantVersionSnapshotBaseSchema.extend({
  schemaVersion: z.literal(2),
  reusableTools: z.array(AssistantReusableToolSnapshotSchema).max(100),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.reusableTools.forEach((binding, index) => {
    if (seen.has(binding.toolId)) {
      ctx.addIssue({ code: "custom", path: ["reusableTools", index, "toolId"], message: "A Tool may be attached only once per Assistant version." });
    }
    seen.add(binding.toolId);
  });
});

/**
 * V1 predates reusable first-class Tool bindings. Restoring a V1 snapshot therefore preserves
 * the Assistant's current reusable Tool selections instead of interpreting absence as "detach all".
 * V2 snapshots version those selections explicitly.
 */
export const AssistantVersionSnapshotSchema = z.discriminatedUnion("schemaVersion", [
  AssistantVersionSnapshotV1Schema,
  AssistantVersionSnapshotV2Schema,
]);

export const CreateAssistantVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
}).strict();

export const PatchAssistantVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "At least one field must be provided.",
});

/**
 * Metadata collected by the normal Dashboard Publish flow. An empty object is intentionally
 * valid: it represents Vapi-style Quick Publish and lets the server apply its stable defaults.
 */
export const PublishAssistantDraftSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
  reviewToken: z.string().min(1).max(1_024).optional(),
}).strict();

export type AssistantReusableToolSnapshot = z.infer<typeof AssistantReusableToolSnapshotSchema>;
export type AssistantVersionSnapshot = z.infer<typeof AssistantVersionSnapshotSchema>;
export type CreateAssistantVersionInput = z.infer<typeof CreateAssistantVersionSchema>;
export type PatchAssistantVersionInput = z.infer<typeof PatchAssistantVersionSchema>;
export type PublishAssistantDraftInput = z.infer<typeof PublishAssistantDraftSchema>;
