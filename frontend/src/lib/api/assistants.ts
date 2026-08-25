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
  runtimeServer: RuntimeServerConfig;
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

/**
 * Acalys Runtime Server configuration for an Assistant.
 *
 * Distinct from `platformWebhookUrl`: this is where the future voice runtime posts live-call
 * runtime messages, and it is VERSIONED Assistant behaviour, so a PATCH lands in the
 * caller's draft and only takes effect on publish.
 *
 * Header values are write-only. Reads always return "" because the stored value is
 * encrypted and never echoed, so an empty value on save means "keep the stored value";
 * removing a header means dropping it from the list.
 */
export type RuntimeServerHeader = { name: string; value: string };

export type RuntimeServerConfig = {
  url: string;
  timeoutSeconds: number;
  messages: string[];
  credentialId: string | null;
  headers: RuntimeServerHeader[];
  retryPolicy: {
    strategy: "fixed" | "exponential";
    maxRetries: number;
    baseDelaySeconds: number;
    maxDelaySeconds: number;
    nonRetryableStatusCodes: number[];
  };
  networkPolicy: { staticEgressEnabled: boolean };
  encryptionPolicy: { encryptedPaths: string[] };
};

/** A partial patch; omitted sections keep their stored values. */
export type RuntimeServerPatch = {
  url?: string;
  timeoutSeconds?: number;
  messages?: string[];
  credentialId?: string | null;
  headers?: RuntimeServerHeader[];
  retryPolicy?: Partial<RuntimeServerConfig["retryPolicy"]>;
  networkPolicy?: Partial<RuntimeServerConfig["networkPolicy"]>;
  encryptionPolicy?: Partial<RuntimeServerConfig["encryptionPolicy"]>;
};

export type AssistantRuntimeServer = {
  id: string;
  name: string;
  runtimeServer: RuntimeServerConfig;
};

export type RuntimeServerWithRevision = {
  assistant: AssistantRuntimeServer;
  revision?: string;
};

export async function fetchAssistantRuntimeServer(
  assistantId: string,
  signal?: AbortSignal,
): Promise<RuntimeServerWithRevision> {
  const response = await api.getMeta<AssistantRuntimeServer>(
    path(assistantId),
    signal ? { signal } : {},
  );
  return { assistant: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * Save Runtime Server changes into the caller's draft.
 *
 * The revision is sent as If-Match so a stale editor gets a precondition failure rather than
 * silently overwriting a concurrent edit.
 */
export async function updateAssistantRuntimeServer(
  assistantId: string,
  runtimeServer: RuntimeServerPatch,
  revision?: string,
): Promise<RuntimeServerWithRevision> {
  const response = await api.patchMeta<AssistantRuntimeServer>(
    path(assistantId),
    { runtimeServer },
    revision,
  );
  return { assistant: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}
