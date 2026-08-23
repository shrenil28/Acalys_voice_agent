import type { AssistantEntity } from "./assistant.types.js";
import type { PublicAssistantModel } from "./public-assistant.types.js";

export type PublicAssistantDraftEntity = {
  id: string;
  orgId: string;
  assistantId: string;
  baseVersion: string;
  createdBy: string | null;
  name: string;
  transcriber: AssistantEntity["transcriber"];
  model: PublicAssistantModel;
  voice: AssistantEntity["voice"];
  tools: AssistantEntity["tools"];
  analysis: AssistantEntity["analysis"];
  advanced: AssistantEntity["advanced"] & { serverUrlSecret: "" };
  files: AssistantEntity["files"];
  createdAt: string;
  updatedAt: string;
};
