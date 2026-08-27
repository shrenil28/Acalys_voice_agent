"use client";

/**
 * Organization API keys, backed by the server.
 *
 * This previously minted keys with `crypto.randomUUID()` into `localStorage` and seeded a
 * private/public pair on first visit. Nothing reached the backend, so the page handed users
 * credential-shaped strings that authenticated nothing — on the one page whose purpose is
 * issuing credentials.
 *
 * Two consequences of using the real resource, both non-negotiable:
 *
 *  1. The secret is disclosed ONCE, in the creation response. It is held in memory for the
 *     rest of the session so the user can copy it, and is never written to storage. A page
 *     reload loses it, which is correct: the server cannot re-read it either.
 *  2. Everything else shows `prefix`, the public non-secret identifier.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  type CreateApiKeyInput,
  type OrganizationApiKey,
} from "@/lib/api/api-keys";
import type { ApiKeyDraft, ApiKeyScope } from "@/types/acalys-api-key";

export type ApiKeysStatus =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" }
  | { kind: "working" }
  | { kind: "failed"; message: string };

/**
 * Scope presets for the two sections the dashboard presents.
 *
 * The server models permission as a `scopes[]` array; the dashboard presents "private"
 * (server-side) and "public" (handed to a browser). The mapping is explicit here rather than
 * inferred, so it can be read and changed in one place.
 *
 * A public key is READ-ONLY. Handing a browser a key that can mutate resources is the
 * failure mode this distinction exists to prevent. Nothing is lost today by being strict:
 * browser-initiated calls need a voice runtime, which does not exist yet — so when that
 * arrives, this preset is where the additional scope gets added deliberately.
 */
const SCOPE_PRESETS: Record<ApiKeyScope, string[]> = {
  private: [
    "assistant:read", "assistant:write",
    "squad:read", "squad:write",
    "folder:read", "folder:write",
    "tool:read", "tool:write",
    "call:read", "call:write",
  ],
  public: ["assistant:read", "call:read"],
};

/** A key is presented as public when it cannot mutate anything. */
export function scopeOf(key: OrganizationApiKey): ApiKeyScope {
  const canWrite = key.scopes.some((scope) => scope === "*" || scope.endsWith(":write"));
  return canWrite ? "private" : "public";
}

export function useApiKeys() {
  const [status, setStatus] = useState<ApiKeysStatus>({ kind: "loading" });
  const [keys, setKeys] = useState<OrganizationApiKey[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  /**
   * Secrets disclosed during THIS session, by key id. Deliberately a ref rather than
   * storage: it must not survive a reload, be serialized, or reach another tab.
   */
  const disclosed = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await listApiKeys(controller.signal);
        if (disposed) return;
        setKeys(rows);
        setStatus({ kind: "ready" });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load API keys.",
        });
      }
    };
    void load();
    return () => { disposed = true; controller.abort(); };
  }, [reloadToken]);

  const reload = useCallback(() => {
    setStatus({ kind: "loading" });
    setReloadToken((token) => token + 1);
  }, []);

  /**
   * Create a key and return its one-time secret.
   *
   * The secret is returned to the caller AND retained for the session so the card can keep
   * offering copy until the page is left. It is never persisted.
   */
  const createKey = useCallback(async (draft: ApiKeyDraft): Promise<{ key: OrganizationApiKey; token: string }> => {
    setStatus({ kind: "working" });
    const input: CreateApiKeyInput = {
      name: draft.name.trim() || (draft.scope === "private" ? "Private Key" : "Public Key"),
      scopes: SCOPE_PRESETS[draft.scope],
      allowedOrigins: draft.allowedOrigins,
      allowedAssistants: draft.allowedAssistants,
    };
    try {
      const created = await createApiKey(input);
      const { token, ...key } = created;
      disclosed.current.set(key.id, token);
      setKeys((current) => [key, ...current]);
      setStatus({ kind: "ready" });
      return { key, token };
    } catch (error) {
      // Rethrown for the dialog to display beside the input that caused it. Deliberately NOT
      // also set as page-level status: the same failure reported in two places reads as two
      // problems, and the dialog is where the user can act on it.
      setStatus({ kind: "ready" });
      throw error;
    }
  }, []);

  const revokeKey = useCallback(async (id: string) => {
    setStatus({ kind: "working" });
    try {
      await revokeApiKey(id);
      disclosed.current.delete(id);
      // Re-read rather than dropping the row locally: revocation sets `revokedAt`, and a
      // revoked key stays visible so its audit history remains explicable.
      setReloadToken((token) => token + 1);
    } catch (error) {
      setStatus({
        kind: "failed",
        message: error instanceof Error ? error.message : "Could not revoke the API key.",
      });
    }
  }, []);

  /** The one-time secret for a key created in this session, if it is still available. */
  const secretFor = useCallback((id: string): string | undefined => disclosed.current.get(id), []);

  return { keys, status, createKey, revokeKey, reload, secretFor };
}
