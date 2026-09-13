"use client";

/**
 * The call detail dialog behind a row of the Calls table: the call's header, its
 * recording, and the seven tabs the live dashboard shows — Transcripts, Logs,
 * Analysis, Structured Outputs, Messages, Call Cost and Latency Summary.
 *
 * It opens centred over the page rather than as an edge drawer, so the call gets
 * the full width of the window on every screen size. Everything is derived from
 * the call's own record, so the cost split here adds up to the Cost column in
 * the table and to the Metrics charts.
 */

import { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  Bot,
  Braces,
  Check,
  ChevronDown,
  ChevronUp,
  CircleDollarSign,
  Clock,
  Cloud,
  Code2,
  Copy,
  Cpu,
  Download,
  Gauge,
  Info,
  LineChart,
  Link2,
  List,
  MessageSquare,
  Mic,
  PhoneOff,
  Search,
  ThumbsDown,
  Volume2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Checkbox } from "./log-primitives";
import { useDismiss } from "../assistants/panel-primitives";
import { formatCurrency, formatDuration } from "../metrics/metrics-aggregate";
import { RecordingPlayer } from "./RecordingPlayer";
import { dashboardCallToLogRow, LATENCY_STAGES,
  LATENCY_STAGE_COLOR,
  LATENCY_STAGE_HINT,
  LATENCY_STAGE_LABEL,
  LOG_CATEGORIES,
  LOG_LEVELS,
  buildCallDetail,
  formatClockTime,
  formatEventTime,
  formatOffset,
  formatShortClock,
  type CallDetail,
  type CallLogEvent,
  type LatencyStage,
  type LogCategory,
  type LogLevel,
} from "./call-detail-data";
import type { CostCategory } from "@/types/acalys-metrics";
import type { CallLogRow } from "@/types/acalys-logs";
import type { DashboardCall } from "@/lib/api/calls";

const TABS = [
  { name: "Transcripts", icon: MessageSquare },
  { name: "Logs", icon: List },
  { name: "Analysis", icon: LineChart },
  { name: "Structured Outputs", icon: Braces },
  { name: "Messages", icon: Code2 },
  { name: "Call Cost", icon: BarChart3 },
  { name: "Latency Summary", icon: Gauge },
] as const;

type Tab = (typeof TABS)[number]["name"];

/** Chip colours are kept desaturated so the tables stay readable at length. */
const LEVEL_CLASS: Record<LogLevel, string> = {
  Info: "bg-sky-500/[0.08] text-sky-300/75",
  Log: "bg-[#26262d] text-white/55",
  Warning: "bg-amber-500/[0.08] text-amber-300/75",
  Error: "bg-rose-500/[0.08] text-rose-300/80",
};

const CATEGORY_CLASS: Record<LogCategory, string> = {
  Transcriber: "bg-violet-500/[0.08] text-violet-300/75",
  Voice: "bg-sky-500/[0.08] text-sky-300/75",
  Model: "bg-emerald-500/[0.08] text-emerald-300/75",
  System: "bg-emerald-500/[0.08] text-emerald-300/75",
  Call: "bg-[#26262d] text-white/60",
};

const COST_ICON: Record<CostCategory, typeof Mic> = {
  stt: Mic,
  llm: Cpu,
  tts: Volume2,
  platform: Cloud,
};

const LATENCY_ICON: Record<LatencyStage, typeof Mic> = {
  fromTransport: Link2,
  transcriber: Mic,
  endpointing: Gauge,
  llm: Cpu,
  voice: Volume2,
  toTransport: Link2,
};

const CARD = "rounded-lg border border-[#2d2d35] bg-[#1e1e23] p-4";

/**
 * Hover/focus explainer. The bubble is absolutely positioned against the
 * wrapper, so it never disturbs the layout it sits in.
 */
function Tooltip({
  label,
  children,
  side = "top",
  align = "center",
  className,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
  side?: "top" | "bottom";
  /** Anchor the bubble away from whichever edge it would otherwise overrun. */
  align?: "center" | "start" | "end";
  className?: string;
}) {
  return (
    <span className={cn("group/tip relative inline-flex", className)} tabIndex={0}>
      {children}
      <span
        role="tooltip"
        className={cn(
          "pointer-events-none absolute z-50 hidden w-[230px] rounded-md border border-[#3a3a44] bg-[#26262d] px-2.5 py-2 text-left text-xs font-normal leading-relaxed text-white/80 shadow-xl group-hover/tip:block group-focus/tip:block",
          side === "top" ? "bottom-full mb-2" : "top-full mt-2",
          align === "center" && "left-1/2 -translate-x-1/2",
          align === "start" && "left-0",
          align === "end" && "right-0",
        )}
      >
        {label}
      </span>
    </span>
  );
}

/** Small copy-to-clipboard button that confirms in place. */
function CopyButton({ value, label, withText }: { value: string; label: string; withText?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        navigator.clipboard?.writeText(value);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      }}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 rounded text-white/35 transition-colors hover:bg-[#2e2e36] hover:text-white/80",
        withText ? "h-7 px-2 text-xs" : "h-6 w-6 justify-center",
      )}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-teal-400/80" /> : <Copy className="h-3.5 w-3.5" />}
      {withText ? (copied ? "Copied" : "Copy") : null}
    </button>
  );
}

const JSON_TOKEN_SOURCE = /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?)|(true|false|null)/
  .source;

/** Renders a JSON payload the way the dashboard colours it. */
function JsonBlock({
  value,
  className,
  copyLabel,
}: {
  value: unknown;
  className?: string;
  copyLabel?: string;
}) {
  const text = JSON.stringify(value, null, 2);
  const parts: React.ReactNode[] = [];
  // A fresh matcher per render — a shared global regex would carry `lastIndex`
  // between blocks.
  const token = new RegExp(JSON_TOKEN_SOURCE, "g");
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = token.exec(text)) !== null) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index));
    const [whole, key, str, num, literal] = match;
    if (key) {
      parts.push(
        <span key={match.index} className="text-sky-300/70">
          {key}
        </span>,
        ":",
      );
    } else if (str) {
      parts.push(
        <span key={match.index} className="text-orange-300/70">
          {str}
        </span>,
      );
    } else if (num) {
      parts.push(
        <span key={match.index} className="text-amber-300/70">
          {num}
        </span>,
      );
    } else if (literal) {
      parts.push(
        <span key={match.index} className="text-violet-300/70">
          {literal}
        </span>,
      );
    }
    cursor = match.index + whole.length;
  }
  parts.push(text.slice(cursor));

  return (
    <div className={cn("relative", className)}>
      <pre className="overflow-x-auto rounded-lg border border-[#2d2d35] bg-[#131317] p-3 pr-12 font-mono text-xs leading-5 text-white/60">
        {parts}
      </pre>
      {/* The copy button lives inside the block it copies, so there is never a
          question of which of two neighbouring payloads it belongs to. */}
      <span className="absolute right-2 top-2 rounded bg-[#1c1c21]/90">
        <CopyButton value={text} label={copyLabel ?? "Copy JSON"} withText />
      </span>
    </div>
  );
}

/** Multi-select used by the Level and Category filters. */
function CheckFilter({
  label,
  options,
  selected,
  onChange,
  renderOption,
}: {
  label: string;
  options: readonly string[];
  selected: string[];
  onChange: (next: string[]) => void;
  renderOption: (option: string) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex h-9 w-[150px] cursor-pointer items-center justify-between rounded-md border border-[#33333c] bg-[#1c1c21] px-3 text-sm transition-colors hover:border-[#45454f]",
          selected.length > 0 ? "text-white/85" : "text-white/55",
        )}
      >
        {selected.length > 0 ? `${label} (${selected.length})` : label}
        <ChevronDown className={cn("h-4 w-4 text-white/40 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-40 mt-1 w-[170px] rounded-md border border-[#36363f] bg-[#212127] py-1 shadow-xl">
          {options.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() =>
                onChange(selected.includes(option) ? selected.filter((o) => o !== option) : [...selected, option])
              }
              className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-[#26262d]"
            >
              <Checkbox on={selected.includes(option)} />
              {renderOption(option)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The nested inspector for one log event: Fields and JSON. */
function EventInspector({
  event,
  onClose,
  onPrev,
  onNext,
}: {
  event: CallLogEvent;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  const [tab, setTab] = useState<"Fields" | "JSON">("Fields");
  const [filter, setFilter] = useState("");

  const fields: [string, string][] = [
    ["time", formatEventTime(event.at)],
    ["level", event.level.toUpperCase()],
    ["body", event.body],
    ...Object.entries(event.attributes).map(([key, value]): [string, string] => [
      `attributes.${key}`,
      String(value),
    ]),
  ];

  const json = {
    id: event.id,
    level: event.severityNumber * 2,
    time: event.at,
    timestamp: event.at * 1_000_000,
    severityText: event.level.toUpperCase(),
    severityNumber: event.severityNumber,
    body: event.body,
    attributes: event.attributes,
  };

  const rows = fields.filter(
    ([key, value]) =>
      filter.trim() === "" ||
      key.toLowerCase().includes(filter.trim().toLowerCase()) ||
      value.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    /* Docked beside the log list on wide screens; over it on narrow ones. */
    <div className="absolute inset-0 z-20 flex flex-col border-[#2d2d35] bg-[#17171a] lg:static lg:w-[44%] lg:shrink-0 lg:border-l">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#2d2d35] px-4 py-3">
        <h3 className="truncate text-sm font-medium">Event / {formatEventTime(event.at)}</h3>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label="Previous event"
            onClick={onPrev}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-[#2e2e36] hover:text-white/85"
          >
            <ChevronUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="Next event"
            onClick={onNext}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-[#2e2e36] hover:text-white/85"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="Close event"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-[#2e2e36] hover:text-white/85"
          >
            <X className="h-4 w-4" />
          </button>
        </span>
      </div>

      <div className="flex shrink-0 gap-6 border-b border-[#2d2d35] px-4">
        {(["Fields", "JSON"] as const).map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setTab(name)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 py-2.5 text-sm transition-colors",
              tab === name
                ? "border-teal-500/70 font-medium text-white/90"
                : "border-transparent text-white/50 hover:text-white/80",
            )}
          >
            {name}
          </button>
        ))}
      </div>

      {tab === "Fields" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="relative shrink-0 p-3">
            <Search className="pointer-events-none absolute left-6 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter Fields"
              aria-label="Filter Fields"
              className="h-9 w-full rounded-md border border-[#33333c] bg-[#121215] pl-9 pr-3 text-sm text-white/85 outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-600/60"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="sticky top-0 grid grid-cols-[minmax(120px,200px)_1fr] border-b border-[#2d2d35] bg-[#17171a] px-4 py-2 text-xs uppercase tracking-wide text-white/40">
              <span>Key</span>
              <span>Value</span>
            </div>
            {rows.map(([key, value]) => (
              <div
                key={key}
                className="group grid grid-cols-[minmax(120px,200px)_1fr] items-start gap-3 border-b border-[#27272e] px-4 py-2.5"
              >
                <span className="truncate text-sm text-white/55">{key}</span>
                <span className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 break-all text-sm text-white/80">{value}</span>
                  <span className="opacity-0 transition-opacity group-hover:opacity-100">
                    <CopyButton value={value} label={`Copy ${key}`} />
                  </span>
                </span>
              </div>
            ))}
            {rows.length === 0 ? (
              <p className="py-8 text-center text-sm text-white/45">No fields match that filter.</p>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-4">
          <JsonBlock value={json} />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

type CallArtifact = NonNullable<DashboardCall["artifact"]>;

/** One extracted value, rendered by what it IS rather than stringified into a line. */
function ResultValue({ value }: { value: unknown }) {
  if (typeof value === "boolean") {
    return (
      <span className={cn("text-sm font-medium", value ? "text-teal-300" : "text-white/60")}>
        {value ? "true" : "false"}
      </span>
    );
  }
  if (value === null || value === undefined) {
    return <span className="text-sm italic text-white/45">Not established by the conversation</span>;
  }
  if (typeof value === "number") return <span className="text-sm font-medium text-white">{value}</span>;
  if (typeof value === "string") return <span className="text-sm text-white">{value}</span>;
  // Objects and arrays keep their shape: flattening them into one line is how a structured
  // output stops being structured.
  return <JsonBlock value={value} className="mt-1" />;
}

function OutputCard({
  name,
  tone,
  badge,
  children,
}: {
  name: string;
  tone: "succeeded" | "skipped" | "failed" | "pending";
  badge: string;
  children: React.ReactNode;
}) {
  const badgeClass = {
    succeeded: "bg-teal-500/10 text-teal-300",
    skipped: "bg-amber-500/10 text-amber-300",
    failed: "bg-rose-500/10 text-rose-300",
    pending: "bg-white/10 text-white/60",
  }[tone];
  return (
    <section className="rounded-lg border border-[#33333c] bg-[#121215] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="font-mono text-sm text-white/85">{name}</span>
        <span className={cn("rounded-full px-2 py-0.5 text-[11px]", badgeClass)}>{badge}</span>
      </div>
      <div className="mt-1.5">{children}</div>
    </section>
  );
}

/**
 * A call's structured outputs, in the four states they can actually be in.
 *
 * Skipped is deliberately NOT shown as a failure: the customer configured a condition and it
 * did what it was asked to. Showing a blank result instead -- which is what one merged map
 * forces -- is how an operator concludes the extraction is broken.
 */
function StructuredOutputResults({ artifact }: { artifact?: CallArtifact }) {
  const succeeded = Object.entries(artifact?.structuredOutputs ?? {});
  const skipped = Object.entries(artifact?.skippedStructuredOutputs ?? {});
  const failed = Object.entries(artifact?.failedStructuredOutputs ?? {});
  const pending = Object.entries(artifact?.pendingStructuredOutputs ?? {});
  const total = succeeded.length + skipped.length + failed.length + pending.length;

  if (total === 0) {
    return (
      <p className="mt-3 rounded-lg border border-[#33333c] bg-[#121215] px-3 py-6 text-center text-sm text-white/45">
        No structured outputs ran for this call.
      </p>
    );
  }

  return (
    <div className="mt-3 space-y-2">
      {succeeded.map(([key, entry]) => (
        <OutputCard key={key} name={entry.name} tone="succeeded" badge="Extracted">
          <ResultValue value={entry.result} />
        </OutputCard>
      ))}
      {skipped.map(([key, entry]) => (
        <OutputCard key={key} name={entry.name} tone="skipped" badge="Skipped">
          <span className="text-sm text-white/60">{entry.reason}</span>
        </OutputCard>
      ))}
      {failed.map(([key, entry]) => (
        <OutputCard key={key} name={entry.name} tone="failed" badge="Failed">
          <span className="text-sm text-white/60">{entry.message}</span>
          <span className="mt-0.5 block font-mono text-[11px] text-white/35">{entry.failureCode}</span>
        </OutputCard>
      ))}
      {pending.map(([key, entry]) => (
        <OutputCard key={key} name={entry.name} tone="pending" badge="Processing">
          <span className="text-sm text-white/45">Extraction is still running for this call.</span>
        </OutputCard>
      ))}
      {artifact?.structuredOutputsLastUpdatedAt ? (
        <p className="pt-1 text-xs text-white/35">
          Last updated {formatClockTime(Date.parse(artifact.structuredOutputsLastUpdatedAt))}
        </p>
      ) : null}
    </div>
  );
}

export function CallDetailPanel({
  row,
  call,
  detail: providedDetail,
  onClose,
  onPrev,
  onNext,
}: {
  row?: CallLogRow;
  call?: DashboardCall | CallLogRow;
  /**
   * Pass a detail record to render it as-is — the seam an API response drops
   * into. Left out, it is derived from the row or call.
   */
  detail?: CallDetail;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const effectiveRow = useMemo(() => {
    if (row) return row;
    if (call) {
      if ("customerPhone" in call) return call as CallLogRow;
      return dashboardCallToLogRow(call as DashboardCall);
    }
    return null;
  }, [row, call]);

  const derived = useMemo(() => (effectiveRow ? buildCallDetail(effectiveRow) : null), [effectiveRow]);
  const detail = providedDetail ?? derived;
  /**
   * The call's own artifact, when the caller handed us a real API record.
   *
   * A `CallLogRow` is the table's projection and carries none, which is the honest answer for a
   * row that was never fetched in full -- the panel then shows "no structured outputs ran"
   * rather than inventing a value.
   */
  const artifact = call && "artifact" in call ? (call as DashboardCall).artifact : undefined;

  const [tab, setTab] = useState<Tab>("Transcripts");
  const [logQuery, setLogQuery] = useState("");
  const [levels, setLevels] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [autoScroll, setAutoScroll] = useState(true);
  const [openEvent, setOpenEvent] = useState<number | null>(null);
  const [messageQuery, setMessageQuery] = useState("");
  const [costMode, setCostMode] = useState<"Currency" | "Quantity">("Currency");
  const [hiddenCosts, setHiddenCosts] = useState<Set<string>>(new Set());
  /** Which cost slice the pointer is over, for the donut's centre readout. */
  const [hoveredCost, setHoveredCost] = useState<string | null>(null);

  // Escape closes the dialog wherever focus happens to be.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const events = useMemo(() => {
    if (!detail) return [];
    const needle = logQuery.trim().toLowerCase();
    return detail.events.filter(
      (event) =>
        (needle === "" ||
          event.body.toLowerCase().includes(needle) ||
          JSON.stringify(event.attributes).toLowerCase().includes(needle)) &&
        (levels.length === 0 || levels.includes(event.level)) &&
        (categories.length === 0 || categories.includes(event.category)),
    );
  }, [detail, logQuery, levels, categories]);

  const messages = useMemo(() => {
    if (!detail) return [];
    const needle = messageQuery.trim().toLowerCase();
    if (needle === "") return detail.messages;
    return detail.messages.filter((message) => message.message.toLowerCase().includes(needle));
  }, [detail, messageQuery]);

  if (!detail || !effectiveRow) return null;
  const activeRow = effectiveRow;

  const visibleCosts = detail.costs.filter((slice) => !hiddenCosts.has(slice.key));
  const hoveredSlice = visibleCosts.find((slice) => slice.key === hoveredCost) ?? null;
  const visibleTotal = visibleCosts.reduce((sum, slice) => sum + slice.amount, 0);
  const assistantShortId = `${activeRow.owner.id.slice(0, 4)}...${activeRow.owner.id.slice(-5)}`;
  const latencyTotal = LATENCY_STAGES.reduce((sum, stage) => sum + detail.avgLatency[stage], 0);

  return (
    <>
      <div aria-hidden onClick={onClose} className="scrim-fade-in fixed inset-0 z-[80] bg-black/70" />

      <div className="pointer-events-none fixed inset-0 z-[90] flex items-center justify-center p-0 sm:p-4 lg:p-6">
        <section
          role="dialog"
          aria-modal="true"
          aria-label="Call details"
          className="modal-rise-in pointer-events-auto flex h-full max-h-full w-full max-w-[1280px] flex-col overflow-hidden border border-[#33333c] bg-[#1a1a1e] shadow-[0_24px_70px_-20px_rgba(0,0,0,0.9)] sm:h-[94vh] sm:rounded-xl"
        >
          {/* Header — a slightly raised title bar, the way a window reads. */}
          <div className="flex shrink-0 flex-wrap items-start justify-between gap-x-6 gap-y-3 border-b border-[#2d2d35] bg-[#202025] px-4 py-4 sm:px-6">
            <div className="min-w-0">
              <h2 className="truncate text-base font-medium text-white/90">{detail.title}</h2>
              <div className="mt-2 space-y-1 text-sm">
                <p className="flex flex-wrap items-center gap-1.5 text-white/45">
                  Call ID:
                  <span className="font-mono text-white/70">{activeRow.shortId}</span>
                  <CopyButton value={activeRow.id} label="Copy call id" />
                  <button
                    type="button"
                    aria-label="Share link"
                    title="Share link"
                    onClick={() => navigator.clipboard?.writeText(`${window.location.origin}/logs?call=${activeRow.id}`)}
                    className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/35 transition-colors hover:bg-[#2e2e36] hover:text-white/80"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                  </button>
                </p>
                <p className="flex flex-wrap items-center gap-1.5 text-white/45">
                  <Bot className="h-3.5 w-3.5 text-white/35" />
                  {activeRow.owner.kind === "squad" ? "Squad Name:" : "Assistant Name:"}
                  <span className="text-teal-300/75">{activeRow.owner.name}</span>
                  <span className="rounded border border-[#36363f] px-1 font-mono text-[10px] text-white/50">
                    {activeRow.owner.version}
                  </span>
                  <span className="text-white/25">·</span>
                  <span className="font-mono text-xs text-white/55">{assistantShortId}</span>
                  <CopyButton value={activeRow.owner.id} label="Copy assistant id" />
                </p>
                <p className="flex flex-wrap items-center gap-1.5 text-white/45">
                  <PhoneOff className="h-3.5 w-3.5 text-white/35" />
                  Ended: <span className="text-white/75">{detail.endedReasonLabel}</span>
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-col items-end gap-1.5">
              <div className="flex items-center gap-2">
                <span className="flex items-center gap-1.5 text-sm text-white/70">
                  <CircleDollarSign className="h-3.5 w-3.5 text-white/35" />
                  Cost: {formatCurrency(detail.totalCost)}
                </span>
                <button
                  type="button"
                  aria-label="Previous call"
                  title="Previous call"
                  disabled={!onPrev}
                  onClick={onPrev}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-[#2e2e36] hover:text-white/85 disabled:cursor-not-allowed disabled:opacity-25"
                >
                  <ChevronUp className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label="Next call"
                  title="Next call"
                  disabled={!onNext}
                  onClick={onNext}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-[#2e2e36] hover:text-white/85 disabled:cursor-not-allowed disabled:opacity-25"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label="Close call details"
                  title="Close (Esc)"
                  onClick={onClose}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-white/50 transition-colors hover:bg-[#2e2e36] hover:text-white/90"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <span className="flex items-center gap-1.5 text-sm text-white/50">
                <Clock className="h-3.5 w-3.5 text-white/35" />
                Duration: {formatDuration((activeRow.durationSec ?? 0))}
              </span>
            </div>
          </div>

          {/* Recording */}
          <div className="shrink-0 px-4 py-4 sm:px-6">
            <RecordingPlayer waveform={detail.waveform} durationSec={(activeRow.durationSec ?? 0)} />
          </div>

          {/* Tabs */}
          <div className="hide-scrollbar flex shrink-0 gap-5 overflow-x-auto border-b border-[#2d2d35] px-4 sm:px-6">
            {TABS.map(({ name, icon: Icon }) => (
              <button
                key={name}
                type="button"
                onClick={() => setTab(name)}
                className={cn(
                  "-mb-px flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 pb-3 pt-1 text-sm transition-colors",
                  tab === name
                    ? "border-teal-500/70 font-medium text-white/90"
                    : "border-transparent text-white/50 hover:text-white/80",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {name}
              </button>
            ))}
          </div>

          <div className="relative flex min-h-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {/* Transcripts */}
              {tab === "Transcripts" ? (
                <div className="min-h-0 flex-1 space-y-5 overflow-auto px-4 py-6 sm:px-6">
                  {detail.transcript.map((turn) =>
                    turn.role === "assistant" ? (
                      <div key={turn.id} className="max-w-[min(560px,72%)]">
                        <div className="rounded-lg border border-[#2d2d35] bg-[#232329] px-3 py-2">
                          <p className="text-xs text-teal-300/70">{turn.speaker}</p>
                          <p className="mt-0.5 text-sm leading-6 text-white/80">{turn.text}</p>
                        </div>
                        <div className="mt-1 flex items-center gap-2">
                          <span className="font-mono text-[11px] text-teal-300/55">
                            {formatClockTime(turn.at)} ({formatOffset(turn.secondsFromStart)})
                          </span>
                          <button
                            type="button"
                            aria-label="Mark turn as unhelpful"
                            title="Mark as unhelpful"
                            className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-white/25 transition-colors hover:bg-[#2e2e36] hover:text-white/70"
                          >
                            <ThumbsDown className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div key={turn.id} className="ml-auto max-w-[min(560px,72%)]">
                        <div className="rounded-lg border border-[#2d2d35] bg-[#232329] px-3 py-2">
                          <p className="text-xs text-amber-300/70">User</p>
                          <p className="mt-0.5 text-sm leading-6 text-white/80">{turn.text}</p>
                        </div>
                        <p className="mt-1 text-right font-mono text-[11px] text-violet-300/55">
                          {formatClockTime(turn.at)} ({formatOffset(turn.secondsFromStart)})
                        </p>
                      </div>
                    ),
                  )}

                  <div className="flex justify-center pt-2">
                    <span className="flex items-center gap-2 rounded-lg border border-[#2d2d35] bg-[#1c1c21] px-3 py-1.5 text-sm">
                      <PhoneOff className="h-3.5 w-3.5 text-rose-400/70" />
                      <span className="text-white/75">{detail.endedLabel}</span>
                      <span className="font-mono text-xs text-white/35">{formatShortClock(detail.endedAt)}</span>
                    </span>
                  </div>
                </div>
              ) : null}

              {/* Logs */}
              {tab === "Logs" ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="shrink-0 space-y-3 px-4 py-4 sm:px-6">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="relative min-w-[200px] flex-1">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35" />
                        <input
                          value={logQuery}
                          onChange={(e) => setLogQuery(e.target.value)}
                          placeholder="Search logs"
                          aria-label="Search logs"
                          className="h-9 w-full rounded-md border border-[#33333c] bg-[#121215] pl-9 pr-3 text-sm text-white/85 outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-600/60"
                        />
                      </div>
                      <span className="flex shrink-0 items-center gap-3">
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-white/60">
                          Auto-scroll
                          <button
                            type="button"
                            role="switch"
                            aria-checked={autoScroll}
                            aria-label="Auto-scroll"
                            onClick={() => setAutoScroll((v) => !v)}
                            className={cn(
                              "relative h-5 w-9 shrink-0 cursor-pointer rounded-full border transition-colors",
                              autoScroll ? "border-teal-700/70 bg-teal-700/80" : "border-[#3a3a44] bg-[#2a2a31]",
                            )}
                          >
                            <span
                              className={cn(
                                "absolute top-0.5 h-4 w-4 rounded-full bg-white/85 transition-all",
                                autoScroll ? "left-[18px]" : "left-0.5",
                              )}
                            />
                          </button>
                        </label>
                        <button
                          type="button"
                          className="flex h-9 cursor-pointer items-center gap-1.5 rounded-md border border-[#33333c] px-3 text-sm text-white/70 transition-colors hover:border-[#45454f] hover:text-white/90"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Export
                        </button>
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <CheckFilter
                        label="Level"
                        options={LOG_LEVELS}
                        selected={levels}
                        onChange={setLevels}
                        renderOption={(option) => (
                          <span className={cn("rounded px-1.5 py-0.5 text-xs", LEVEL_CLASS[option as LogLevel])}>
                            {option}
                          </span>
                        )}
                      />
                      <CheckFilter
                        label="Category"
                        options={LOG_CATEGORIES}
                        selected={categories}
                        onChange={setCategories}
                        renderOption={(option) => (
                          <span className={cn("rounded px-1.5 py-0.5 text-xs", CATEGORY_CLASS[option as LogCategory])}>
                            {option}
                          </span>
                        )}
                      />
                      {levels.length + categories.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setLevels([]);
                            setCategories([]);
                          }}
                          className="cursor-pointer text-sm text-white/45 transition-colors hover:text-white/80"
                        >
                          Clear
                        </button>
                      ) : null}
                      <span className="ml-auto text-sm text-white/45">
                        {events.length} of {detail.events.length} logs
                      </span>
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 overflow-auto">
                    <div className="min-w-[620px]">
                      <div className="sticky top-0 z-10 grid grid-cols-[165px_86px_112px_1fr] gap-3 border-y border-[#2d2d35] bg-[#212127] px-4 py-2 text-xs uppercase tracking-wide text-white/45 sm:px-6">
                        <span>Time</span>
                        <span>Level</span>
                        <span>Category</span>
                        <span>Raw data</span>
                      </div>
                      {events.map((event, index) => (
                        <button
                          key={event.id}
                          type="button"
                          onClick={() => setOpenEvent(index)}
                          className={cn(
                            "grid w-full grid-cols-[165px_86px_112px_1fr] items-center gap-3 border-b border-[#27272e] px-4 py-2.5 text-left transition-colors hover:bg-[#1c1c21] sm:px-6",
                            openEvent === index && "bg-[#26262d]",
                          )}
                        >
                          <span className="font-mono text-xs text-white/60">{formatEventTime(event.at)}</span>
                          <span>
                            <span className={cn("rounded px-1.5 py-0.5 text-xs", LEVEL_CLASS[event.level])}>
                              {event.level}
                            </span>
                          </span>
                          <span>
                            <span className={cn("rounded px-1.5 py-0.5 text-xs", CATEGORY_CLASS[event.category])}>
                              {event.category}
                            </span>
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm text-white/75">{event.body}</span>
                            <span className="block truncate font-mono text-xs text-white/30">
                              {JSON.stringify(event.attributes)}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                    {events.length === 0 ? (
                      <p className="py-10 text-center text-sm text-white/45">No logs match these filters.</p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Analysis */}
              {tab === "Analysis" ? (
                <div className="min-h-0 flex-1 space-y-6 overflow-auto px-4 py-6 sm:px-6">
                  <section>
                    <h3 className="text-sm font-medium text-white/85">Summary</h3>
                    <p className="mt-2 text-sm leading-6 text-white/60">{detail.summary}</p>
                  </section>
                  <section>
                    <h3 className="text-sm font-medium text-white/85">Success Evaluation</h3>
                    <p className="mt-2 text-sm text-white/55">{detail.successEvaluation}</p>
                  </section>
                  <section>
                    <h3 className="text-sm font-medium text-white/85">Data</h3>
                    <p className="mt-1 text-sm text-white/45">This is the data extracted based on the Conversation.</p>
                    <JsonBlock value="N/A" className="mt-2" />
                  </section>
                  <section>
                    <h3 className="text-sm font-medium text-white/85">Metadata</h3>
                    <p className="mt-2 text-sm text-white/55">No Metadata Available</p>
                  </section>
                  <section>
                    <h3 className="text-sm font-medium text-white/85">Assistant Override Variable Values</h3>
                    <JsonBlock value={{}} className="mt-2" />
                  </section>
                </div>
              ) : null}

              {/* Structured Outputs */}
              {tab === "Structured Outputs" ? (
                <div className="min-h-0 flex-1 overflow-auto px-4 py-6 sm:px-6">
                  <h3 className="text-sm font-medium text-white/85">Structured outputs</h3>
                  <p className="mt-1 text-sm text-white/45">
                    These are the structured outputs extracted or skipped based on the conversation.
                  </p>
                  <StructuredOutputResults artifact={artifact} />
                </div>
              ) : null}

              {/* Messages */}
              {tab === "Messages" ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="relative shrink-0 px-4 py-4 sm:px-6">
                    <Search className="pointer-events-none absolute left-7 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35 sm:left-9" />
                    <input
                      value={messageQuery}
                      onChange={(e) => setMessageQuery(e.target.value)}
                      placeholder="Search in messages..."
                      aria-label="Search in messages"
                      className="h-9 w-full rounded-md border border-[#33333c] bg-[#121215] pl-9 pr-3 text-sm text-white/85 outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-600/60"
                    />
                  </div>
                  <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 pb-6 sm:px-6">
                    {messages.map((message) => (
                      <div key={message.index}>
                        <div className="mb-1.5 flex items-center gap-3 text-sm">
                          <span className="text-white/70">Message {message.index}</span>
                          <span className="text-white/45">{message.role}</span>
                          <span className="text-white/35">{formatClockTime(message.at)}</span>
                        </div>
                        <JsonBlock
                          copyLabel={`Copy message ${message.index}`}
                          value={
                            message.role === "system"
                              ? { role: message.role, time: message.at, message: message.message }
                              : message.role === "bot"
                                ? {
                                    role: message.role,
                                    time: message.at,
                                    source: "",
                                    endTime: message.endAt,
                                    message: message.message,
                                    duration: message.durationMs,
                                    assistantId: activeRow.owner.id,
                                    assistantName: activeRow.owner.name,
                                    secondsFromStart: message.secondsFromStart,
                                  }
                                : {
                                    role: message.role,
                                    time: message.at,
                                    endTime: message.endAt,
                                    message: message.message,
                                    duration: message.durationMs,
                                    metadata: { wordLevelConfidence: [] },
                                    secondsFromStart: message.secondsFromStart,
                                  }
                          }
                        />
                      </div>
                    ))}
                    {messages.length === 0 ? (
                      <p className="py-10 text-center text-sm text-white/45">No messages match that search.</p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Call Cost */}
              {tab === "Call Cost" ? (
                <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
                  <div className="flex items-center justify-between gap-4">
                    <h3 className="text-sm font-medium text-white/85">Cost Breakdown</h3>
                    <div className="flex h-8 items-center rounded-md border border-[#33333c] p-0.5">
                      {(["Currency", "Quantity"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setCostMode(mode)}
                          className={cn(
                            "h-full cursor-pointer rounded px-3 text-xs transition-colors",
                            costMode === mode
                              ? "bg-[#2e2e36] font-medium text-white/85"
                              : "text-white/50 hover:text-white/80",
                          )}
                        >
                          {mode}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className={CARD}>
                      <p className="text-xs text-white/45">Total Cost</p>
                      <p className="mt-1 font-mono text-xl tabular-nums text-white/90">
                        {formatCurrency(visibleTotal)}
                      </p>
                    </div>
                    <div className={CARD}>
                      <p className="text-xs text-white/45">Duration</p>
                      <p className="mt-1 font-mono text-xl tabular-nums text-white/90">
                        {formatDuration((activeRow.durationSec ?? 0))}
                      </p>
                    </div>
                    <div className={CARD}>
                      <p className="text-xs text-white/45">Categories</p>
                      <p className="mt-1 flex items-baseline gap-2 font-mono text-xl tabular-nums text-white/90">
                        {visibleCosts.length}
                        <span className="font-sans text-[11px] text-white/40">
                          of {detail.costs.length} visible
                        </span>
                      </p>
                    </div>
                  </div>

                  <div className="mt-5 grid grid-cols-1 items-center gap-6 md:grid-cols-[220px_1fr]">
                    {/* Donut of the visible categories. */}
                    <div className="relative mx-auto h-[180px] w-[180px]">
                      <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90">
                        <circle cx="60" cy="60" r="47" fill="none" stroke="#2e2e36" strokeWidth="18" />
                        {(() => {
                          let offset = 0;
                          const circumference = 2 * Math.PI * 47;
                          return visibleCosts.map((slice) => {
                            const fraction = visibleTotal === 0 ? 0 : slice.amount / visibleTotal;
                            const dash = fraction * circumference;
                            const active = hoveredCost === slice.key;
                            const circle = (
                              <circle
                                key={slice.key}
                                cx="60"
                                cy="60"
                                r="47"
                                fill="none"
                                stroke={slice.color}
                                strokeWidth={active ? 22 : 18}
                                strokeOpacity={hoveredCost === null || active ? 1 : 0.45}
                                strokeDasharray={`${dash} ${circumference - dash}`}
                                strokeDashoffset={-offset}
                                onMouseEnter={() => setHoveredCost(slice.key)}
                                onMouseLeave={() => setHoveredCost(null)}
                                className="cursor-help transition-[stroke-width,stroke-opacity]"
                              />
                            );
                            offset += dash;
                            return circle;
                          });
                        })()}
                      </svg>
                      {/* Hovering a slice swaps the centre for that slice's detail. */}
                      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
                        {hoveredSlice ? (
                          <>
                            <span className="font-mono text-lg tabular-nums text-white/90">
                              {costMode === "Currency" ? formatCurrency(hoveredSlice.amount) : hoveredSlice.quantityLabel}
                            </span>
                            <span className="text-[11px] leading-tight text-white/55">{hoveredSlice.longLabel}</span>
                            <span className="mt-0.5 font-mono text-[11px] text-white/40">
                              {hoveredSlice.share.toFixed(1)}% · {hoveredSlice.quantityLabel}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="font-mono text-xl tabular-nums text-white/90">
                              {costMode === "Currency" ? formatCurrency(visibleTotal) : visibleCosts.length}
                            </span>
                            <span className="text-xs text-white/40">
                              {costMode === "Currency" ? "Total Cost" : "Categories"}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div>
                      <ul>
                        {detail.costs.map((slice) => {
                          const on = !hiddenCosts.has(slice.key);
                          return (
                            <li
                              key={slice.key}
                              onMouseEnter={() => setHoveredCost(slice.key)}
                              onMouseLeave={() => setHoveredCost(null)}
                              className={cn(
                                "flex items-center gap-2.5 border-b border-[#27272e] px-1 py-2.5 text-sm transition-colors last:border-b-0",
                                hoveredCost === slice.key && "bg-[#232329]",
                              )}
                            >
                              <button
                                type="button"
                                aria-label={`Toggle ${slice.longLabel}`}
                                onClick={() =>
                                  setHiddenCosts((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(slice.key)) next.delete(slice.key);
                                    else next.add(slice.key);
                                    return next;
                                  })
                                }
                                className="cursor-pointer"
                              >
                                <Checkbox on={on} />
                              </button>
                              <span
                                aria-hidden
                                className="h-2 w-2 rounded-full"
                                style={{ background: slice.color, opacity: on ? 1 : 0.35 }}
                              />
                              <span className={cn("min-w-0 flex-1 truncate", on ? "text-white/75" : "text-white/35")}>
                                {slice.longLabel}
                              </span>
                              <span className="font-mono tabular-nums text-white/70">
                                {costMode === "Currency" ? formatCurrency(slice.amount) : slice.quantityLabel}
                              </span>
                              <span className="w-12 text-right font-mono text-xs tabular-nums text-white/35">
                                {slice.share.toFixed(1)}%
                              </span>
                            </li>
                          );
                        })}
                      </ul>

                      <h4 className="mt-5 text-sm font-medium text-white/85">Observations</h4>
                      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-white/55">
                        {detail.costs
                          .filter((slice) => slice.share > 0)
                          .sort((a, b) => b.share - a.share)
                          .slice(0, 3)
                          .map((slice) => (
                            <li key={slice.key}>
                              {slice.longLabel} contributes {slice.share.toFixed(1)}% ({formatCurrency(slice.amount)})
                            </li>
                          ))}
                      </ul>
                    </div>
                  </div>

                  <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    {visibleCosts.map((slice, index) => {
                      const Icon = COST_ICON[slice.key];
                      const tipAlign = index % 3 === 2 ? "right-0" : index % 3 === 0 ? "left-0" : "left-1/2 -translate-x-1/2";
                      return (
                        <div
                          key={slice.key}
                          onMouseEnter={() => setHoveredCost(slice.key)}
                          onMouseLeave={() => setHoveredCost(null)}
                          className={cn(CARD, "transition-colors", hoveredCost === slice.key && "border-[#3f3f4a]")}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <span className="flex min-w-0 items-center gap-2">
                              <span
                                aria-hidden
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ background: slice.color }}
                              />
                              <Icon className="h-3.5 w-3.5 shrink-0 text-white/40" />
                              <span className="truncate text-sm text-white/80">{slice.longLabel}</span>
                            </span>
                            <span className="shrink-0 font-mono text-sm tabular-nums text-white/70">
                              {costMode === "Currency" ? formatCurrency(slice.amount) : slice.quantityLabel}
                            </span>
                          </div>
                          <span className="group/tip relative mt-2.5 block h-1 w-full cursor-help overflow-visible rounded-full bg-[#32323a]">
                            <span
                              className="block h-full rounded-full"
                              style={{ width: `${Math.max(1, slice.share)}%`, background: slice.color }}
                            />
                            <span
                              role="tooltip"
                              className={cn(
                                "pointer-events-none absolute bottom-full z-50 mb-2 hidden w-[230px] rounded-md border border-[#3a3a44] bg-[#26262d] px-2.5 py-2 text-left text-xs leading-relaxed text-white/80 shadow-xl group-hover/tip:block",
                                tipAlign,
                              )}
                            >
                              <span className="block font-medium text-white/90">{slice.longLabel}</span>
                              <span className="block font-mono text-white/60">
                                {formatCurrency(slice.amount)} · {slice.share.toFixed(1)}% of {formatCurrency(detail.totalCost)} ·{" "}
                                {slice.quantityLabel}
                              </span>
                            </span>
                          </span>
                          <p className="mt-1.5 text-xs text-white/35">{slice.share.toFixed(1)}% of total</p>
                          <ul className="mt-3 space-y-1 text-xs text-white/50">
                            {slice.details.map((line) => (
                              <li key={line}>{line}</li>
                            ))}
                          </ul>
                        </div>
                      );
                    })}
                    {visibleCosts.length === 0 ? (
                      <p className="py-6 text-sm text-white/45">
                        Every category is hidden — switch one back on to see its breakdown.
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Latency Summary */}
              {tab === "Latency Summary" ? (
                <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
                  <h3 className="text-sm font-medium text-white/85">Latency Summary</h3>

                  <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className={CARD}>
                      <p className="text-xs text-white/45">Turns</p>
                      <p className="mt-1 font-mono text-xl tabular-nums text-white/90">{detail.turns}</p>
                    </div>
                    <div className={CARD}>
                      <p className="text-xs text-white/45">Avg Turn</p>
                      <p className="mt-1 font-mono text-xl tabular-nums text-white/90">{detail.avgTurnMs}ms</p>
                    </div>
                  </div>

                  <div className={cn(CARD, "mt-3")}>
                    <p className="text-sm text-white/80">Latency Breakdown</p>
                    {/* Each segment explains itself on hover. The bubble sits on the
                        wrapper, not on the tinted bar, so it never inherits its fade,
                        and it anchors to whichever side keeps it inside the dialog. */}
                    <div className="mt-3 flex h-2.5 w-full rounded-full bg-[#2a2a31]">
                      {LATENCY_STAGES.map((stage, index) => {
                        const pastHalf = index >= LATENCY_STAGES.length / 2;
                        return (
                          <span
                            key={stage}
                            className={cn(
                              "group/tip relative h-full cursor-help",
                              index === 0 && "rounded-l-full",
                              index === LATENCY_STAGES.length - 1 && "rounded-r-full",
                            )}
                            style={{
                              width: `${(detail.avgLatency[stage] / Math.max(1, latencyTotal)) * 100}%`,
                            }}
                          >
                            <span
                              aria-hidden
                              className="block h-full rounded-[inherit] transition-opacity group-hover/tip:opacity-75"
                              style={{ background: LATENCY_STAGE_COLOR[stage] }}
                            />
                            <span
                              role="tooltip"
                              className={cn(
                                "pointer-events-none absolute bottom-full z-50 mb-2 hidden w-[230px] rounded-md border border-[#3a3a44] bg-[#26262d] px-2.5 py-2 text-left text-xs leading-relaxed text-white/80 shadow-xl group-hover/tip:block",
                                pastHalf ? "right-0" : "left-0",
                              )}
                            >
                              <span className="block font-medium text-white/90">{LATENCY_STAGE_LABEL[stage]}</span>
                              {LATENCY_STAGE_HINT[stage]}
                              <span className="mt-1 block font-mono text-white/60">
                                {detail.avgLatency[stage]}ms ·{" "}
                                {((detail.avgLatency[stage] / Math.max(1, latencyTotal)) * 100).toFixed(1)}% of a turn
                              </span>
                            </span>
                          </span>
                        );
                      })}
                    </div>
                    <p className="mt-2 font-mono text-xs tabular-nums text-white/35">{latencyTotal}ms end to end</p>
                  </div>

                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    {LATENCY_STAGES.map((stage, index) => {
                      const Icon = LATENCY_ICON[stage];
                      // Cards sit in a three-wide grid; edge cards open inward.
                      const align = index % 3 === 2 ? "end" : index % 3 === 0 ? "start" : "center";
                      return (
                        <div key={stage} className={cn(CARD, "flex items-center justify-between gap-3")}>
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ background: LATENCY_STAGE_COLOR[stage] }}
                            />
                            <Icon className="h-3.5 w-3.5 shrink-0 text-white/40" />
                            <span className="min-w-0">
                              {/* Truncation lives on the text alone — an `overflow:hidden`
                                  ancestor would clip the tooltip away entirely. */}
                              <span className="flex items-center gap-1 text-sm text-white/80">
                                <span className="truncate">{LATENCY_STAGE_LABEL[stage]}</span>
                                <Tooltip
                                  align={align}
                                  label={
                                    <>
                                      <span className="block font-medium text-white/90">
                                        {LATENCY_STAGE_LABEL[stage]}
                                      </span>
                                      {LATENCY_STAGE_HINT[stage]}
                                      <span className="mt-1 block font-mono text-white/60">
                                        {detail.avgLatency[stage]}ms avg ·{" "}
                                        {((detail.avgLatency[stage] / Math.max(1, latencyTotal)) * 100).toFixed(1)}% of
                                        a turn
                                      </span>
                                    </>
                                  }
                                >
                                  <span className="flex h-5 w-5 cursor-help items-center justify-center rounded-full text-white/30 transition-colors hover:bg-[#2e2e36] hover:text-white/80">
                                    <Info className="h-3.5 w-3.5" aria-label={LATENCY_STAGE_HINT[stage]} />
                                  </span>
                                </Tooltip>
                              </span>
                              <span className="block text-xs text-white/35">Avg Latency</span>
                            </span>
                          </span>
                          <span className="shrink-0 rounded-md bg-[#2a2a31] px-2 py-1 font-mono text-sm tabular-nums text-white/80">
                            {detail.avgLatency[stage]}ms
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="mt-3 overflow-hidden rounded-lg border border-[#2d2d35]">
                    <div className="flex items-start justify-between gap-4 p-4">
                      <div>
                        <p className="text-sm text-white/80">Latency Per Turn</p>
                        <p className="text-xs text-white/40">Individual turn breakdown (all values in milliseconds)</p>
                      </div>
                      <span className="text-xs text-white/40">
                        {detail.latencyPerTurn.length} {detail.latencyPerTurn.length === 1 ? "turn" : "turns"}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[560px] text-sm">
                        <thead>
                          <tr className="border-y border-[#2d2d35] text-xs text-white/40">
                            <th className="px-4 py-2 text-left font-normal">Turn</th>
                            <th className="px-4 py-2 text-right font-normal">Total</th>
                            <th className="px-4 py-2 text-right font-normal">Transcriber</th>
                            <th className="px-4 py-2 text-right font-normal">Endpointing</th>
                            <th className="px-4 py-2 text-right font-normal">LLM</th>
                            <th className="px-4 py-2 text-right font-normal">Voice</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.latencyPerTurn.map((turn) => (
                            <tr
                              key={turn.turn}
                              className="border-b border-[#27272e] transition-colors last:border-b-0 hover:bg-[#1c1c21]"
                            >
                              <td className="px-4 py-2.5 text-white/60">#{turn.turn}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/85">
                                {turn.totalMs}ms
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/60">
                                {turn.transcriber}ms
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/60">
                                {turn.endpointing}ms
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/60">
                                {turn.llm}ms
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/60">
                                {turn.voice}ms
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {/* The event inspector docks beside the log list. */}
            {tab === "Logs" && openEvent !== null && events[openEvent] ? (
              <EventInspector
                event={events[openEvent]}
                onClose={() => setOpenEvent(null)}
                onPrev={() => setOpenEvent((prev) => Math.max(0, (prev ?? 0) - 1))}
                onNext={() => setOpenEvent((prev) => Math.min(events.length - 1, (prev ?? 0) + 1))}
              />
            ) : null}
          </div>
        </section>
      </div>
    </>
  );
}
