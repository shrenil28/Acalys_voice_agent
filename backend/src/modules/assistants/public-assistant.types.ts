import type { ModelConfig } from "../../common/db/schema.js";
import type { AssistantEntity } from "./assistant.types.js";

export type PublicAssistantToolRef = {
  toolId: string;
  version?: string;
};

export type PublicAssistantModel = ModelConfig & {
  /** Legacy compatibility list. All listed tools are also represented in toolRefs. */
  toolIds: string[];
  /** Omitting version means Latest; a version label such as v3 pins that immutable Tool version. */
  toolRefs: PublicAssistantToolRef[];
};

export type PublicAssistantEntity = Omit<AssistantEntity, "model"> & {
  /** Current published version label. Null until the Assistant has a published version. */
  latestVersion: string | null;
  model: PublicAssistantModel;
};
