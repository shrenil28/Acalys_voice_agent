"use client";

/**
 * `/monitoring/issues/[id]` — one issue in full: what it cost in calls, when it
 * fired, the monitor and criteria behind it, and the calls it was raised from.
 *
 * The issue is recomputed from the monitor and the call history; only its
 * workflow state (acknowledged, resolved) is stored.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  PencilLine,
  PhoneCall,
  RotateCw,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useMonitors } from "@/features/monitoring/use-monitors";
import { useIssueStatus } from "@/features/monitoring/use-issue-status";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import {
  findIssue,
  formatAge,
  formatBucket,
  formatSpan,
  formatStamp,
  type FrequencyWindow,
  type Issue,
} from "./issues-data";
import { CategoryChip, SeverityChip, StatusPill, Toast, useToast } from "./issue-ui";

/** Collapsible section shell used by Analysis and Impacted Calls. */
function Section({
  title,
  action,
  children,
}: {
  title: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/30">
      <div className="flex items-center justify-between gap-3 px-5 py-4">
        <h2 className="text-base font-medium text-white/90">{title}</h2>
        <span className="flex items-center gap-3">
          {action}
          <button
            type="button"
            aria-label={open ? `Collapse ${title}` : `Expand ${title}`}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-white/[0.06] hover:text-white/85"
          >
            {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>
        </span>
      </div>
      {open ? <div className="border-t border-zinc-800 p-5">{children}</div> : null}
    </section>
  );
}

function RailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <span className="text-white/50">{label}</span>
      <span className="text-right text-white/85">{children}</span>
    </div>
  );
}

function RailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-zinc-800 px-5 py-4 last:border-b-0">
      <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-white/40">{title}</h3>
      {children}
    </section>
  );
}

/** The impact chart: one bar per bucket, each explaining itself on hover. */
function ImpactChart({ issue, window }: { issue: Issue; window: FrequencyWindow }) {
  const max = Math.max(1, ...issue.buckets.map((bucket) => bucket.count));
  return (
    <div className="rounded-lg border border-zinc-800 bg-black/20 p-4">
      <div className="flex h-[70px] items-end gap-1.5">
        {issue.buckets.map((bucket) => (
          <span key={bucket.at} className="group/bar relative flex h-full flex-1 items-end justify-center">
            <span
              className={cn(
                "w-full rounded-sm transition-colors",
                bucket.count > 0 ? "bg-red-500/80 group-hover/bar:bg-red-400" : "bg-white/10",
              )}
              style={{ height: bucket.count > 0 ? `${Math.max(12, (bucket.count / max) * 100)}%` : "3px" }}
            />
            <span
              role="tooltip"
              className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 hidden w-max -translate-x-1/2 rounded-md border border-zinc-700 bg-neutral-900 px-2.5 py-1.5 text-left text-xs shadow-xl group-hover/bar:block"
            >
              <span className="block font-medium text-white/90">
                {bucket.count} impacted {bucket.count === 1 ? "call" : "calls"}
              </span>
              <span className="block text-white/50">{formatBucket(bucket.at, window)}</span>
            </span>
          </span>
        ))}
      </div>
      <div className="mt-2 flex justify-between text-xs text-white/40">
        <span>{formatBucket(issue.windowStart, window)}</span>
        <span>{formatBucket((issue.windowStart + issue.windowEnd) / 2, window)}</span>
        <span>{formatBucket(issue.windowEnd, window)}</span>
      </div>
    </div>
  );
}

export function IssueDetailsView({ monitorId }: { monitorId: string }) {
  const { monitors, hydrated } = useMonitors();
  const { stateOf, setStatus } = useIssueStatus();
  const { toast, show, dismiss } = useToast();
  const [window_, setWindow] = useState<FrequencyWindow>("24h");
  const [copied, setCopied] = useState(false);
  /** Width of the detail rail, dragged from its left edge. */
  const [railWidth, setRailWidth] = useState(320);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      // The rail is anchored right, so its width is the distance to the edge.
      setRailWidth(Math.min(560, Math.max(260, globalThis.innerWidth - event.clientX)));
    };
    const onUp = () => setDragging(false);
    globalThis.addEventListener("pointermove", onMove);
    globalThis.addEventListener("pointerup", onUp);
    return () => {
      globalThis.removeEventListener("pointermove", onMove);
      globalThis.removeEventListener("pointerup", onUp);
    };
  }, [dragging]);

  const monitor = monitors.find((entry) => entry.id === monitorId) ?? null;
  const issue = useMemo(() => findIssue(monitors, monitorId, window_), [monitors, monitorId, window_]);

  if (!hydrated) {
    return <div className="h-full w-full bg-neutral-900" />;
  }

  if (!monitor || !issue) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-neutral-900 font-sans text-white">
        <p className="text-sm text-white/70">This issue is no longer open.</p>
        <p className="max-w-sm text-center text-sm text-white/40">
          Its monitor was paused, deleted, or has caught nothing in the selected window.
        </p>
        <Link
          href="/monitoring/issues"
          className="mt-2 flex h-9 items-center rounded-md border border-zinc-800 px-4 text-sm text-white/85 transition-colors hover:bg-zinc-800"
        >
          Back to Issues
        </Link>
      </div>
    );
  }

  const state = stateOf(issue.id);
  const resolved = state.status === "Resolved";
  const detectedAt = issue.firstSeen;
  const openMs = resolved
    ? Date.parse(state.resolvedAt ?? issue.lastSeen) - Date.parse(detectedAt)
    : issue.windowEnd - Date.parse(detectedAt);

  const assistantNames =
    monitor.assistantIds.length === 0
      ? ["All assistants"]
      : monitor.assistantIds.map(
          (id) => METRICS_ASSISTANTS.find((assistant) => assistant.id === id)?.name ?? "Unknown assistant",
        );

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-4 border-b border-zinc-800 px-4 py-4 md:px-6">
        <div className="flex min-w-0 items-start gap-4">
          <Link
            href="/monitoring/issues"
            className="mt-0.5 flex h-8 items-center gap-2 rounded-md px-2 text-sm text-white/60 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <ArrowLeft className="h-4 w-4" />
            Issues
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="truncate text-xl font-semibold">{issue.summary}</h1>
              <SeverityChip severity={issue.severity} />
              <StatusPill status={state.status} />
            </div>
            <p className="mt-1 flex items-center gap-1.5">
              <span className="font-mono text-xs text-white/45">{issue.monitorId}</span>
              <button
                type="button"
                aria-label="Copy issue id"
                onClick={() => {
                  navigator.clipboard?.writeText(issue.monitorId);
                  setCopied(true);
                  globalThis.setTimeout(() => setCopied(false), 1400);
                }}
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/35 transition-colors hover:bg-white/[0.06] hover:text-white/80"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-teal-400" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Link
            href={`/monitoring/monitors/${issue.monitorId}/edit`}
            className="flex h-9 items-center gap-2 rounded-md border border-zinc-800 px-3 text-sm text-white/85 transition-colors hover:bg-zinc-800"
          >
            <PencilLine className="h-3.5 w-3.5" />
            Edit Monitor
          </Link>
          {resolved ? (
            <button
              type="button"
              onClick={() => {
                setStatus(issue.id, "New");
                show("Issue re-opened", "The issue is being tracked again.");
              }}
              className="flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 px-3 text-sm text-white/85 transition-colors hover:bg-zinc-800"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Re-open
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setStatus(issue.id, "Resolved");
                show("Issue marked resolved", "The issue has been marked resolved.");
              }}
              className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <Check className="h-4 w-4" />
              Mark Resolved
            </button>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-auto lg:flex-row lg:overflow-hidden">
        {/* Main column */}
        <div className="min-w-0 flex-1 space-y-4 p-4 md:p-6 lg:overflow-auto">
          <section className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-base font-medium text-white/90">
                  <TrendingUp className="h-4 w-4 text-teal-400/80" />
                  Impact summary
                </h2>
                <p className="mt-1 text-sm text-white/50">
                  Calls affected by this monitor issue over the selected detection window.
                </p>
              </div>
              <span className="flex items-center gap-3">
                <span className="flex h-7 items-center rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
                  {(["24h", "7d"] as FrequencyWindow[]).map((range) => (
                    <button
                      key={range}
                      type="button"
                      onClick={() => setWindow(range)}
                      className={cn(
                        "h-full cursor-pointer rounded px-2.5 text-xs transition-colors",
                        window_ === range ? "bg-neutral-800 font-medium text-white" : "text-white/55 hover:text-white",
                      )}
                    >
                      {range}
                    </button>
                  ))}
                </span>
                <Link
                  href="/logs"
                  className="flex items-center gap-1.5 text-sm text-teal-400/90 transition-colors hover:text-teal-300"
                >
                  View in Call Logs
                  <ExternalLink className="h-3.5 w-3.5" />
                </Link>
              </span>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="rounded-lg border border-zinc-800 bg-black/20 p-4">
                <p className="flex items-center gap-2 text-sm text-white/55">
                  <PhoneCall className="h-3.5 w-3.5 text-white/40" />
                  Calls Impacted
                </p>
                <p className="mt-2 text-2xl font-semibold">{issue.callsImpacted}</p>
                <p className="mt-1 text-xs text-white/40">{issue.callsInWindow} total calls</p>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-black/20 p-4">
                <p className="flex items-center gap-2 text-sm text-white/55">
                  <TrendingUp className="h-3.5 w-3.5 text-white/40" />
                  Impact Rate
                </p>
                <p className="mt-2 text-2xl font-semibold">{Math.round(issue.impactRate * 100)}%</p>
                <p className="mt-1 text-xs text-white/40">of evaluated calls</p>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-black/20 p-4">
                <p className="flex items-center gap-2 text-sm text-white/55">
                  <Clock className="h-3.5 w-3.5 text-white/40" />
                  {resolved ? "Time to Resolve" : "Open For"}
                </p>
                <p className="mt-2 text-2xl font-semibold">{formatSpan(openMs)}</p>
                <p className="mt-1 text-xs text-white/40">{formatStamp(detectedAt)}</p>
              </div>
            </div>

            <div className="mt-4">
              <ImpactChart issue={issue} window={window_} />
            </div>
          </section>

          <Section title="Analysis">
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-zinc-800 bg-black/20 p-4">
              <span className="flex items-start gap-3">
                <Sparkles className="mt-0.5 h-4 w-4 text-teal-400/80" />
                <span>
                  <span className="block text-sm text-white/85">Recommended action</span>
                  <span className="block text-sm text-white/50">
                    Analyze this issue for likely causes and recommended next steps.
                  </span>
                </span>
              </span>
              <button
                type="button"
                disabled
                className="flex h-9 cursor-not-allowed items-center gap-2 rounded-md border border-zinc-800 px-3 text-sm text-white/35"
              >
                Analyze Issue
                <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-white/45">
                  Enterprise Only
                </span>
              </button>
            </div>
          </Section>

          <Section
            title={`${issue.calls.length} Impacted ${issue.calls.length === 1 ? "Call" : "Calls"}`}
            action={
              <Link
                href="/logs"
                className="flex items-center gap-1.5 text-sm text-teal-400/90 transition-colors hover:text-teal-300"
              >
                View in Call Logs
                <ExternalLink className="h-3.5 w-3.5" />
              </Link>
            }
          >
            <ul className="space-y-2">
              {issue.calls.slice(0, 25).map((call) => (
                <li key={call.id}>
                  <Link
                    href={`/logs?call=${call.id}`}
                    className="flex items-center justify-between gap-4 rounded-md border border-zinc-800/70 bg-black/20 px-3 py-2.5 transition-colors hover:border-zinc-700 hover:bg-white/[0.03]"
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-xs text-white/75">
                        {call.shortId}
                      </span>
                      <span className="truncate text-sm text-white/70">{formatStamp(call.startedAt)}</span>
                    </span>
                    <span className="shrink-0 text-sm text-white/40">{formatAge(call.startedAt, " ago")}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {issue.calls.length > 25 ? (
              <p className="mt-3 text-xs text-white/40">
                Showing the 25 most recent of {issue.calls.length} impacted calls.
              </p>
            ) : null}
          </Section>
        </div>

        {/* Drag handle — the rail is resizable from its left edge. */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize details panel"
          onPointerDown={() => setDragging(true)}
          className={cn(
            "hidden w-1 shrink-0 cursor-col-resize transition-colors lg:block",
            dragging ? "bg-teal-500/60" : "bg-transparent hover:bg-teal-500/30",
          )}
        />

        {/* Right rail */}
        <aside
          style={{ width: railWidth }}
          className="w-full shrink-0 border-t border-zinc-800 max-lg:!w-full lg:overflow-auto lg:border-l lg:border-t-0"
        >
          <RailSection title="Issue">
            <RailRow label="Status">
              <StatusPill status={state.status} />
            </RailRow>
          </RailSection>

          <RailSection title="Monitor">
            <RailRow label="Category">
              <CategoryChip category={issue.category} />
            </RailRow>
            <div className="py-1.5 text-sm">
              <p className="text-white/50">Description</p>
              <p className="mt-1 text-white/85">{monitor.description}</p>
            </div>
            <div className="py-1.5 text-sm">
              <p className="text-white/50">Assistants</p>
              <p className="mt-1.5 flex flex-wrap gap-1.5">
                {assistantNames.map((name) => (
                  <span key={name} className="rounded bg-teal-500/10 px-2 py-0.5 text-xs text-teal-300/90">
                    {name}
                  </span>
                ))}
              </p>
            </div>
          </RailSection>

          <RailSection title="Criteria">
            <p className="text-sm text-white/85">
              Trigger evaluates calls and fires when threshold of at least 1 is met.
            </p>
            <div className="mt-2">
              <RailRow label="Threshold">at least 1</RailRow>
              <RailRow label="Severity">
                <SeverityChip severity={issue.severity} />
              </RailRow>
            </div>
          </RailSection>

          <RailSection title="Timing">
            <RailRow label="Detected">{formatStamp(detectedAt)}</RailRow>
            <RailRow label="Status">{resolved ? "Resolved" : "Unresolved"}</RailRow>
            <RailRow label="Age">{formatSpan(issue.windowEnd - Date.parse(detectedAt))}</RailRow>
            <RailRow label="Updated">
              {formatStamp(state.updatedAt === "" ? issue.lastSeen : state.updatedAt)}
            </RailRow>
          </RailSection>

          <RailSection title="Impact">
            <RailRow label="Calls">
              <span className="text-teal-300/90">{issue.callsImpacted}</span>
              <span className="text-white/50"> of {issue.callsInWindow}</span>
            </RailRow>
            <RailRow label="Rate">{Math.round(issue.impactRate * 100)}%</RailRow>
            <Link
              href="/logs"
              className="mt-2 flex items-center gap-1.5 text-sm text-teal-400/90 transition-colors hover:text-teal-300"
            >
              View in Call Logs
              <ExternalLink className="h-3.5 w-3.5" />
            </Link>
          </RailSection>
        </aside>
      </div>

      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}
