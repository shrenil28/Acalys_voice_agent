"use client";

/**
 * The Assistants and Squads a number can be pointed at.
 *
 * Read-only, and deliberately tolerant: a failure to list targets must not stop someone
 * editing the rest of the registration, so it is reported beside the picker rather than
 * thrown. The picker is advisory either way -- the server re-checks that the chosen target
 * exists, is not deleted and belongs to this organization before it stores anything.
 */

import { useEffect, useState } from "react";
import { listAssistants } from "@/lib/api/assistants";
import { listSquads } from "@/lib/api/squads";

export type InboundTargetOption = { id: string; name: string };

export function useInboundTargets() {
  const [assistants, setAssistants] = useState<InboundTargetOption[]>([]);
  const [squads, setSquads] = useState<InboundTargetOption[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const assistantRows = await listAssistants(controller.signal);
        if (disposed || controller.signal.aborted) return;
        const named = new Map(assistantRows.map((row) => [row.id, row.name] as const));
        setAssistants(assistantRows.map((row) => ({ id: row.id, name: row.name })));

        // Squads are listed second and separately: a Squad's member names are resolved from
        // the Assistants above, and a failure here must not blank the Assistant options that
        // already loaded.
        try {
          const squadRows = await listSquads((id) => named.get(id), controller.signal);
          if (disposed || controller.signal.aborted) return;
          setSquads(squadRows.map((row) => ({ id: row.id, name: row.name })));
        } catch (failure) {
          if (disposed || controller.signal.aborted) return;
          setError(failure instanceof Error ? failure.message : "Could not load Squads.");
        }
      } catch (failure) {
        if (disposed || controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Could not load Assistants.");
      }
    };

    void load();
    return () => { disposed = true; controller.abort(); };
  }, []);

  return { assistants, squads, error };
}
