import { api } from "./client";
import type { AcalysTool } from "@/types/acalys-tool";

/**
 * Tools, and which of them an Assistant uses.
 *
 * The Assistant editor's Tools tab previously listed a hardcoded catalogue and kept the
 * attachments in component state, so the tools on offer were not the organization's tools and
 * attaching one changed nothing the server would ever see.
 */

/** The fields the Assistant editor needs. The Tool resource carries considerably more. */
export type DashboardTool = {
  id: string;
  name: string;
  apiType: string;
  description: string;
  version: string;
  /** Null until the Tool has been published at least once. */
  latestVersion: string | null;
  draft: boolean;
};

export async function listTools(signal?: AbortSignal): Promise<Array<AcalysTool & { latestVersion: string | null }>> {
  return api.get<Array<AcalysTool & { latestVersion: string | null }>>("/tools", signal ? { signal } : {});
}

export type ToolWithRevision = { tool: AcalysTool; revision?: string };

export async function getTool(id: string, signal?: AbortSignal): Promise<ToolWithRevision> {
  const response = await api.getMeta<AcalysTool>(`/tools/${encodeURIComponent(id)}`, signal ? { signal } : {});
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

export async function createTool(
  name: string,
  apiType: string,
  idempotencyKey: string,
): Promise<ToolWithRevision> {
  const response = await api.postIdempotentMeta<AcalysTool>("/tools", { name, apiType }, idempotencyKey);
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

export async function patchTool(
  id: string,
  updates: Partial<AcalysTool>,
  revision?: string,
): Promise<ToolWithRevision> {
  const response = await api.patchMeta<AcalysTool>(`/tools/${encodeURIComponent(id)}`, updates, revision);
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * Publish the caller's own draft as the next immutable version.
 *
 * Optional name/description are the "Publish with notes" path; omitting both is Quick Publish.
 * A publish that would change nothing is a server-side no-op, so the returned Tool may report
 * the version that was already current.
 */
export async function publishTool(
  id: string,
  revision?: string,
  metadata?: { name?: string; description?: string },
): Promise<ToolWithRevision> {
  const body: Record<string, string> = {};
  if (metadata?.name?.trim()) body.name = metadata.name.trim();
  if (metadata?.description?.trim()) body.description = metadata.description.trim();
  const response = await api.postMeta<AcalysTool>(`/tools/${encodeURIComponent(id)}/publish`, body, revision);
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * One structural change to a Tool's canonical configuration.
 *
 * `path` is an RFC 6901 JSON Pointer. A header value change carries redacted markers only --
 * the server never returns header values in any form, so the UI must render what it is given
 * rather than trying to show a real before/after.
 */
export type ToolConfigurationChange = {
  path: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
};

export type ToolDraftDiff = {
  /** Null before the first publication, when every field is an addition. */
  baseVersion: ToolVersion | null;
  effectiveRevision: number;
  hasDraft: boolean;
  changes: ToolConfigurationChange[];
};

export type ToolVersionComparison = {
  baseVersion: ToolVersion;
  targetVersion: ToolVersion;
  changes: ToolConfigurationChange[];
};

/** Review the caller's own unpublished draft against the version that is current now. */
export async function getToolDraftDiff(id: string, signal?: AbortSignal): Promise<ToolDraftDiff> {
  return api.get<ToolDraftDiff>(`/tools/${encodeURIComponent(id)}/draft/diff`, signal ? { signal } : {});
}

/** What one published version changed, relative to the version before it. */
export async function compareToolVersion(
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<ToolVersionComparison> {
  return api.get<ToolVersionComparison>(
    `/tools/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/compare`,
    signal ? { signal } : {},
  );
}

/**
 * Load a historical version into the caller's draft.
 *
 * This never moves the current pointer and never touches a teammate's draft. The restored
 * configuration becomes a new version only when the user then publishes.
 */
export async function restoreToolVersion(
  id: string,
  versionId: string,
  revision?: string,
): Promise<ToolWithRevision> {
  const response = await api.postMeta<AcalysTool>(
    `/tools/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
    {},
    revision,
  );
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/** Discard only the signed-in user's draft. Retry-safe: discarding twice is not an error. */
export async function discardToolDraft(id: string, revision?: string): Promise<ToolWithRevision> {
  const response = await api.deleteMeta<AcalysTool>(`/tools/${encodeURIComponent(id)}/draft`, revision);
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/** The canonical JSON of one immutable version, for download. Secret-free by construction. */
export async function exportToolVersion(id: string, versionId: string): Promise<unknown> {
  return api.get<unknown>(`/tools/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/export`);
}

export async function deleteTool(id: string, revision?: string): Promise<void> {
  await api.delete(`/tools/${encodeURIComponent(id)}`, revision);
}

/**
 * One Tool attached to an Assistant.
 *
 * `versionMode` is the binding the customer chose; `resolvedVersion*` is what that currently
 * resolves to. A `latest` binding follows the Tool as it is republished, so the resolved
 * version is not something the client can compute and is reported by the server.
 */
export type AssistantToolBinding = {
  toolId: string;
  versionMode: "latest" | "pinned";
  toolVersionId: string | null;
  resolvedVersionId: string;
  resolvedVersionLabel: string;
};

/** What a save sends: the customer's intent only, never the resolved values. */
export type AssistantToolBindingInput = {
  toolId: string;
  versionMode: "latest" | "pinned";
  toolVersionId?: string | null;
};

export type AssistantToolBindingsWithRevision = {
  bindings: AssistantToolBinding[];
  revision?: string;
};

function bindingsPath(assistantId: string): string {
  return `/assistants/${encodeURIComponent(assistantId)}/tool-bindings`;
}

export async function fetchAssistantToolBindings(
  assistantId: string,
  signal?: AbortSignal,
): Promise<AssistantToolBindingsWithRevision> {
  const response = await api.getMeta<AssistantToolBinding[]>(
    bindingsPath(assistantId),
    signal ? { signal } : {},
  );
  return { bindings: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * Replace the whole set of attachments.
 *
 * The endpoint is a PUT of the complete list rather than add/remove calls, so the saved state
 * is exactly what the editor is showing and a dropped request cannot leave a half-applied
 * selection. The revision goes out as If-Match, so an editor working from a stale list gets a
 * precondition failure instead of reverting someone else's attachment.
 */
export async function replaceAssistantToolBindings(
  assistantId: string,
  bindings: AssistantToolBindingInput[],
  revision?: string,
): Promise<AssistantToolBindingsWithRevision> {
  const response = await api.putMeta<AssistantToolBinding[]>(
    bindingsPath(assistantId),
    { bindings },
    revision,
  );
  return { bindings: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * One published version of a Tool.
 *
 * Shared by the Assistant version picker and the Tool editor's history, so the two can never
 * disagree about what a version is. The picker uses the identity fields; history additionally
 * renders the publication annotations.
 */
export type ToolVersionSummary = {
  id: string;
  toolId: string;
  versionNumber: number;
  label: string;
  name: string;
  description: string;
  snapshotHash: string;
  publishedAt: string;
  /** True for the version a `latest` binding currently resolves to. Exactly one per Tool. */
  current: boolean;
};

/** History and the picker are the same list; this alias keeps call sites readable. */
export type ToolVersion = ToolVersionSummary;

/**
 * The versions a Tool can be pinned to.
 *
 * Fetched rather than assumed: a pinned binding must name a version id the server knows, so a
 * made-up label would be rejected on save.
 */
export async function listToolVersions(
  toolId: string,
  signal?: AbortSignal,
): Promise<ToolVersionSummary[]> {
  return api.get<ToolVersionSummary[]>(
    `/tools/${encodeURIComponent(toolId)}/versions`,
    signal ? { signal } : {},
  );
}
