import type { ToolVersionSnapshot } from "./tool-version.schemas.js";
import type { ToolApiType, ToolDocument } from "./tool.schemas.js";

export type ToolVersionSummary = {
  id: string;
  toolId: string;
  versionNumber: number;
  label: string;
  name: string;
  description: string;
  sourceRevision: number;
  snapshotHash: string;
  publishedAt: string;
  current: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ToolVersionDetail = ToolVersionSummary & {
  snapshotSchemaVersion: number;
  /** Secret-free snapshot. Header values are deliberately absent. */
  snapshot: ToolVersionSnapshot;
};

/**
 * Internal-only executable Tool version resolved for a call/runtime session. Unlike the public
 * version DTO, `document.fn.headers` contains plaintext header values after authenticated
 * decryption. Never expose this type from an HTTP controller or persist it in logs/events.
 */
export type ToolRuntimeVersion = {
  toolId: string;
  versionId: string;
  versionNumber: number;
  versionLabel: string;
  name: string;
  description: string;
  apiType: ToolApiType;
  async: boolean;
  strict: boolean;
  credentialId: string | null;
  document: ToolDocument;
};
