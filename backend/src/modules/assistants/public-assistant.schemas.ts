import { z } from "zod";
import {
  AdvancedConfigSchema,
  AnalysisConfigSchema,
  FileBindingSchema,
  ModelConfigSchema,
  ToolConfigSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
} from "./assistant.schemas.js";
import { RuntimeServerConfigPatchSchema } from "./runtime-server.schemas.js";
import { ArtifactPlanPatchSchema } from "../structured-outputs/structured-output.schemas.js";

const PublicToolIdSchema = z.string().trim().min(1).max(160);
const PublicToolVersionLabelSchema = z.string().trim().regex(/^v[1-9]\d*$/, "Tool version must be a numbered published label such as v3.").max(64);

export const PublicAssistantToolRefSchema = z.object({
  toolId: PublicToolIdSchema,
  version: PublicToolVersionLabelSchema.optional(),
}).strict();

const InternalModelPatchSchema = ModelConfigSchema.partial();
type InternalModelPatch = z.infer<typeof InternalModelPatchSchema>;

export const PublicAssistantModelPatchSchema = InternalModelPatchSchema.extend({
  toolIds: z.array(PublicToolIdSchema).max(100).optional(),
  toolRefs: z.array(PublicAssistantToolRefSchema).max(100).optional(),
}).strict().superRefine((value, ctx) => {
  if (Object.keys(value).length === 0) {
    ctx.addIssue({ code: "custom", message: "model must contain at least one field." });
  }
  const toolIds = value.toolIds ?? [];
  const toolRefs = value.toolRefs ?? [];
  const idsSeen = new Set<string>();
  const refsSeen = new Set<string>();

  toolIds.forEach((toolId, index) => {
    if (idsSeen.has(toolId)) {
      ctx.addIssue({
        code: "custom",
        path: ["toolIds", index],
        message: "A reusable Tool may appear only once in model.toolIds.",
      });
    }
    idsSeen.add(toolId);
  });

  toolRefs.forEach((ref, index) => {
    if (refsSeen.has(ref.toolId)) {
      ctx.addIssue({
        code: "custom",
        path: ["toolRefs", index, "toolId"],
        message: "A reusable Tool may appear only once in model.toolRefs.",
      });
    }
    refsSeen.add(ref.toolId);
  });

  const unique = new Set([...idsSeen, ...refsSeen]);
  if (unique.size > 100) {
    ctx.addIssue({
      code: "custom",
      path: ["toolRefs"],
      message: "An assistant may reference at most 100 unique reusable Tools.",
    });
  }
});

export const PublicCreateAssistantSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  version: z.string().trim().min(1).max(32).optional(),
  folderId: z.string().trim().min(1).max(100).nullable().optional(),
  transcriber: TranscriberConfigSchema.partial().optional(),
  model: PublicAssistantModelPatchSchema.optional(),
  voice: VoiceConfigSchema.partial().optional(),
  tools: z.array(ToolConfigSchema).max(100).optional(),
  analysis: AnalysisConfigSchema.partial().optional(),
  advanced: AdvancedConfigSchema.partial().optional(),
  /**
   * Runtime Server configuration is part of the Assistant resource on the public API too.
   * Exposing it on the dashboard path alone would make the same resource mean different
   * things depending on which client wrote it.
   */
  runtimeServer: RuntimeServerConfigPatchSchema.optional(),
  files: z.array(FileBindingSchema).max(500).optional(),
  /** `artifactPlan.structuredOutputIds` / `artifactPlan.structuredOutputs`, as the reference API takes them. */
  artifactPlan: ArtifactPlanPatchSchema.optional(),
}).strict();

export const PublicPatchAssistantSchema = PublicCreateAssistantSchema.refine(
  (value) => Object.keys(value).length > 0,
  { message: "At least one field must be provided." },
);

export type PublicAssistantToolRefInput = z.infer<typeof PublicAssistantToolRefSchema>;
export type PublicCreateAssistantInput = z.infer<typeof PublicCreateAssistantSchema>;
export type PublicPatchAssistantInput = z.infer<typeof PublicPatchAssistantSchema>;

export type PublicToolSelection = readonly PublicAssistantToolRefInput[];

export function splitPublicAssistantInput<T extends PublicCreateAssistantInput | PublicPatchAssistantInput>(input: T): {
  assistant: Omit<T, "model"> & { model?: InternalModelPatch };
  reusableTools?: PublicToolSelection;
} {
  const { model, ...rest } = input;
  if (!model) return { assistant: rest };

  const { toolIds, toolRefs, ...modelConfig } = model;
  const hasToolSelection = toolIds !== undefined || toolRefs !== undefined;
  let reusableTools: PublicAssistantToolRefInput[] | undefined;
  if (hasToolSelection) {
    const byToolId = new Map<string, PublicAssistantToolRefInput>();
    for (const toolId of toolIds ?? []) byToolId.set(toolId, { toolId });
    // toolRefs is the version-aware representation, so when both compatibility fields
    // mention the same Tool it intentionally overrides the legacy toolIds Latest form.
    for (const ref of toolRefs ?? []) byToolId.set(ref.toolId, { ...ref });
    reusableTools = [...byToolId.values()];
  }

  const hasModelConfig = Object.keys(modelConfig).length > 0;
  return {
    assistant: {
      ...rest,
      ...(hasModelConfig ? { model: modelConfig } : {}),
    } as Omit<T, "model"> & { model?: InternalModelPatch },
    ...(reusableTools !== undefined ? { reusableTools } : {}),
  };
}
