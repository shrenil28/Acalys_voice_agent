"use client";

import { cn } from "@/lib/utils";
import type { ToolConfigurationChange } from "@/lib/api/tools";

/**
 * Renders a structural configuration diff.
 *
 * Values are rendered exactly as the server sent them and are never reconstructed client-side.
 * A header value change arrives as redacted markers because the server does not return header
 * values in any form, so "[redacted] -> [replacement secret]" is the true and complete answer
 * rather than a placeholder standing in for something the client could have shown.
 */

const KIND_STYLE: Record<ToolConfigurationChange["kind"], string> = {
  added: "border-teal-500/40 text-teal-400",
  removed: "border-red-500/40 text-red-400",
  changed: "border-amber-500/40 text-amber-400",
};

/** `/fn/serverUrl` reads better as `fn › serverUrl`; array indices stay numeric. */
function readablePath(pointer: string): string {
  const segments = pointer.split("/").filter(Boolean).map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  return segments.length ? segments.join(" › ") : "configuration";
}

function preview(value: unknown): string {
  if (value === undefined) return "—";
  if (typeof value === "string") return value === "" ? '""' : value;
  return JSON.stringify(value);
}

export function ToolChangeList({ changes, emptyLabel = "No changes." }: {
  changes: ToolConfigurationChange[];
  emptyLabel?: string;
}) {
  if (changes.length === 0) {
    return <p className="text-[11px] text-white/40">{emptyLabel}</p>;
  }

  return (
    <ul className="flex flex-col gap-1.5">
      {changes.map((change) => (
        <li key={`${change.kind}:${change.path}`} className="flex items-start gap-2">
          <span
            className={cn(
              "mt-px shrink-0 rounded border px-1 py-0.5 font-mono text-[9px] uppercase leading-[10px]",
              KIND_STYLE[change.kind],
            )}
          >
            {change.kind}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[11px] text-white/80">{readablePath(change.path)}</span>
            <span className="mt-0.5 block break-words font-mono text-[10px] text-white/40">
              {change.kind === "added" ? preview(change.after) : null}
              {change.kind === "removed" ? preview(change.before) : null}
              {change.kind === "changed" ? `${preview(change.before)} → ${preview(change.after)}` : null}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}
