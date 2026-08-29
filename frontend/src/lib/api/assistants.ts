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

/**
 * Create an Assistant.
 *
 * Accepts the full configuration, not just a name: a template carries a model, voice,
 * transcriber and tools, and creating the Assistant bare and patching afterwards would leave
 * a window where the stored Assistant is not the one the template describes -- and would fail
 * to create it at all if the follow-up patch never landed.
 */
export async function createAssistant(
  input: Record<string, unknown> = {},
): Promise<DashboardAssistant> {
  return api.post<DashboardAssistant>("/assistants", input);
}

/**
 * Duplicate an Assistant server-side.
 *
 * The copy is made by the server from the stored Assistant rather than assembled in the
 * browser, so it carries exactly what was stored -- including anything the dashboard never
 * loaded -- and gets a real server identity instead of a locally invented one.
 *
 * The idempotency key means a retry after a lost response returns the original copy rather
 * than making a second one.
 */
export async function duplicateAssistant(
  assistantId: string,
  idempotencyKey: string,
): Promise<DashboardAssistant> {
  return api.postIdempotent<DashboardAssistant>(
    `${path(assistantId)}/duplicate`,
    {},
    idempotencyKey,
  );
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

/* ------------------------------------------------------------------ */
/* Editor persistence                                                  */
/* ------------------------------------------------------------------ */

/**
 * The Assistant configuration sections the editor can save independently.
 *
 * Each has its own endpoint rather than being folded into one PATCH, so a change to the voice
 * cannot carry a stale copy of the model along with it.
 */
export type AssistantConfigSection = "model" | "voice" | "transcriber" | "analysis" | "advanced";

/** What a save returns: the server's view of the Assistant, and the revision to send next. */
export type AssistantSaveResult = {
  assistant: DashboardAssistant;
  revision?: string;
};

function withRevision(response: { data: DashboardAssistant; etag?: string }): AssistantSaveResult {
  return { assistant: response.data, ...(response.etag ? { revision: response.etag } : {}) };
}

/**
 * The Assistant's current revision, read from the ETag on a plain GET.
 *
 * The list endpoint returns entities without their ETags, so after a reload nothing knows a
 * revision and a save would go out without If-Match -- which the server treats as "no opinion"
 * and applies unconditionally. That is precisely the blind overwrite the revision exists to
 * prevent, so a revision is fetched before the first save rather than skipped.
 */
export async function fetchAssistantRevision(assistantId: string): Promise<string | undefined> {
  const response = await api.getMeta<DashboardAssistant>(path(assistantId));
  return response.etag;
}

/**
 * Save top-level Assistant fields (name, version, folder) into the caller's draft.
 *
 * The revision goes out as If-Match, so an editor working from stale state gets a precondition
 * failure instead of silently overwriting someone else's change.
 */
export async function patchAssistant(
  assistantId: string,
  updates: Record<string, unknown>,
  revision?: string,
): Promise<AssistantSaveResult> {
  return withRevision(await api.patchMeta<DashboardAssistant>(path(assistantId), updates, revision));
}

/**
 * Publish the Assistant, making it usable by a call.
 *
 * The runtime resolves a call against the PUBLISHED version and refuses an Assistant that has
 * none -- including one reached as a Squad member -- so without this the editor could build an
 * Assistant that no call, test call or Squad could ever run. The endpoint existed from the
 * start; nothing in the dashboard reached it.
 *
 * This is Quick Publish: no reviewToken, so the caller's draft is snapshotted as-is. The
 * revision goes out as If-Match, so publishing from stale state fails the precondition rather
 * than shipping a version the author never reviewed.
 */
export async function publishAssistant(
  assistantId: string,
  revision?: string,
): Promise<AssistantSaveResult> {
  const response = await api.postMeta<{ assistant: DashboardAssistant; createdVersion: boolean }>(
    `${path(assistantId)}/publish`,
    {},
    revision,
  );
  return {
    assistant: response.data.assistant,
    ...(response.etag ? { revision: response.etag } : {}),
  };
}

/** Save one configuration section into the caller's draft. */
export async function patchAssistantSection(
  assistantId: string,
  section: AssistantConfigSection,
  updates: Record<string, unknown>,
  revision?: string,
): Promise<AssistantSaveResult> {
  return withRevision(
    await api.patchMeta<DashboardAssistant>(`${path(assistantId)}/${section}`, updates, revision),
  );
}

/**
 * Set the display order of every Assistant in one folder.
 *
 * The complete ordering is sent in one request rather than a move per Assistant: the new order
 * lands in a single transaction, so a dropped request cannot leave the list half-reordered,
 * and reordering a long list is not one round trip per row.
 */
export async function reorderAssistants(
  assistantIds: string[],
  folderId: string | null = null,
): Promise<void> {
  await api.put<{ ok: boolean }>("/assistants/order", { folderId, assistantIds });
}
