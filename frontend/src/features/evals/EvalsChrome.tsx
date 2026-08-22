"use client";

/**
 * Shared chrome for the two Evals list pages: the title bar and the
 * Create / Runs switcher, which are route links rather than local state
 * (`/evals` and `/evals/runs`).
 */

import Link from "next/link";
import { Play, Plus, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";

export function EvalsHeader({ title, showCreate }: { title: string; showCreate: boolean }) {
  return (
    <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
      <h1 className="font-semibold">{title}</h1>

      <div className="ml-auto flex items-center gap-2">
        <Link
          href="/"
          aria-label="Open Composer"
          className="flex h-8 items-center gap-2 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <span className="relative flex h-5 w-5 items-center justify-center">
            <span
              aria-hidden
              className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
            />
            <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
          </span>
          Composer
        </Link>
        {showCreate ? (
          <Link
            href="/evals/new"
            className="flex h-8 items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Evaluation
          </Link>
        ) : null}
      </div>
    </div>
  );
}

export function EvalsTabs({ active }: { active: "create" | "runs" }) {
  const tab = (href: string, isActive: boolean, icon: React.ReactNode, label: string) => (
    <Link
      href={href}
      className={cn(
        "flex h-8 items-center gap-2 rounded-md px-3 text-sm transition-colors",
        isActive ? "bg-zinc-800 font-medium text-white" : "text-white/60 hover:text-white",
      )}
    >
      {icon}
      {label}
    </Link>
  );

  return (
    <div className="px-4 pt-4">
      <div className="inline-flex gap-1 rounded-lg border border-zinc-800 bg-neutral-900 p-1">
        {tab("/evals", active === "create", <Plus className="h-4 w-4" />, "Create")}
        {tab("/evals/runs", active === "runs", <Play className="h-4 w-4" />, "Runs")}
      </div>
    </div>
  );
}

export function EvalsSearch({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="px-4 pt-4">
      <div className="relative w-[390px] max-w-full">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 pl-9 pr-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
        />
      </div>
    </div>
  );
}
