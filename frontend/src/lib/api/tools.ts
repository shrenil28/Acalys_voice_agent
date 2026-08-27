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

export async function publishTool(id: string, revision?: string): Promise<ToolWithRevision> {
  const response = await api.postMeta<AcalysTool>(`/tools/${encodeURIComponent(id)}/publish`, {}, revision);
  return { tool: response.data, ...(response.etag ? { revision: response.etag } : {}) };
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

/** One published version of a Tool, for the version picker. */
export type ToolVersionSummary = {
  id: string;
  toolId: string;
  versionNumber: number;
  label: string;
  publishedAt: string;
  /** True for the version a `latest` binding currently resolves to. */
  current: boolean;
};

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
