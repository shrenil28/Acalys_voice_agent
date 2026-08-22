import { z } from "zod";

/** Vapi-compatible published version labels used by call creation, e.g. `v3`. */
export const AssistantRuntimeVersionLabelSchema = z.string().trim().max(32).regex(/^v[1-9][0-9]*$/, {
  message: "assistantVersion must be a published version label such as v1 or v3.",
});

export const AssistantRuntimeResolveInputSchema = z.object({
  source: z.enum(["inbound", "outbound", "web"]),
  assistantVersion: AssistantRuntimeVersionLabelSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.source === "inbound" && value.assistantVersion !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["assistantVersion"],
      message: "Inbound calls always use the Assistant's current published version.",
    });
  }
});

export type AssistantRuntimeResolveInput = z.infer<typeof AssistantRuntimeResolveInputSchema>;
