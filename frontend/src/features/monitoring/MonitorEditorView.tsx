"use client";

/**
 * `/monitoring/monitors/new` and `/monitoring/monitors/[id]/edit` — the monitor
 * form as a page rather than a drawer: name, the assistants it covers, the
 * events it evaluates, and one or more escalation thresholds.
 *
 * Editing an existing monitor mounts exactly the same form, pre-filled.
 */

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  ChevronDown,
  Copy,
  Plus,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Server,
  TriangleAlert,
  Wrench,
  X,
  CircleAlert,
  Info,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../assistants/panel-primitives";
import { useMonitors } from "@/features/monitoring/use-monitors";
import {
  NOTIFIER_LABEL,
  NOTIFIER_PLACEHOLDER,
  useNotifiers,
  type Notifier,
  type NotifierKind,
} from "@/features/monitoring/use-notifiers";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import {
  CHECK_INTERVALS,
  LOOKBACK_WINDOWS,
  MONITOR_CATEGORIES,
  MONITOR_SEVERITIES,
  THRESHOLD_OPERATORS,
  THRESHOLD_UNITS,
  categoryOf,
  defaultThreshold,
  describeEvent,
  describeThreshold,
  emptyMonitorDraft,
  eventGroups,
  intervalLabel,
  type MonitorCategory,
  type MonitorDraft,
  type MonitorSeverity,
  type MonitorThreshold,
} from "@/types/acalys-monitor";
import { Toast, useToast } from "./issue-ui";

const CATEGORY_ICON: Record<MonitorCategory, typeof Wrench> = {
  Effectiveness: Sparkles,
  Compliance: ShieldCheck,
  Technical: Wrench,
  Infrastructure: Server,
};

const CATEGORY_TONE: Record<MonitorCategory, string> = {
  Effectiveness: "text-emerald-500",
  Compliance: "text-pink-500",
  Technical: "text-sky-500",
  Infrastructure: "text-orange-500",
};

const SEVERITY_ICON: Record<MonitorSeverity, { icon: typeof CircleAlert; tone: string }> = {
  Critical: { icon: CircleAlert, tone: "text-red-500" },
  Warning: { icon: TriangleAlert, tone: "text-yellow-400" },
  Info: { icon: Info, tone: "text-sky-400" },
};

const FIELD =
  "flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 text-sm text-white/85 transition-colors hover:border-zinc-700";

const MENU =
  "absolute left-0 top-full z-40 mt-1 w-full overflow-hidden rounded-md border border-zinc-800 bg-neutral-900 py-1 shadow-2xl";

const MENU_ITEM =
  "flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left text-sm text-white/85 transition-colors hover:bg-zinc-800";

/** Generic single-select used by the small inline dropdowns. */
function Select<T extends string>({
  value,
  options,
  onChange,
  className,
  width = "w-full",
  renderValue,
}: {
  value: T;
  options: { value: T; label: string; disabled?: boolean; badge?: string; icon?: React.ReactNode }[];
  onChange: (next: T) => void;
  className?: string;
  width?: string;
  renderValue?: (option: { value: T; label: string; icon?: React.ReactNode }) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const selected = options.find((option) => option.value === value) ?? options[0];

  return (
    <div ref={ref} className={cn("relative", width, className)}>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={FIELD}>
        <span className="flex min-w-0 items-center gap-2 truncate">
          {renderValue ? renderValue(selected) : (
            <>
              {selected?.icon}
              {selected?.label}
            </>
          )}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/45 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div role="listbox" className={MENU}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              disabled={option.disabled}
              onClick={() => {
                if (option.disabled) return;
                onChange(option.value);
                setOpen(false);
              }}
              className={cn(MENU_ITEM, option.disabled && "cursor-not-allowed text-white/35 hover:bg-transparent")}
            >
              <span className="flex items-center gap-2">
                {option.icon}
                {option.label}
              </span>
              <span className="flex items-center gap-2">
                {option.badge ? (
                  <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-amber-300/80">
                    {option.badge}
                  </span>
                ) : null}
                {option.value === value ? <Check className="h-4 w-4 text-white/70" /> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Assistants to monitor — chips plus a checkbox list. */
function AssistantPicker({
  assistantIds,
  onChange,
}: {
  assistantIds: string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const all = assistantIds.length === 0;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-sm transition-colors hover:border-zinc-700"
      >
        <span className="flex flex-wrap items-center gap-1.5">
          {all ? (
            <span className="flex items-center gap-1.5 rounded-full bg-teal-600/80 px-2.5 py-0.5 text-xs font-medium text-white">
              All Assistants
              <X
                className="h-3 w-3 opacity-70"
                onClick={(event) => {
                  event.stopPropagation();
                  onChange(METRICS_ASSISTANTS.map((assistant) => assistant.id));
                }}
              />
            </span>
          ) : (
            assistantIds.map((id) => (
              <span
                key={id}
                className="flex items-center gap-1.5 rounded-full bg-teal-600/80 px-2.5 py-0.5 text-xs font-medium text-white"
              >
                {METRICS_ASSISTANTS.find((assistant) => assistant.id === id)?.name ?? "Unknown"}
                <X
                  className="h-3 w-3 opacity-70"
                  onClick={(event) => {
                    event.stopPropagation();
                    onChange(assistantIds.filter((entry) => entry !== id));
                  }}
                />
              </span>
            ))
          )}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/45 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className={MENU}>
          <button type="button" onClick={() => onChange([])} className={MENU_ITEM}>
            All Assistants
            {all ? <Check className="h-4 w-4 text-white/70" /> : null}
          </button>
          <div className="my-1 border-t border-zinc-800" />
          {METRICS_ASSISTANTS.map((assistant) => (
            <button
              key={assistant.id}
              type="button"
              onClick={() =>
                onChange(
                  assistantIds.includes(assistant.id)
                    ? assistantIds.filter((entry) => entry !== assistant.id)
                    : [...assistantIds, assistant.id],
                )
              }
              className={MENU_ITEM}
            >
              {assistant.name}
              {assistantIds.includes(assistant.id) ? <Check className="h-4 w-4 text-white/70" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The grouped, searchable event picker. */
function EventPicker({ events, onChange }: { events: string[]; onChange: (next: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return eventGroups()
      .map((group) => ({
        ...group,
        events: group.events.filter(
          (entry) =>
            needle === "" ||
            entry.event.toLowerCase().includes(needle) ||
            entry.description.toLowerCase().includes(needle),
        ),
      }))
      .filter((group) => group.events.length > 0);
  }, [query]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-sm transition-colors hover:border-zinc-700"
      >
        <span className="flex flex-wrap items-center gap-1.5">
          {events.length === 0 ? (
            <span className="text-white/40">Select an event...</span>
          ) : (
            events.map((event) => (
              <span
                key={event}
                className="flex items-center gap-1.5 rounded-full bg-teal-600/80 px-2.5 py-0.5 text-xs font-medium text-white"
              >
                {event}
                <X
                  className="h-3 w-3 opacity-70"
                  onClick={(clickEvent) => {
                    clickEvent.stopPropagation();
                    onChange(events.filter((entry) => entry !== event));
                  }}
                />
              </span>
            ))
          )}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/45 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-40 mt-1 w-full overflow-hidden rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="relative border-b border-zinc-800">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search events..."
              aria-label="Search events"
              className="h-10 w-full bg-transparent pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[320px] overflow-auto py-1">
            {groups.map((group) => (
              <div key={group.group}>
                <p className="px-3 py-1.5 text-xs text-white/40">{group.group}</p>
                {group.events.map((entry) => (
                  <button
                    key={entry.event}
                    type="button"
                    onClick={() =>
                      onChange(
                        events.includes(entry.event)
                          ? events.filter((event) => event !== entry.event)
                          : [...events, entry.event],
                      )
                    }
                    className="flex w-full cursor-pointer items-start justify-between gap-3 px-5 py-2 text-left transition-colors hover:bg-zinc-800"
                  >
                    <span>
                      <span className="block text-sm text-white/90">{entry.event}</span>
                      <span className="block text-xs leading-relaxed text-white/45">{entry.description}</span>
                    </span>
                    {events.includes(entry.event) ? (
                      <Check className="mt-1 h-4 w-4 shrink-0 text-teal-400" />
                    ) : null}
                  </button>
                ))}
              </div>
            ))}
            {groups.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-white/45">No events match that search.</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Notifier multi-select with inline "create reusable …" actions. */
function NotifierPicker({
  selected,
  notifiers,
  onChange,
  onCreate,
}: {
  selected: string[];
  notifiers: Notifier[];
  onChange: (next: string[]) => void;
  onCreate: (kind: NotifierKind, value: string) => Notifier;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<NotifierKind | null>(null);
  const [draft, setDraft] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const matches = notifiers.filter(
    (notifier) => query.trim() === "" || notifier.value.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const commit = () => {
    if (!adding || draft.trim() === "") return;
    const notifier = onCreate(adding, draft.trim());
    onChange([...selected, notifier.id]);
    setDraft("");
    setAdding(null);
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-sm transition-colors hover:border-zinc-700"
      >
        <span className="flex flex-wrap items-center gap-1.5">
          {selected.length === 0 ? (
            <span className="text-white/40">Select notifiers</span>
          ) : (
            selected.map((id) => {
              const notifier = notifiers.find((entry) => entry.id === id);
              return (
                <span
                  key={id}
                  className="flex items-center gap-1.5 rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs text-white/85"
                >
                  {notifier ? `${NOTIFIER_LABEL[notifier.kind]}: ${notifier.value}` : "Removed notifier"}
                  <X
                    className="h-3 w-3 opacity-70"
                    onClick={(event) => {
                      event.stopPropagation();
                      onChange(selected.filter((entry) => entry !== id));
                    }}
                  />
                </span>
              );
            })
          )}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/45 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-40 mt-1 w-full overflow-hidden rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="relative border-b border-zinc-800">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search notifiers..."
              aria-label="Search notifiers"
              className="h-10 w-full bg-transparent pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <div className="max-h-[260px] overflow-auto py-1">
            <p className="px-3 py-1.5 text-xs text-white/40">Notifiers</p>
            {matches.length === 0 ? (
              <p className="px-3 pb-2 text-sm text-white/45">No reusable notifiers yet.</p>
            ) : (
              matches.map((notifier) => (
                <button
                  key={notifier.id}
                  type="button"
                  onClick={() =>
                    onChange(
                      selected.includes(notifier.id)
                        ? selected.filter((entry) => entry !== notifier.id)
                        : [...selected, notifier.id],
                    )
                  }
                  className={MENU_ITEM}
                >
                  <span>
                    <span className="text-white/50">{NOTIFIER_LABEL[notifier.kind]}: </span>
                    {notifier.value}
                  </span>
                  {selected.includes(notifier.id) ? <Check className="h-4 w-4 text-teal-400" /> : null}
                </button>
              ))
            )}

            <p className="px-3 py-1.5 text-xs text-white/40">Add new</p>
            {adding ? (
              <div className="flex items-center gap-2 px-3 pb-2">
                <input
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commit();
                    if (e.key === "Escape") setAdding(null);
                  }}
                  placeholder={NOTIFIER_PLACEHOLDER[adding]}
                  aria-label={`New ${NOTIFIER_LABEL[adding]} notifier`}
                  className="h-9 flex-1 rounded-md border border-zinc-800 bg-black/40 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-600"
                />
                <button
                  type="button"
                  onClick={commit}
                  className="flex h-9 cursor-pointer items-center rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
                >
                  Add
                </button>
              </div>
            ) : (
              (["email", "webhook", "slack"] as NotifierKind[]).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => {
                    setAdding(kind);
                    setDraft("");
                  }}
                  className={MENU_ITEM}
                >
                  <span className="flex items-center gap-2">
                    <Plus className="h-4 w-4 text-white/45" />
                    Create reusable {NOTIFIER_LABEL[kind]} notifier
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** One escalation threshold card. */
function ThresholdCard({
  threshold,
  index,
  notifiers,
  onChange,
  onRemove,
  onCreateNotifier,
}: {
  threshold: MonitorThreshold;
  index: number;
  notifiers: Notifier[];
  onChange: (next: MonitorThreshold) => void;
  onRemove: (() => void) | null;
  onCreateNotifier: (kind: NotifierKind, value: string) => Notifier;
}) {
  const patch = (next: Partial<MonitorThreshold>) => onChange({ ...threshold, ...next });

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-5">
      <div className="flex items-start justify-between gap-3">
        {index === 0 ? <h3 className="text-sm font-medium text-white/90">Default Threshold</h3> : <span />}
        {onRemove ? (
          <button
            type="button"
            aria-label="Remove threshold"
            onClick={onRemove}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/40 transition-colors hover:bg-white/[0.06] hover:text-white/85"
          >
            <X className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      <p className="mt-3 rounded-md bg-black/30 px-3 py-2.5 text-sm leading-relaxed text-white/60">
        {describeThreshold(threshold)}
      </p>

      <div className="mt-4 space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-white/70">Initial severity is</span>
          <Select<MonitorSeverity>
            width="w-[150px]"
            value={threshold.severity}
            onChange={(severity) => patch({ severity })}
            options={MONITOR_SEVERITIES.map((severity) => {
              const { icon: Icon, tone } = SEVERITY_ICON[severity];
              return {
                value: severity,
                label: severity,
                icon: <Icon className={cn("h-3.5 w-3.5", tone)} />,
              };
            })}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="text-white/70">Trigger when calls are</span>
          <Select
            width="w-[210px]"
            value={threshold.operator}
            onChange={(operator) => patch({ operator })}
            options={THRESHOLD_OPERATORS.map((entry) => ({ value: entry.value, label: entry.label }))}
          />
          <input
            type="number"
            min={0}
            value={threshold.value}
            onChange={(e) => patch({ value: Math.max(0, Number(e.target.value)) })}
            aria-label="Threshold value"
            className="h-10 w-[70px] rounded-md border border-zinc-800 bg-zinc-900/60 px-3 text-sm text-white outline-none transition-colors focus-visible:border-teal-600"
          />
          <Select
            width="w-[130px]"
            value={threshold.unit}
            onChange={(unit) => patch({ unit })}
            options={THRESHOLD_UNITS.map((entry) => ({ value: entry.value, label: entry.label }))}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="text-white/70">Frequency to check calls is</span>
          <Select
            width="w-[140px]"
            value={threshold.interval}
            onChange={(interval) => patch({ interval })}
            options={CHECK_INTERVALS.map((entry) => ({
              value: entry.value,
              label: entry.label,
              disabled: entry.enterprise,
              badge: entry.enterprise ? "Enterprise Only" : undefined,
            }))}
          />
          <span className="text-white/70">looking back</span>
          <Select
            width="w-[140px]"
            value={threshold.lookback}
            onChange={(lookback) => patch({ lookback })}
            options={LOOKBACK_WINDOWS.map((value) => ({ value, label: intervalLabel(value) }))}
          />
        </div>
      </div>

      <div className="mt-5 border-t border-zinc-800 pt-4">
        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-white/85">Send notifications:</span>
          <button
            type="button"
            role="switch"
            aria-checked={threshold.notify}
            aria-label="Send notifications"
            onClick={() => patch({ notify: !threshold.notify })}
            className={cn(
              "relative h-5 w-9 shrink-0 cursor-pointer rounded-full border transition-colors",
              threshold.notify ? "border-teal-600/70 bg-teal-600/80" : "border-zinc-700 bg-zinc-800",
            )}
          >
            <span
              className={cn(
                "absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all",
                threshold.notify ? "left-[18px]" : "left-0.5",
              )}
            />
          </button>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-white/45">
          Choose where this threshold sends alerts. New values become reusable notifiers when you save.{" "}
          <span className="text-teal-400/90">Manage notifiers.</span>
        </p>
        <div className="mt-3">
          {threshold.notify ? (
            <NotifierPicker
              selected={threshold.notifiers}
              notifiers={notifiers}
              onChange={(next) => patch({ notifiers: next })}
              onCreate={onCreateNotifier}
            />
          ) : (
            <>
              <div className="flex h-10 w-full items-center rounded-md border border-zinc-800 bg-zinc-900/30 px-3 text-sm text-white/30">
                Select notifiers
              </div>
              <p className="mt-1.5 text-xs text-white/35">
                Select notifiers or turn notifications off for this threshold.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

export function MonitorEditorView({ monitorId }: { monitorId?: string }) {
  const router = useRouter();
  const { monitors, hydrated, createMonitor, updateMonitor } = useMonitors();
  const { notifiers, createNotifier } = useNotifiers();

  const existing = monitorId ? (monitors.find((monitor) => monitor.id === monitorId) ?? null) : null;

  if (!hydrated) return <div className="h-full w-full bg-neutral-900" />;
  if (monitorId && !existing) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-neutral-900 font-sans text-white">
        <p className="text-sm text-white/70">That monitor no longer exists.</p>
        <button
          type="button"
          onClick={() => router.push("/monitoring/monitors")}
          className="flex h-9 cursor-pointer items-center rounded-md border border-zinc-800 px-4 text-sm text-white/85 transition-colors hover:bg-zinc-800"
        >
          Back to Monitors
        </button>
      </div>
    );
  }

  return (
    <MonitorForm
      key={existing?.id ?? "new"}
      monitorId={existing?.id ?? null}
      initial={existing ?? undefined}
      notifiers={notifiers}
      onCreateNotifier={createNotifier}
      onCancel={() => router.push("/monitoring/monitors")}
      onSave={(draft) => {
        if (existing) updateMonitor(existing.id, draft);
        else createMonitor(draft);
        router.push("/monitoring/monitors");
      }}
    />
  );
}

function MonitorForm({
  monitorId,
  initial,
  notifiers,
  onCreateNotifier,
  onCancel,
  onSave,
}: {
  monitorId: string | null;
  initial?: MonitorDraft;
  notifiers: Notifier[];
  onCreateNotifier: (kind: NotifierKind, value: string) => Notifier;
  onCancel: () => void;
  onSave: (draft: MonitorDraft) => void;
}) {
  const [draft, setDraft] = useState<MonitorDraft>(() => initial ?? emptyMonitorDraft());
  const [copied, setCopied] = useState(false);
  const { toast, show, dismiss } = useToast();

  const patch = (next: Partial<MonitorDraft>) => setDraft((current) => ({ ...current, ...next }));
  const valid = draft.name.trim() !== "" && draft.events.length > 0;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-zinc-800 px-6 py-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{monitorId ? "Edit Monitor" : "Create Monitor"}</h1>
          {monitorId ? (
            <p className="mt-0.5 flex items-center gap-1.5">
              <span className="font-mono text-xs text-white/40">{monitorId}</span>
              <button
                type="button"
                aria-label="Copy monitor id"
                onClick={() => {
                  navigator.clipboard?.writeText(monitorId);
                  setCopied(true);
                  globalThis.setTimeout(() => setCopied(false), 1400);
                }}
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/35 transition-colors hover:bg-white/[0.06] hover:text-white/80"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-teal-400" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-4">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer text-sm text-white/70 transition-colors hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!valid}
            onClick={() => {
              if (!valid) {
                show("Monitor incomplete", "Give the monitor a name and at least one event.");
                return;
              }
              onSave({
                ...draft,
                event: draft.events[0],
                category: draft.category,
                description: draft.description.trim() === "" ? describeEvent(draft.events[0]) : draft.description,
              });
            }}
            className={cn(
              "flex h-9 items-center gap-2 rounded-md px-4 text-sm font-medium transition-colors",
              valid
                ? "cursor-pointer bg-teal-600 text-white hover:bg-teal-500"
                : "cursor-not-allowed bg-teal-800/40 text-white/40",
            )}
          >
            <Save className="h-4 w-4" />
            Save
          </button>
        </div>
      </div>

      {/* Form */}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-[625px] px-4 py-8">
          <label className="block text-sm font-medium text-white/90">
            Monitor Name <span className="text-red-400">*</span>
          </label>
          <input
            value={draft.name}
            onChange={(e) => patch({ name: e.target.value })}
            placeholder="Enter name"
            className="mt-2 h-10 w-full rounded-md border border-zinc-800 bg-zinc-900/60 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/35 hover:border-zinc-700 focus-visible:border-teal-600"
          />

          <label className="mt-5 block text-sm font-medium text-white/90">Assistants to monitor</label>
          <div className="mt-2">
            <AssistantPicker assistantIds={draft.assistantIds} onChange={(next) => patch({ assistantIds: next })} />
          </div>

          {/* Evaluation */}
          <div className="mt-8 flex items-center gap-3">
            <span className="font-mono text-[11px] uppercase tracking-wider text-white/40">Evaluation</span>
            <span className="h-px flex-1 bg-zinc-800" />
          </div>

          <label className="mt-4 block text-sm font-medium text-white/90">
            What data category is this monitoring?
          </label>
          <div className="mt-2">
            <Select<MonitorCategory>
              value={draft.category}
              onChange={(category) => patch({ category })}
              options={MONITOR_CATEGORIES.map((category) => {
                const Icon = CATEGORY_ICON[category];
                return {
                  value: category,
                  label: category,
                  icon: <Icon className={cn("h-3.5 w-3.5", CATEGORY_TONE[category])} />,
                };
              })}
            />
          </div>

          <label className="mt-5 block text-sm font-medium text-white/90">Select the issues you want to monitor</label>
          <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/30 p-4">
            <EventPicker
              events={draft.events}
              onChange={(next) =>
                patch({
                  events: next,
                  // The category follows the first event unless it was set by hand.
                  category: next.length > 0 ? categoryOf(next[0]) : draft.category,
                })
              }
            />
            {draft.events.length > 0 ? (
              <button
                type="button"
                className="mt-3 flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-zinc-800/70 text-sm text-white/80 transition-colors hover:bg-zinc-800"
              >
                <Plus className="h-4 w-4" />
                Add Filter
              </button>
            ) : null}
          </div>

          {/* Escalation thresholds */}
          <div className="mt-8 flex items-center gap-3">
            <span className="font-mono text-[11px] uppercase tracking-wider text-white/40">Escalation Thresholds</span>
            <span className="h-px flex-1 bg-zinc-800" />
          </div>

          <div className="mt-4 space-y-4">
            {draft.thresholds.map((threshold, index) => (
              <ThresholdCard
                key={threshold.id}
                threshold={threshold}
                index={index}
                notifiers={notifiers}
                onCreateNotifier={onCreateNotifier}
                onChange={(next) =>
                  patch({
                    thresholds: draft.thresholds.map((entry) => (entry.id === threshold.id ? next : entry)),
                  })
                }
                onRemove={
                  draft.thresholds.length > 1
                    ? () => patch({ thresholds: draft.thresholds.filter((entry) => entry.id !== threshold.id) })
                    : null
                }
              />
            ))}
          </div>

          <button
            type="button"
            onClick={() => patch({ thresholds: [...draft.thresholds, defaultThreshold()] })}
            className="mx-auto mt-5 flex h-9 cursor-pointer items-center gap-2 rounded-md px-3 text-sm text-white/70 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <Plus className="h-4 w-4" />
            Add Additional Threshold
          </button>
        </div>
      </div>

      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}
