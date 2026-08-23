import type { AssistantVersionSnapshot } from "./assistant-version.schemas.js";
import type { AssistantVersionChange, AssistantVersionDiffWarning } from "./assistant-version-diff.js";

export type AssistantVersionSummary = {
  id: string;
  assistantId: string;
  versionNumber: number;
  label: string;
  name: string;
  description: string;
  sourceRevision: number;
  snapshotHash: string;
  publishedAt: string | null;
  current: boolean;
  createdAt: string;
  updatedAt: string;
};

export type AssistantVersionDetail = AssistantVersionSummary & {
  snapshotSchemaVersion: number;
  snapshot: AssistantVersionSnapshot;
};

export type AssistantVersionDiff = {
  baseVersion: AssistantVersionSummary;
  targetVersion: AssistantVersionSummary;
  changes: AssistantVersionChange[];
  warnings: AssistantVersionDiffWarning[];
};

export type AssistantDraftDiff = {
  baseVersion: AssistantVersionSummary | null;
  effectiveRevision: number;
  hasDraft: boolean;
  reviewToken: string;
  changes: AssistantVersionChange[];
  warnings: AssistantVersionDiffWarning[];
};
