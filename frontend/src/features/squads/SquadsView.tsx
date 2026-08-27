"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { useSquads } from "@/features/squads/use-squads";
import { ComposerIcon } from "@/components/dashboard/icons";
import { ComposerPanel } from "../assistants/AssistantHeaderPanels";
import { SquadsEmptyState } from "./SquadsEmptyState";
import { SquadsTable } from "./SquadsTable";
import { BuildSquadModal } from "./BuildSquadModal";

export function SquadsView() {
  const router = useRouter();
  const { squads, hydrated, error, assistantOptions, createSquad, deleteSquad } = useSquads();
  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [isBuildOpen, setIsBuildOpen] = useState(false);

  return (
    <div className="flex h-full w-full overflow-hidden bg-neutral-950 font-sans text-white">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-[52px] shrink-0 items-center justify-between border-b border-zinc-800 px-5">
          <h1 className="text-[15px] font-semibold text-white">Squads</h1>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsComposerOpen((v) => !v)}
              aria-pressed={isComposerOpen}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium text-white transition-colors",
                isComposerOpen
                  ? "border-teal-500/40 bg-teal-500/10"
                  : "border-zinc-800 bg-zinc-900/60 hover:bg-zinc-800",
              )}
            >
              <ComposerIcon className="text-teal-400" />
              Composer
            </button>

            <button
              type="button"
              onClick={() => setIsBuildOpen(true)}
              className="cursor-pointer rounded-md bg-teal-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
            >
              New Squad
            </button>
          </div>
        </header>

        {error ? (
          // A create or delete that failed must say so. Without this the dialog simply closes
          // and the user is left on an unchanged list, with no way to learn the server refused.
          <div
            role="alert"
            className="flex items-start gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-sm text-red-200"
          >
            <span className="font-medium">Could not save:</span>
            <span className="min-w-0 flex-1">{error}</span>
          </div>
        ) : null}

        {/* Nothing renders until storage is read, so the empty state can't flash. */}
        {!hydrated ? (
          <div className="flex-1" />
        ) : squads.length === 0 ? (
          <SquadsEmptyState onCreate={() => setIsBuildOpen(true)} />
        ) : (
          <SquadsTable squads={squads} onDelete={deleteSquad} />
        )}
      </div>

      {isComposerOpen ? (
        <ComposerPanel
          subject="your squads"
          placeholder="Make my agent more engaging"
          quickActions={false}
          onClose={() => setIsComposerOpen(false)}
        />
      ) : null}

      {isBuildOpen ? (
        <BuildSquadModal
          assistants={assistantOptions}
          onClose={() => setIsBuildOpen(false)}
          onCreate={async (name, assistantId) => {
            // The Squad is persisted before the dialog closes, so the canvas opens on a real
            // server resource with a server-owned id rather than a local placeholder that
            // would have to be reconciled afterwards.
            const squad = await createSquad(name, assistantId);
            setIsBuildOpen(false);
            // Creating a squad drops you straight onto its canvas. A failed create leaves the
            // user on the list, where the store's error is shown in the banner above.
            if (squad) router.push(`/squads/${squad.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
