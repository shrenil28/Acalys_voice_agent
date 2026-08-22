import { z } from "zod";

export const AssistantToolVersionModeSchema = z.enum(["latest", "pinned"]);

export const AssistantToolBindingInputSchema = z.object({
  toolId: z.string().trim().min(1).max(160),
  versionMode: AssistantToolVersionModeSchema.default("latest"),
  toolVersionId: z.string().trim().min(1).max(160).nullable().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.versionMode === "latest" && value.toolVersionId != null) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Latest bindings must not pin a toolVersionId." });
  }
  if (value.versionMode === "pinned" && !value.toolVersionId) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Pinned bindings require toolVersionId." });
  }
});

export const ReplaceAssistantToolBindingsSchema = z.object({
  bindings: z.array(AssistantToolBindingInputSchema).max(100),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.bindings.forEach((binding, index) => {
    if (seen.has(binding.toolId)) {
      ctx.addIssue({ code: "custom", path: ["bindings", index, "toolId"], message: "A tool can be attached only once to an assistant." });
    }
    seen.add(binding.toolId);
  });
});

export type AssistantToolBindingInput = z.infer<typeof AssistantToolBindingInputSchema>;
export type ReplaceAssistantToolBindingsInput = z.infer<typeof ReplaceAssistantToolBindingsSchema>;
