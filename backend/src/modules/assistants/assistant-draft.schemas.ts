import { z } from "zod";
import { PublicCreateAssistantSchema } from "./public-assistant.schemas.js";

export const AssistantDraftVersionLabelSchema = z.string().trim().regex(
  /^v[1-9]\d*$/,
  "baseVersion must be a numbered published Assistant version such as v3.",
).max(64);

/**
 * Current Vapi's CreateAssistantDraftDTO is Assistant configuration plus an optional
 * baseVersion. Workspace-only Acalys fields (folderId/version) are intentionally not draft
 * configuration: folder placement is shared metadata and version labels are server-owned.
 */
export const CreatePublicAssistantDraftSchema = PublicCreateAssistantSchema
  .omit({ folderId: true, version: true })
  .extend({
    baseVersion: AssistantDraftVersionLabelSchema.optional(),
  })
  .strict();

export type CreatePublicAssistantDraftInput = z.infer<typeof CreatePublicAssistantDraftSchema>;
