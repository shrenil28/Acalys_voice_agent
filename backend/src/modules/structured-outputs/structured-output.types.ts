import type { ExtractionModel, StructuredOutputCondition } from "./structured-output.schemas.js";

/**
 * The Structured Output resource as the public API returns it.
 *
 * Field-for-field compatible with the reference platform, so a client written against its SDK
 * deserialises this unchanged. Optional fields are OMITTED rather than sent as null, matching
 * the reference responses.
 */
export type StructuredOutputEntity = {
  id: string;
  orgId: string;
  createdAt: string;
  updatedAt: string;
  name: string;
  description?: string;
  type: "ai" | "regex";
  schema: Record<string, unknown>;
  regex?: string;
  model?: ExtractionModel;
  compliancePlan?: { forceStoreOnHipaaEnabled?: boolean };
  conditions: StructuredOutputCondition[];
  /** Assistants this output runs for. The other view of `artifactPlan.structuredOutputIds`. */
  assistantIds: string[];
};

/**
 * The dashboard's view: the resource, plus what the editor needs to be truthful about drafts.
 *
 * `assistantIds` above is the caller's EFFECTIVE selection -- their own unpublished draft where
 * they have one. `publishedAssistantIds` is the shared state every other client sees. The two
 * differing is exactly the "attached, pending publish" case, and the dashboard renders it
 * rather than claiming an attachment that no Call would honour yet.
 */
export type DashboardStructuredOutputEntity = StructuredOutputEntity & {
  publishedAssistantIds: string[];
  /** Server-computed so the UI never has to diff two arrays to find out. */
  hasUnpublishedAssistantChanges: boolean;
  /** Optimistic concurrency for the editor, surfaced as an ETag. */
  revision: number;
};

export type StructuredOutputWithRevision = {
  entity: StructuredOutputEntity;
  revision: number;
};

/** The reference platform's list envelope. */
export type StructuredOutputPage<T> = {
  results: T[];
  metadata: {
    itemsPerPage: number;
    totalItems: number;
    currentPage: number;
    totalPages: number;
    hasNextPage: boolean;
    sortOrder: "ASC" | "DESC";
  };
};
