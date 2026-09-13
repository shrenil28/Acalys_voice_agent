import type { RuntimeServerConfigView } from "./runtime-server.schemas.js";
import type {
  AdvancedConfigStored,
  AnalysisConfig,
  ModelConfig,
  TranscriberConfig,
  VoiceConfig,
} from "../../common/db/schema.js";

export type AssistantTool = {
  id: string;
  type: "endCall" | "transferCall" | "dtmf" | "function" | "ghl" | "make";
  name: string;
  description: string;
  enabled: boolean;
  functionName?: string;
  destNumber?: string;
  parameters?: Record<string, unknown>;
};

export type AssistantEntity = {
  id: string;
  name: string;
  version: string;
  orgId: string;
  folderId?: string | null;
  createdAt: string;
  updatedAt: string;
  transcriber: TranscriberConfig;
  model: ModelConfig;
  voice: VoiceConfig;
  tools: AssistantTool[];
  analysis: AnalysisConfig;
  advanced: AdvancedConfigStored & { serverUrlSecret: string };
  /**
   * Assistant-level destination for PLATFORM webhook events; empty inherits the
   * organization default. Current configuration, so it is never taken from a draft and is
   * not part of the versioned snapshot -- unlike advanced.serverUrl.
   */
  platformWebhookUrl: string;
  /** Effective Runtime Server configuration; header values are always presented empty. */
  runtimeServer: RuntimeServerConfigView;
  files: { id: string; name: string; size: string }[];
  /**
   * What this Assistant extracts after each of its calls.
   *
   * Saved definitions by id, plus inline definitions that belong to this Assistant alone.
   * Draft-aware for a dashboard caller, shared live state for an API key -- the same rule the
   * rest of the entity follows.
   */
  artifactPlan: {
    structuredOutputIds: string[];
    structuredOutputs: Record<string, unknown>[];
  };
};

export type AssistantWithRevision = {
  entity: AssistantEntity;
  revision: number;
};
