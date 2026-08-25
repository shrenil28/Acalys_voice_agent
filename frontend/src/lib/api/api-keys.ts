import { api } from "@/lib/api/client";

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a runtime 404.

/**
 * An organization API key as the server returns it.
 *
 * There is no `token`. The server discloses the secret exactly once, in the response to
 * creation, and stores only `prefix` thereafter. Any client type carrying a persistent
 * `token` is describing something the server cannot provide.
 */
export type OrganizationApiKey = {
  id: string;
  name: string;
  /** Public, non-secret identifier, e.g. `ak_live_01h...`. Safe to display and log. */
  prefix: string;
  scopes: string[];
  allowedOrigins: string[];
  allowedAssistants: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Creation is the only response that ever contains the secret. */
export type CreatedApiKey = OrganizationApiKey & { token: string };

export type CreateApiKeyInput = {
  name: string;
  scopes: string[];
  allowedOrigins: string[];
  allowedAssistants: string[];
  expiresAt?: string | null;
};

export async function listApiKeys(signal?: AbortSignal): Promise<OrganizationApiKey[]> {
  return api.get<OrganizationApiKey[]>("/api-keys", signal ? { signal } : {});
}

export async function createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
  return api.post<CreatedApiKey>("/api-keys", input);
}

/**
 * Revoke a key.
 *
 * Revocation rather than deletion: the key's audit history and `lastUsedAt` remain
 * meaningful after it stops working, and a deleted row would make "which key did this?"
 * unanswerable.
 */
export async function revokeApiKey(id: string): Promise<void> {
  await api.delete<void>(`/api-keys/${encodeURIComponent(id)}`);
}
