import { api } from "@/lib/api/client";

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a runtime 404.

/**
 * The subset of the Assistant resource this client needs.
 *
 * `platformWebhookUrl` is the Assistant-level destination for Acalys PLATFORM webhook
 * events. It is deliberately NOT `advanced.serverUrl`, which is the reserved Vapi runtime
 * Server URL: that one is versioned into immutable Assistant snapshots and carries an
 * encrypted secret, whereas this is current routing configuration applied immediately.
 */
export type AssistantPlatformWebhook = {
  id: string;
  name: string;
  platformWebhookUrl: string;
};

/** The full Assistant resource the dashboard editor renders. */
export type DashboardAssistant = {
  id: string;
  name: string;
  version: string;
  orgId: string;
  folderId?: string | null;
  createdAt: string;
  updatedAt: string;
  transcriber: Record<string, unknown>;
  model: Record<string, unknown>;
  voice: Record<string, unknown>;
  tools: unknown[];
  analysis: Record<string, unknown>;
  advanced: Record<string, unknown>;
  platformWebhookUrl: string;
  files: { id: string; name: string; size: string }[];
};

export type AssistantWithRevision = {
  assistant: AssistantPlatformWebhook;
  /** ETag revision, sent back as If-Match so a concurrent edit conflicts instead of clobbering. */
  revision?: string;
};

function path(assistantId: string): string {
  return `/assistants/${encodeURIComponent(assistantId)}`;
}

export async function fetchAssistantPlatformWebhook(
  assistantId: string,
  signal?: AbortSignal,
): Promise<AssistantWithRevision> {
  const response = await api.getMeta<AssistantPlatformWebhook>(
    path(assistantId),
    signal ? { signal } : {},
  );
  return { assistant: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * Set or clear the Assistant-level destination.
 *
 * An empty string clears the override and inherits the organization default. The revision is
 * passed as If-Match so a stale editor gets a precondition failure rather than silently
 * overwriting someone else's change.
 */
export async function updateAssistantPlatformWebhook(
  assistantId: string,
  platformWebhookUrl: string,
  revision?: string,
): Promise<AssistantWithRevision> {
  const response = await api.patchMeta<AssistantPlatformWebhook>(
    path(assistantId),
    { platformWebhookUrl },
    revision,
  );
  return { assistant: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/** List this organization's Assistants. The server scopes by session, never by a client id. */
export async function listAssistants(signal?: AbortSignal): Promise<DashboardAssistant[]> {
  return api.get<DashboardAssistant[]>("/assistants", signal ? { signal } : {});
}

export async function createAssistant(input: { name?: string } = {}): Promise<DashboardAssistant> {
  return api.post<DashboardAssistant>("/assistants", input);
}

export async function deleteAssistant(assistantId: string): Promise<void> {
  await api.delete<void>(`/assistants/${encodeURIComponent(assistantId)}`);
}
