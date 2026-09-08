import type { StructuralChange } from "../../common/versioning/structural-diff.js";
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
  /** The published snapshot's content hash, recorded as Call provenance at admission. */
  snapshotHash: string;
  name: string;
  description: string;
  apiType: ToolApiType;
  async: boolean;
  strict: boolean;
  credentialId: string | null;
  document: ToolDocument;
};

/** One structural change between two Tool configurations. Header values are never included. */
export type ToolConfigurationChange = StructuralChange;

export type ToolVersionComparison = {
  baseVersion: ToolVersionSummary;
  targetVersion: ToolVersionSummary;
  changes: ToolConfigurationChange[];
};

/**
 * Review of the caller's own draft against the current published version.
 *
 * `baseVersion` is null before the first publication, in which case every field of the pending
 * first version is reported as an addition rather than as "no changes".
 */
export type ToolDraftDiff = {
  baseVersion: ToolVersionSummary | null;
  /** The caller's effective revision. Reuse as `If-Match` when publishing what was reviewed. */
  effectiveRevision: number;
  hasDraft: boolean;
  changes: ToolConfigurationChange[];
};
