"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The bordered section every tool-detail block is built from. Cards start
 * collapsed, as they do in the dashboard, and the header row toggles them.
 */
export function ToolCard({
  title,
  description,
  count,
  icon,
  action,
  children,
}: {
  title: string;
  description: string;
  /** Rendered as a pill beside the title, e.g. the destination count. */
  count?: number;
  /** Optional badge shown to the left of the title. */
  icon?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <section className="rounded-xl border border-zinc-800 bg-neutral-900">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-start justify-between gap-4 px-5 py-4 text-left"
      >
        <div className="flex items-start gap-3">
          {icon}
          <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
            {title}
            {count ? (
              <span className="rounded-md bg-white/10 px-1.5 py-0.5 text-[11px] font-medium text-white/70">
                {count}
              </span>
            ) : null}
          </h2>
            <p className="mt-1 text-xs text-white/40">{description}</p>
          </div>
        </div>
        <ChevronDown
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0 text-white/50 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open ? (
        <div className="border-t border-zinc-800 px-5 py-4">
          {action ? <div className="mb-4 flex justify-end">{action}</div> : null}
          {children}
        </div>
      ) : null}
    </section>
  );
}
