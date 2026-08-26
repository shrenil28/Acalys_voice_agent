"use client";

/**
 * Server Configuration credentials, backed by the server.
 *
 * These previously lived in `localStorage` through `use-settings`, and `CustomCredential`
 * carried `clientSecret` as a plain string. A customer's server signing secret was therefore
 * readable by any script on the origin and survived until storage was cleared, while a
 * credential store that encrypts at rest went unused.
 *
 * Two rules govern the replacement:
 *
 *  1. **No secret is ever held here.** Not in state, not in a ref, not in storage. A
 *     credential's secret is written once on create or rotate and is never read back, because
 *     the server cannot read it back either.
 *  2. **Obsolete stored secrets are destroyed, never migrated.** Uploading them would turn an
 *     insecure browser cache into authoritative server state without the user asking for it,
 *     and would treat values of unknown provenance as trustworthy. They are removed; the user
 *     re-enters what they still want, through a flow that encrypts it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createCredential,
  deleteCredential,
  listCredentials,
  type CredentialCapability,
  rotateCredential,
  type CreateCredentialInput,
  type OrganizationCredential,
} from "@/lib/api/credentials";

export type CredentialsStatus =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" }
  | { kind: "working" }
  | { kind: "failed"; message: string };

/**
 * @param capability restricts the list to credentials able to satisfy it. The server answers
 * this from indexed columns without decrypting anything, and remains the authority: filtering
 * here is convenience so a picker does not offer something the attachment boundary rejects.
 */
export function useServerCredentials(capability?: CredentialCapability) {
  const [status, setStatus] = useState<CredentialsStatus>({ kind: "loading" });
  const [credentials, setCredentials] = useState<OrganizationCredential[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  /**
   * Bumped by every mutation, so an in-flight list response that started BEFORE it can be
   * recognised as stale. Without this, a slow initial GET landing after a create overwrites
   * the newer local state and the credential the user just made disappears until reload --
   * which reads as the create having silently failed.
   */
  const mutations = useRef(0);

  useEffect(() => {
    let disposed = false;
    const startedAtMutation = mutations.current;
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await listCredentials({ signal: controller.signal, ...(capability ? { capability } : {}) });
        // Stale if anything was created, rotated or deleted while this was in flight. The
        // local state is newer than the snapshot in that case.
        if (disposed || mutations.current !== startedAtMutation) return;
        setCredentials(rows);
        setStatus({ kind: "ready" });
      } catch (error) {
        // The same staleness check as the success path. Without it, a list request that
        // started before a create/rotate/delete and then failed would flip the view to an
        // error after the mutation had already succeeded and set it ready -- reporting a
        // failure for work that completed.
        if (disposed || controller.signal.aborted || mutations.current !== startedAtMutation) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load credentials.",
        });
      }
    };
    void load();
    return () => { disposed = true; controller.abort(); };
  }, [capability, reloadToken]);

  const reload = useCallback(() => {
    setStatus({ kind: "loading" });
    setReloadToken((token) => token + 1);
  }, []);

  const create = useCallback(async (input: CreateCredentialInput) => {
    setStatus({ kind: "working" });
    try {
      const created = await createCredential(input);
      mutations.current += 1;
      setCredentials((current) => [created, ...current]);
      setStatus({ kind: "ready" });
      return created;
    } catch (error) {
      // Rethrown for the dialog to show beside the field that caused it. Not also set as
      // page status: one failure reported twice reads as two problems.
      setStatus({ kind: "ready" });
      throw error;
    }
  }, []);

  const rotate = useCallback(async (id: string, secret: string) => {
    setStatus({ kind: "working" });
    try {
      const rotated = await rotateCredential(id, secret);
      mutations.current += 1;
      setCredentials((current) => current.map((row) => (row.id === id ? rotated : row)));
      setStatus({ kind: "ready" });
      return rotated;
    } catch (error) {
      setStatus({ kind: "ready" });
      throw error;
    }
  }, []);

  const remove = useCallback(async (id: string) => {
    setStatus({ kind: "working" });
    try {
      await deleteCredential(id);
      mutations.current += 1;
      setCredentials((current) => current.filter((row) => row.id !== id));
      setStatus({ kind: "ready" });
    } catch (error) {
      setStatus({
        kind: "failed",
        message: error instanceof Error ? error.message : "Could not delete the credential.",
      });
    }
  }, []);

  return { credentials, status, create, rotate, remove, reload };
}
