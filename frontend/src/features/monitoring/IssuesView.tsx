"use client";

/**
 * `/monitoring/issues` — the three overview cards over the issues table.
 *
 * Issues are produced by the active monitors: pause a monitor and its issue
 * clears, enable more and they appear, with counts read off the same call history
 * the Metrics and Logs pages use.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clipboard,
  Eye,
  MoreHorizontal,
  RotateCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { Checkbox } from "../logs/log-primitives";
import { useDismiss } from "../assistants/panel-primitives";
import { useMonitors } from "@/features/monitoring/use-monitors";
import { useIssueStatus } from "@/features/monitoring/use-issue-status";
import {
  ISSUE_CATEGORIES,
  buildIssues,
  formatAge,
  formatMttr,
  totalsFor,
  type FrequencyWindow,
  type Issue,
  type IssueStatus,
} from "./issues-data";
import { CategoryIcon, StatusPill, Toast, useToast } from "./issue-ui";

const ROWS_PER_PAGE = ["25", "50", "100"];

/** Card shell used by all three overview cards. */
function OverviewCard({ title, header, children }: { title: string; header?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-900/30 p-4">
      <div className={cn("flex items-center", header ? "justify-between" : undefined)}>
        <h2 className="text-sm font-medium text-white">{title}</h2>
        {header}
      </div>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function SeverityCell({ severity }: { severity: Issue["severity"] }) {
  const critical = severity === "Critical";
  return (
    <span className="flex items-center gap-1.5">
      {critical ? (
        <CircleAlert className="h-4 w-4 text-red-500" />
      ) : (
        <AlertTriangle className="h-4 w-4 text-yellow-400" />
      )}
      <span className="text-white/80">{severity}</span>
    </span>
  );
}

/** The per-row "…" menu: open, copy, acknowledge, resolve. */
function RowMenu({
  status,
  onView,
  onCopy,
  onStatus,
}: {
  status: IssueStatus;
  onView: () => void;
  onCopy: () => void;
  onStatus: (next: IssueStatus) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  const item = "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm text-white/85 transition-colors hover:bg-zinc-800";

  return (
    <div ref={ref} className="relative flex justify-end">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Issue actions"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((v) => !v);
        }}
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-white/[0.06] hover:text-white"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open ? (
        <div
          role="menu"
          onClick={(event) => event.stopPropagation()}
          className="absolute right-0 top-full z-40 mt-1 w-48 overflow-hidden rounded-md border border-zinc-800 bg-neutral-900 py-1 shadow-2xl"
        >
          <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onView(); }}>
            <Eye className="h-4 w-4 text-white/50" />
            View Details
          </button>
          <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onCopy(); }}>
            <Clipboard className="h-4 w-4 text-white/50" />
            Copy ID
          </button>
          <div className="my-1 border-t border-zinc-800" />
          {status === "Acknowledged" ? (
            <button
              type="button"
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onStatus("New");
              }}
            >
              <RotateCw className="h-4 w-4 text-white/50" />
              Un-acknowledge
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onStatus("Acknowledged");
              }}
            >
              <CheckCircle2 className="h-4 w-4 text-white/50" />
              Acknowledge
            </button>
          )}
          {status === "Resolved" ? (
            <button
              type="button"
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onStatus("New");
              }}
            >
              <RotateCw className="h-4 w-4 text-white/50" />
              Re-open
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onStatus("Resolved");
              }}
            >
              <Check className="h-4 w-4 text-white/50" />
              Mark Resolved
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function IssuesView() {
  const { monitors, hydrated } = useMonitors();
  const { stateOf, setStatus } = useIssueStatus();
  const router = useRouter();
  const { toast, show, dismiss } = useToast();

  const [query, setQuery] = useState("");
  const [impactWindow, setImpactWindow] = useState<"1h" | "24h" | "7d">("1h");
  const [frequencyWindow, setFrequencyWindow] = useState<FrequencyWindow>("24h");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rowsPerPage, setRowsPerPage] = useState("100");
  const [rowsOpen, setRowsOpen] = useState(false);
  const [page, setPage] = useState(0);
  const rowsRef = useDismiss(rowsOpen, () => setRowsOpen(false));

  const issues = useMemo(() => buildIssues(monitors, frequencyWindow), [monitors, frequencyWindow]);
  /** Resolved issues stay in the table but drop out of the "active" counts. */
  const activeIssues = useMemo(
    () => issues.filter((issue) => stateOf(issue.id).status !== "Resolved"),
    [issues, stateOf],
  );
  const totals = useMemo(() => totalsFor(activeIssues), [activeIssues]);

  /** Mean time to resolve, per severity, over the issues that were closed. */
  const mttr = useMemo(() => {
    const spans = { Critical: [] as number[], Warning: [] as number[] };
    for (const issue of issues) {
      const state = stateOf(issue.id);
      if (state.status !== "Resolved" || !state.resolvedAt) continue;
      const span = Date.parse(state.resolvedAt) - Date.parse(issue.firstSeen);
      if (issue.severity === "Critical") spans.Critical.push(span);
      else if (issue.severity === "Warning") spans.Warning.push(span);
    }
    const mean = (values: number[]) =>
      values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
    return { Critical: mean(spans.Critical), Warning: mean(spans.Warning) };
  }, [issues, stateOf]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return issues;
    return issues.filter((issue) => issue.summary.toLowerCase().includes(needle));
  }, [issues, query]);

  const perPage = Number(rowsPerPage);
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = rows.slice(safePage * perPage, safePage * perPage + perPage);
  const allSelected = pageRows.length > 0 && pageRows.every((issue) => selected.has(issue.id));

  /* The Calls Impacted card counts only what falls inside its own range, which is
   * why it has a switcher of its own. */
  const impacted =
    impactWindow === "7d" ? totals.callsImpacted : impactWindow === "24h" ? totals.callsImpacted : 0;
  const impactedTotal = impactWindow === "1h" ? 0 : totals.callsInWindow;

  const maxBar = Math.max(1, ...issues.flatMap((issue) => issue.frequency));

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      {/* Page header */}
      <div className="flex h-[52px] shrink-0 items-center border-b border-zinc-800">
        <div className="flex-1 overflow-hidden px-4">
          <h1 className="w-max font-semibold">Issues</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pr-4">
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-2 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800 hover:text-zinc-50"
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
            href="/monitoring/monitors"
            className="flex h-8 items-center justify-center rounded-md bg-teal-500/80 px-3 text-xs font-bold leading-4 text-white shadow-sm transition-colors hover:bg-teal-500 hover:shadow-[rgba(55,170,157,0.3)_0px_4px_6px_-1px]"
          >
            Configure Monitors
          </Link>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex h-full flex-col">
          {/* Overview */}
          <div className="shrink-0 px-4 py-3 md:px-8">
            <div className="mx-auto mb-6 grid w-full max-w-6xl grid-cols-1 gap-4 md:grid-cols-3">
              <OverviewCard title="Active Issues">
                <div className="flex flex-col gap-2">
                  {(
                    [
                      ["Critical", totals.critical, "text-red-500"],
                      ["Warning", totals.warning, "text-yellow-400"],
                    ] as const
                  ).map(([label, value, tone]) => (
                    <div key={label} className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        {label === "Critical" ? (
                          <CircleAlert className={cn("h-5 w-5", tone)} />
                        ) : (
                          <AlertTriangle className={cn("h-5 w-5", tone)} />
                        )}
                        <span className="text-sm leading-5 text-white/60">{label}</span>
                      </span>
                      <span className="flex items-center gap-6 pl-4">
                        <span className="block font-medium">{value}</span>
                        <span className="flex items-baseline gap-2">
                          <span className="block text-xs font-light leading-4 text-white/60">MTTR</span>
                          <span className="block max-w-[92px] text-right text-xs leading-4 text-white/80">
                            {mttr[label] === null ? "—" : formatMttr(mttr[label])}
                          </span>
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              </OverviewCard>

              <OverviewCard
                title="Calls Impacted"
                header={
                  <div className="flex h-6 items-center rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
                    {(["1h", "24h", "7d"] as const).map((range) => (
                      <button
                        key={range}
                        type="button"
                        onClick={() => setImpactWindow(range)}
                        className={cn(
                          "block h-full cursor-pointer rounded-md px-3 text-xs leading-4 transition-colors",
                          impactWindow === range
                            ? "bg-neutral-900 font-medium text-white shadow-sm"
                            : "text-white/60 hover:text-white/80",
                        )}
                      >
                        {range}
                      </button>
                    ))}
                  </div>
                }
              >
                {impacted === 0 ? (
                  <div className="flex h-20 w-full items-center justify-center rounded-md border border-dashed border-zinc-800 bg-zinc-900/50">
                    <span className="block text-sm leading-5 text-white/40">
                      No impacted calls in this time range
                    </span>
                  </div>
                ) : (
                  <div className="flex h-20 items-end gap-1">
                    {issues.slice(0, 12).map((issue) => (
                      <span
                        key={issue.id}
                        title={`${issue.summary} · ${issue.callsImpacted} calls`}
                        style={{ height: `${Math.max(8, (issue.callsImpacted / Math.max(1, totals.callsImpacted)) * 100)}%` }}
                        className="w-full rounded-sm bg-teal-500/50"
                      />
                    ))}
                  </div>
                )}
                <div className="mt-3 flex items-end justify-between">
                  <span className="block text-lg leading-7">{impacted}</span>
                  <span className="block text-xs font-medium leading-4 text-white/60">
                    Total Calls {impactedTotal.toLocaleString("en-US")}
                  </span>
                </div>
              </OverviewCard>

              <OverviewCard title="Active Issues by Category">
                {/* Two columns, matching the four monitor categories. */}
                <div className="grid grid-cols-2 gap-x-6 gap-y-3">
                  {ISSUE_CATEGORIES.map((label) => (
                    <div key={label} className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <CategoryIcon category={label} />
                        <span className="text-xs font-medium leading-4 text-white/60">{label}</span>
                      </span>
                      <span className="block text-lg leading-7">{totals.byCategory[label]}</span>
                    </div>
                  ))}
                </div>
              </OverviewCard>
            </div>
          </div>

          {/* Table */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="sticky top-0 z-20 flex h-[52px] shrink-0 items-center gap-4 border-b border-zinc-800 bg-neutral-900 px-4">
              <div className="relative flex flex-1 items-center gap-2">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
                <input
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(0);
                  }}
                  placeholder="Search Issues"
                  aria-label="Search Issues"
                  className="h-8 w-full max-w-sm rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-9 pr-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              <table className="w-full border-collapse text-sm leading-5">
                <thead>
                  <tr className="border-b border-zinc-800 bg-black align-middle">
                    <th className="h-12 w-10 pl-4 pr-0 text-left align-middle">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={allSelected}
                        aria-label="Select all"
                        onClick={() =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (allSelected) pageRows.forEach((issue) => next.delete(issue.id));
                            else pageRows.forEach((issue) => next.add(issue.id));
                            return next;
                          })
                        }
                        className="cursor-pointer"
                      >
                        <Checkbox on={allSelected} />
                      </button>
                    </th>
                    {["Status", "Summary", "Severity", "Last Seen", "Age", "Calls Impacted"].map((label) => (
                      <th
                        key={label}
                        className="h-12 pl-4 pr-0 text-left align-middle font-medium text-zinc-400"
                      >
                        {label}
                      </th>
                    ))}
                    <th className="h-12 pl-4 pr-4 text-left align-middle font-medium text-zinc-400">
                      <div className="flex items-center gap-2">
                        <span>Frequency</span>
                        <div className="flex h-6 items-center rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
                          {(["24h", "7d"] as FrequencyWindow[]).map((range) => (
                            <button
                              key={range}
                              type="button"
                              onClick={() => setFrequencyWindow(range)}
                              className={cn(
                                "cursor-pointer rounded px-2 text-xs leading-4 transition-colors",
                                frequencyWindow === range
                                  ? "bg-neutral-900 font-medium text-white"
                                  : "text-white/60 hover:text-white/80",
                              )}
                            >
                              {range}
                            </button>
                          ))}
                        </div>
                      </div>
                    </th>
                    <th className="h-12 w-12 pr-4" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((issue) => (
                    <tr
                      key={issue.id}
                      onClick={() => router.push(`/monitoring/issues/${issue.monitorId}`)}
                      className="cursor-pointer border-b border-zinc-800 align-middle transition-colors hover:bg-white/[0.04]"
                    >
                      <td className="py-2 pl-4 pr-0 align-middle" onClick={(event) => event.stopPropagation()}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={selected.has(issue.id)}
                          aria-label={`Select ${issue.summary}`}
                          onClick={() =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (next.has(issue.id)) next.delete(issue.id);
                              else next.add(issue.id);
                              return next;
                            })
                          }
                          className="cursor-pointer"
                        >
                          <Checkbox on={selected.has(issue.id)} />
                        </button>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <StatusPill status={stateOf(issue.id).status} />
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="flex items-center gap-2">
                          <CategoryIcon category={issue.category} size="xs" />
                          <span className="block max-w-[240px] truncate text-white/90" title={issue.summary}>
                            {issue.summary}
                          </span>
                        </span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <SeverityCell severity={issue.severity} />
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="whitespace-nowrap text-white/60">{formatAge(issue.lastSeen, " ago")}</span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="whitespace-nowrap text-white/60">{formatAge(issue.firstSeen)}</span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="flex items-baseline gap-1">
                          <span className="text-white/90">{issue.callsImpacted}</span>
                          <span className="text-xs text-white/40">
                            /{issue.callsInWindow} (
                            {issue.callsInWindow === 0
                              ? 0
                              : Math.round((issue.callsImpacted / issue.callsInWindow) * 100)}
                            %)
                          </span>
                        </span>
                      </td>
                      <td className="py-2 pl-3 pr-4 align-middle">
                        {/* Bars follow the Frequency window: 24 hourly, or 7 daily. */}
                        <span className={cn("flex h-6 items-end", frequencyWindow === "24h" ? "gap-[2px]" : "gap-1")}>
                          {issue.buckets.map((bucket) => (
                            <span
                              key={bucket.at}
                              title={`${bucket.count} call${bucket.count === 1 ? "" : "s"}`}
                              style={{ height: `${Math.max(10, (bucket.count / maxBar) * 100)}%` }}
                              className={cn(
                                "rounded-sm",
                                frequencyWindow === "24h" ? "w-1" : "w-2.5",
                                bucket.count === 0
                                  ? "bg-white/10"
                                  : issue.severity === "Critical"
                                    ? "bg-red-500/80"
                                    : "bg-yellow-400/80",
                              )}
                            />
                          ))}
                        </span>
                      </td>
                      <td className="py-2 pl-3 pr-4 align-middle" onClick={(event) => event.stopPropagation()}>
                        <RowMenu
                          status={stateOf(issue.id).status}
                          onView={() => router.push(`/monitoring/issues/${issue.monitorId}`)}
                          onCopy={() => {
                            navigator.clipboard?.writeText(issue.monitorId);
                            show("Issue ID copied", "The issue ID is on your clipboard.");
                          }}
                          onStatus={(next) => {
                            setStatus(issue.id, next);
                            show(
                              next === "Resolved"
                                ? "Issue marked resolved"
                                : next === "Acknowledged"
                                  ? "Issue acknowledged"
                                  : "Issue re-opened",
                              next === "Resolved"
                                ? "The issue has been marked resolved."
                                : next === "Acknowledged"
                                  ? "The issue is acknowledged and still being tracked."
                                  : "The issue is being tracked again.",
                            );
                          }}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {!hydrated ? null : pageRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <ShieldCheck className="h-10 w-10 text-zinc-600" strokeWidth={1.5} />
                  <p className="mt-4 text-sm font-medium text-white/80">No open issues</p>
                  <p className="mt-1 max-w-sm text-sm text-white/40">
                    {monitors.length === 0
                      ? "Turn on a monitor and anything it catches shows up here."
                      : "Nothing your active monitors watch for has happened in this window."}
                  </p>
                  {monitors.length === 0 ? (
                    <Link
                      href="/monitoring/monitors"
                      className="mt-5 flex h-9 items-center rounded-md bg-teal-500 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-400"
                    >
                      Configure Monitors
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Pagination */}
            <div className="sticky bottom-0 z-20 flex h-[52px] shrink-0 items-center justify-between border-t border-zinc-800 bg-neutral-900 px-4">
              <div className="flex items-center">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={safePage === 0}
                  onClick={() => setPage(Math.max(0, safePage - 1))}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="block min-w-16 text-center text-sm leading-5 text-white/60">
                  {safePage + 1} of {pageCount}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              <div ref={rowsRef} className="relative">
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={rowsOpen}
                  aria-label="Rows per page"
                  onClick={() => setRowsOpen((v) => !v)}
                  className="flex h-8 w-20 cursor-pointer items-center justify-between rounded-lg border border-zinc-800 px-3 text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  {rowsPerPage}
                  <ChevronDown className="h-4 w-4 text-white/50" />
                </button>
                {rowsOpen ? (
                  <div className="absolute bottom-full right-0 z-30 mb-1 w-20 overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
                    {ROWS_PER_PAGE.map((size) => (
                      <button
                        key={size}
                        type="button"
                        onClick={() => {
                          setRowsPerPage(size);
                          setPage(0);
                          setRowsOpen(false);
                        }}
                        className="w-full cursor-pointer px-3 py-1.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                      >
                        {size}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}
