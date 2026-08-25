"use client";

/**
 * The organization's credentials, for choosing one to authenticate outbound requests with.
 *
 * Read-only on purpose. Creating and rotating a credential handles a client secret, which is
 * a larger surface than a picker should own; this hook exists so the picker offers real
 * credentials instead of the hardcoded ["No authentication"] list it shipped with.
 *
 * A failure here is reported but never fatal: not being able to LIST credentials must not
 * stop someone editing the rest of the Assistant.
 */

import { useEffect, useState } from "react";
import { listCredentials, type OrganizationCredential } from "@/lib/api/credentials";

export function useCredentials() {
  const [items, setItems] = useState<OrganizationCredential[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        // Only credentials that can authenticate an outbound Runtime Server request. The
        // server does the filtering; narrowing here would make the list advisory while the
        // real decision happened at save time.
        const rows = await listCredentials({
          capability: "runtime_server_auth",
          signal: controller.signal,
        });
        if (!disposed) setItems(rows);
      } catch (failure) {
        if (disposed || controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Could not load credentials.");
      }
    };
    void load();
    return () => { disposed = true; controller.abort(); };
  }, []);

  return { items, error };
}
