"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { SquadsIcon } from "@/components/dashboard/icons";
import { Dropdown } from "../assistants/panel-primitives";
import type { SquadAssistantOption } from "@/features/squads/use-squads";

type BuildSquadModalProps = {
  assistants: SquadAssistantOption[];
  onClose: () => void;
  onCreate: (name: string, assistantId: string) => void;
};

export function BuildSquadModal({ assistants, onClose, onCreate }: BuildSquadModalProps) {
  const [name, setName] = useState("");
  const [assistantId, setAssistantId] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // A squad is meaningless without at least one member, so Create stays disabled.
  const canCreate = assistantId !== "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Build your Squad"
        onClick={(e) => e.stopPropagation()}
        className="animate-in fade-in zoom-in-95 relative w-full max-w-[380px] rounded-xl border border-zinc-800 bg-neutral-900 px-6 pt-8 pb-6 shadow-2xl duration-150"
      >
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="absolute right-3.5 top-3.5 flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex flex-col items-center text-center">
          <SquadsIcon width={40} height={40} className="text-zinc-300" />
          <h2 className="mt-3.5 text-lg font-bold text-white">Build your Squad</h2>
          <p className="mt-2 text-sm text-zinc-500">Enter the details for your new squad.</p>
        </div>

        <div className="mt-7 space-y-1.5">
          <label htmlFor="squad-name" className="block text-sm font-medium text-white">
            Squad Name (Optional)
          </label>
          <input
            id="squad-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Enter squad name"
            className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-600 focus:border-teal-500/60"
          />
        </div>

        <div className="mt-5 space-y-1.5">
          <span className="block text-sm font-medium text-white">
            Add Your First Member <span className="text-red-500">*</span>
          </span>
          <Dropdown
            value={assistantId}
            options={assistants.map((a) => ({ value: a.id, label: a.name }))}
            onChange={setAssistantId}
            ariaLabel="Add your first member"
            placeholder="Select an assistant"
            emptyText="No assistants available."
          />
        </div>

        <div className="mt-7 flex items-center gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 cursor-pointer rounded-md border border-zinc-700 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canCreate}
            onClick={() => onCreate(name, assistantId)}
            className="flex-1 cursor-pointer rounded-md bg-teal-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Create Squad
          </button>
        </div>
      </div>
    </div>
  );
}
