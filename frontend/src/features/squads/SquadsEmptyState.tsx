"use client";

import { Plus } from "lucide-react";
import { SquadsIcon } from "@/components/dashboard/icons";

export function SquadsEmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <SquadsIcon width={64} height={64} className="text-zinc-600" />

      <h2 className="mt-5 text-xl font-semibold text-white">Create Your First Squad</h2>

      <p className="mt-1.5 max-w-[280px] text-sm leading-6 text-zinc-500">
        Organize multiple AI assistants to cooperate in a call.
      </p>

      <p className="mt-6 max-w-[330px] text-[15px] leading-6 text-zinc-300">
        Squads enable your assistants to work together, automatically routing conversations to the
        right assistant based on conditions.
      </p>

      <button
        type="button"
        onClick={onCreate}
        className="mt-9 flex w-[330px] cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
      >
        <Plus className="h-4 w-4" />
        Create Squad
      </button>
    </div>
  );
}
