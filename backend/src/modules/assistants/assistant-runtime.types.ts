import type { ToolRuntimeVersion } from "../tools/tool-version.types.js";
import type { AssistantVersionSnapshot } from "./assistant-version.schemas.js";

export type AssistantRuntimeWarning = {
  code:
    | "LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED"
    | "LEGACY_CALL_RUNTIME_REHYDRATED"
    /** Admitted against an organization provider credential no provider has confirmed. */
    | "PROVIDER_CREDENTIAL_UNVERIFIED";
  message: string;
};

export type AssistantRuntimeTool = ToolRuntimeVersion & {
  versionMode: "latest" | "pinned";
  /** Null for Latest; immutable Tool version id requested by the Assistant snapshot when pinned. */
  pinnedVersionId: string | null;
};

/**
 * Internal call/runtime configuration. It deliberately contains operational secret material and
 * executable Tool headers, so it must never be serialized by a dashboard/public HTTP controller,
 * audit event, outbox payload, or log statement.
 */
export type AssistantRuntimeConfiguration = {
  orgId: string;
  assistantId: string;
  assistantVersionId: string;
  assistantVersion: string;
  assistantVersionNumber: number;
  selectedBy: "current" | "explicit";
  publishedAt: string;
  snapshot: AssistantVersionSnapshot;
  reusableTools: AssistantRuntimeTool[];
  operational: {
    serverUrlSecret: string;
  };
  warnings: AssistantRuntimeWarning[];
};
