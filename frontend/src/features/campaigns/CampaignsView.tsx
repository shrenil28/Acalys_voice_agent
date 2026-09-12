"use client";

/**
 * Build → Outbound. The campaign list, and the empty state that leads into the wizard.
 *
 * Server-backed. The table reports what an operator actually asks of a running campaign --
 * how far through it is, how many people picked up, how many went to a machine -- rather than
 * a contact count that never changed. Every column sorts, because the question is usually
 * "which one is doing worst" rather than "what is the fourth row". Header and empty state are
 * unchanged.
 */

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowUp,
  CircleCheck,
  CircleDashed,
  ChevronRight,
  Info,
  PhoneCall,
  PhoneOutgoing,
  Plus,
  Tag,
  Voicemail,
} from "lucide-react";
import { ChevronUpDownIcon, ComposerIcon } from "@/components/dashboard/icons";
import { useCampaigns } from "@/features/campaigns/use-campaigns";
import {
  campaignStatusLabel,
  type CampaignStatus,
  type CampaignSummary,
} from "@/lib/api/campaigns";
import { cn } from "@/lib/utils";

/** Archived campaigns stay out of the working list; their history is preserved, not deleted. */
const ACTIVE_STATUSES: CampaignStatus[] = ["scheduled", "in-progress", "ended", "cancelled"];

type SortKey = "name" | "status" | "dialed" | "completed" | "pickup" | "voicemail";
type SortDirection = "asc" | "desc";

/**
 * The columns, in the order an operator reads them: what it is, whether it is running, then
 * how it is doing. The four outcome counts are centred, header and value alike, so each number
 * sits directly under the word naming it -- right-aligning the values while the header ends in
 * a sort chevron put the two a chevron's width apart.
 */
const COLUMNS: {
  key: SortKey;
  label: string;
  icon: typeof Tag;
  className: string;
  numeric?: boolean;
  hint?: string;
}[] = [
  { key: "name", label: "Campaign Name", icon: Tag, className: "w-[34%]" },
  { key: "status", label: "Status", icon: CircleDashed, className: "w-[14%]" },
  { key: "dialed", label: "Total Calls", icon: PhoneCall, className: "w-[13%]", numeric: true },
  { key: "completed", label: "Completed", icon: CircleCheck, className: "w-[13%]", numeric: true },
  { key: "pickup", label: "Pick Up", icon: ArrowUp, className: "w-[13%]", numeric: true },
  {
    key: "voicemail",
    label: "Voicemail",
    icon: Voicemail,
    className: "w-[13%]",
    numeric: true,
    hint: "Share of dialed calls answered by a machine. These are not counted as pick-ups.",
  },
];

/** Status sorts by how far along the campaign is, not alphabetically -- "cancelled" landing
 * between "in-progress" and "scheduled" would order the list by a spelling accident. */
const STATUS_ORDER: Record<CampaignStatus, number> = {
  "in-progress": 0,
  scheduled: 1,
  ended: 2,
  cancelled: 3,
  archived: 4,
};

function sortValue(campaign: CampaignSummary, key: SortKey): number | string {
  switch (key) {
    case "name": return campaign.name;
    case "status": return STATUS_ORDER[campaign.status];
    case "dialed": return campaign.callMetrics?.dialed ?? 0;
    case "completed": return campaign.contactCounters?.completed ?? 0;
    case "pickup": return campaign.callMetrics?.connected ?? 0;
    // Sorted on the rate the cell shows, not the raw count. Absent is not zero but has to sort
    // somewhere: -1 keeps never-dialed campaigns below a campaign with a genuine 0%.
    case "voicemail": {
      const metrics = campaign.callMetrics;
      return !metrics || metrics.dialed === 0 ? -1 : metrics.voicemail / metrics.dialed;
    }
  }
}

export function CampaignsView() {
  const { campaigns, hydrated, error } = useCampaigns();
  const [showArchived, setShowArchived] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("status");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const visible = useMemo(() => {
    const rows = campaigns.filter((campaign) =>
      showArchived ? campaign.status === "archived" : ACTIVE_STATUSES.includes(campaign.status));
    rows.sort((a, b) => {
      const factor = sortDirection === "asc" ? 1 : -1;
      const left = sortValue(a, sortKey);
      const right = sortValue(b, sortKey);
      if (typeof left === "string" && typeof right === "string") {
        return factor * left.localeCompare(right);
      }
      // A tie on any metric falls back to newest first, so equal rows hold a stable order
      // across re-renders instead of shuffling whenever the list refetches.
      const gap = factor * (Number(left) - Number(right));
      return gap !== 0 ? gap : Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
    return rows;
  }, [campaigns, showArchived, sortKey, sortDirection]);

  /** Clicking the sorted column flips it; clicking a new one starts that column ascending. */
  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDirection((direction) => (direction === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(key);
    setSortDirection("asc");
  };


  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Campaigns</h1>

        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            aria-pressed={showArchived}
            onClick={() => setShowArchived((value) => !value)}
            className={cn(
              "flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 px-2.5 text-sm font-medium transition-colors",
              showArchived ? "bg-zinc-800 text-white" : "bg-neutral-900 text-white/70 hover:bg-zinc-800",
            )}
          >
            <Archive className="h-3.5 w-3.5" />
            Archived
          </button>
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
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
          <Link
            href="/campaigns/new"
            className="flex h-8 items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create campaign
          </Link>
        </div>
      </div>

      {error ? (
        <p className="flex items-center gap-2 border-b border-zinc-800 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      ) : null}

      {/* Nothing renders until the first load resolves, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="grow" />
      ) : visible.length === 0 ? (
        <div className="flex grow flex-col items-center justify-center px-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-zinc-800/70">
            <PhoneOutgoing className="h-5 w-5 text-white/45" />
          </span>
          <h2 className="mt-5 text-xl font-semibold text-white">
            {showArchived ? "No archived campaigns" : "No campaigns yet"}
          </h2>
          <p className="mt-2 text-sm text-white/50">
            {showArchived
              ? "Archived campaigns keep their contacts, calls and history."
              : "Create your first campaign to start reaching out to customers"}
          </p>
          {!showArchived ? (
            <Link
              href="/campaigns/new"
              className="mt-6 flex h-10 items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <Plus className="h-4 w-4" />
              Create campaign
            </Link>
          ) : null}
        </div>
      ) : (
        <div className="hide-scrollbar grow overflow-auto">
          <table className="w-full table-fixed border-collapse">
            <thead>
              <tr className="border-b border-zinc-800">
                {COLUMNS.map((column) => {
                  const active = sortKey === column.key;
                  return (
                    <th
                      key={column.key}
                      aria-sort={active ? (sortDirection === "asc" ? "ascending" : "descending") : "none"}
                      className={cn("px-4 py-3 font-medium", column.className, column.numeric ? "text-center" : "text-left")}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(column.key)}
                        title={`Sort by ${column.label}`}
                        className={cn(
                          "group/th flex w-full cursor-pointer items-center gap-1.5 text-sm transition-colors hover:text-white",
                          active ? "text-white" : "text-zinc-400",
                          column.numeric ? "justify-center" : "justify-start",
                        )}
                      >
                        <column.icon className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                        {column.label}
                        {column.hint ? (
                          <Info className="h-3.5 w-3.5 shrink-0 text-zinc-600" aria-label={column.hint} />
                        ) : null}
                        <ChevronUpDownIcon
                          className={cn(
                            "h-3.5 w-3.5 shrink-0 transition-opacity",
                            active ? "text-teal-400 opacity-100" : "text-zinc-500 opacity-0 group-hover/th:opacity-100",
                          )}
                        />
                      </button>
                    </th>
                  );
                })}
                <th className="w-[52px] px-4 py-3" />
              </tr>
            </thead>

            <tbody>
              {visible.map((campaign) => (
                <CampaignRow key={campaign.id} campaign={campaign} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CampaignRow({ campaign }: { campaign: CampaignSummary }) {
  const dialed = campaign.callMetrics?.dialed ?? 0;
  const completed = campaign.contactCounters?.completed ?? 0;
  const connected = campaign.callMetrics?.connected ?? 0;
  const voicemail = campaign.callMetrics?.voicemail ?? 0;

  return (
    <tr className="group border-b border-zinc-800/60 transition-colors hover:bg-zinc-900/40">
      <td className="px-4 py-3.5">
        <Link href={`/campaigns/${campaign.id}`} className="block min-w-0">
          <span className="block truncate text-sm font-semibold text-white group-hover:text-teal-400">
            {campaign.name}
          </span>
          <span className="block truncate text-xs text-white/40">
            Created on {formatCreatedOn(campaign.createdAt)}
          </span>
        </Link>
      </td>

      <td className="px-4 py-3.5">
        <StatusPill status={campaign.status} />
      </td>

      <NumericCell value={dialed.toLocaleString()} />
      <NumericCell value={completed.toLocaleString()} />
      {/* Pick Up is the count of calls a human answered, not a rate -- the rate lives next door. */}
      <NumericCell value={connected.toLocaleString()} />
      {/* Share of dialed calls a machine took. Undefined over zero calls, so a dash rather than
          a 0% that would claim a machine-free campaign nobody has dialed yet. */}
      <NumericCell
        value={dialed === 0 ? "\u2014" : `${Math.round((voicemail / dialed) * 100)}%`}
        muted={dialed === 0}
      />

      <td className="px-4 py-3.5">
        <Link
          href={`/campaigns/${campaign.id}`}
          aria-label={`Open ${campaign.name}`}
          className="flex justify-end text-zinc-600 transition-colors group-hover:text-zinc-300"
        >
          <ChevronRight className="h-4 w-4" />
        </Link>
      </td>
    </tr>
  );
}

/** "Jun 30" -- the row says "Created on" before it, so the year is noise until it matters. */
function formatCreatedOn(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function NumericCell({ value, muted = false }: { value: string; muted?: boolean }) {
  return (
    <td className={cn("px-4 py-3.5 text-center text-sm tabular-nums", muted ? "text-white/30" : "text-zinc-300")}>
      {value}
    </td>
  );
}


const STATUS_TONE: Record<CampaignStatus, string> = {
  scheduled: "bg-sky-500/10 text-sky-300",
  "in-progress": "bg-teal-500/10 text-teal-300",
  ended: "bg-white/[0.07] text-white/70",
  cancelled: "bg-amber-500/10 text-amber-300",
  archived: "bg-white/[0.05] text-white/45",
};

export function StatusPill({ status }: { status: CampaignStatus }) {
  return (
    <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-xs", STATUS_TONE[status])}>
      {campaignStatusLabel(status)}
    </span>
  );
}
