"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, MoreVertical, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ChevronUpDownIcon } from "@/components/dashboard/icons";
import { Dropdown, useDismiss } from "../assistants/panel-primitives";
import type { AcalysSquad } from "@/types/acalys-squad";

type SortKey = "name" | "members" | "createdAt" | "updatedAt";
type SortDirection = "asc" | "desc";

const COLUMNS: { key: SortKey; label: string; className: string }[] = [
  { key: "name", label: "Name", className: "w-[22%]" },
  { key: "members", label: "Number of Assistants", className: "w-[28%]" },
  { key: "createdAt", label: "Created", className: "w-[25%]" },
  { key: "updatedAt", label: "Updated", className: "w-[25%]" },
];

const PAGE_SIZES = ["10", "25", "50", "100"];

/** "Aug 17, 2026, 3:01 AM" — the format the dashboard renders timestamps in. */
function formatTimestamp(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function SquadsTable({
  squads,
  onDelete,
}: {
  squads: AcalysSquad[];
  onDelete: (id: string) => void;
}) {
  const [sortKey, setSortKey] = useState<SortKey>("createdAt");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const [pageSize, setPageSize] = useState("25");
  const [page, setPage] = useState(0);

  const sorted = useMemo(() => {
    const rows = [...squads];
    rows.sort((a, b) => {
      const factor = sortDirection === "asc" ? 1 : -1;
      if (sortKey === "name") return factor * a.name.localeCompare(b.name);
      if (sortKey === "members") return factor * (a.members.length - b.members.length);
      return factor * (Date.parse(a[sortKey]) - Date.parse(b[sortKey]));
    });
    return rows;
  }, [squads, sortKey, sortDirection]);

  const size = Number(pageSize);
  const pageCount = Math.max(1, Math.ceil(sorted.length / size));
  // A shrinking list can strand the viewer past the last page.
  const currentPage = Math.min(page, pageCount - 1);
  const rows = sorted.slice(currentPage * size, currentPage * size + size);

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDirection((d) => (d === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(key);
    setSortDirection("asc");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="hide-scrollbar flex-1 overflow-auto">
        <table className="w-full table-fixed border-collapse">
          <thead>
            <tr className="border-b border-zinc-800">
              {COLUMNS.map((col) => (
                <th key={col.key} className={cn("px-4 py-3 text-left", col.className)}>
                  <button
                    type="button"
                    onClick={() => toggleSort(col.key)}
                    className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-zinc-400 transition-colors hover:text-white"
                  >
                    {col.label}
                    <ChevronUpDownIcon
                      className={cn(
                        "h-3.5 w-3.5",
                        sortKey === col.key ? "text-teal-400" : "text-zinc-600",
                      )}
                    />
                  </button>
                </th>
              ))}
              <th className="w-[52px] px-4 py-3" />
            </tr>
          </thead>

          <tbody>
            {rows.map((squad) => (
              <tr key={squad.id} className="border-b border-zinc-800/60 transition-colors hover:bg-zinc-900/40">
                <td className="truncate px-4 py-3.5 text-sm font-semibold text-white">
                  <Link href={`/squads/${squad.id}`} className="hover:text-teal-400">
                    {squad.name}
                  </Link>
                </td>
                <td className="px-4 py-3.5 text-sm">
                  <Link href={`/squads/${squad.id}`} className="text-teal-400 hover:underline">
                    {squad.members.length}
                  </Link>
                </td>
                <td className="px-4 py-3.5 text-sm text-zinc-300">{formatTimestamp(squad.createdAt)}</td>
                <td className="px-4 py-3.5 text-sm text-zinc-300">{formatTimestamp(squad.updatedAt)}</td>
                <td className="px-4 py-3.5">
                  <RowMenu onDelete={() => onDelete(squad.id)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-zinc-800 px-4 py-3">
        <div className="flex items-center gap-1">
          <PagerButton
            label="Previous page"
            disabled={currentPage === 0}
            onClick={() => setPage(currentPage - 1)}
          >
            <ChevronLeft className="h-4 w-4" />
          </PagerButton>
          <span className="px-2 text-sm text-zinc-300">
            {currentPage + 1} of {pageCount}
          </span>
          <PagerButton
            label="Next page"
            disabled={currentPage >= pageCount - 1}
            onClick={() => setPage(currentPage + 1)}
          >
            <ChevronRight className="h-4 w-4" />
          </PagerButton>
        </div>

        <div className="w-[90px]">
          <Dropdown
            value={pageSize}
            options={PAGE_SIZES.map((s) => ({ value: s, label: s }))}
            onChange={(v) => {
              setPageSize(v);
              setPage(0);
            }}
            ariaLabel="Rows per page"
          />
        </div>
      </div>
    </div>
  );
}

function PagerButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

function RowMenu({ onDelete }: { onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  return (
    <div ref={ref} className="relative flex justify-end">
      <button
        type="button"
        aria-label="Squad actions"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/5 hover:text-white"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {open ? (
        <div className="absolute right-0 top-8 z-40 w-40 rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
            className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-red-400 transition-colors hover:bg-zinc-800"
          >
            <Trash2 className="h-4 w-4" />
            Delete Squad
          </button>
        </div>
      ) : null}
    </div>
  );
}
