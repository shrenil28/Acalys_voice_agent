"use client";

import { useEffect, useState } from "react";
import { Flag, Plus, ChevronDown, ChevronUp, Check, Search, Sparkles, Regex, Play, Info, Wrench, MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import type { StructuredOutputDraft } from "@/types/acalys-structured-output";
import { Collapsible, Dropdown, PanelShell, Toggle, useDismiss } from "../panel-primitives";
import { listDashboardCalls, type DashboardCall } from "@/lib/api/calls";
import { draftToWrite, previewStructuredOutput } from "@/lib/api/structured-outputs";
import { AcalysApiError } from "@/lib/api/client";
import { ALL_ENDED_REASONS } from "../ended-reasons";

/* ------------------------------------------------------------------ */
/* Result formats                                                      */
/* ------------------------------------------------------------------ */

export type ResultFormat = {
  id: string;
  label: string;
  dot: string;
  /** Placeholder for the format-specific description field. */
  hint: string;
  example: string;
};

export const RESULT_FORMATS: ResultFormat[] = [
  {
    id: "boolean",
    label: "True/false (Boolean)",
    dot: "bg-blue-500",
    hint: "Describe the conditions that should result in true vs false values. Be specific about the logic the AI should use to determine the boolean result.",
    example: "true",
  },
  {
    id: "string",
    label: "Single text value (String)",
    dot: "bg-green-500",
    hint: "Describe the text the AI should capture. Be specific about wording, formatting, and what to do when nothing matches.",
    example: '"example text"',
  },
  {
    id: "number",
    label: "Single number (Number)",
    dot: "bg-orange-500",
    hint: "Describe the number the AI should capture, including units and how to round or handle decimals.",
    example: "42.5",
  },
  {
    id: "integer",
    label: "Whole number (Integer)",
    dot: "bg-amber-500",
    hint: "Describe the whole number the AI should capture and how to handle values that aren't exact integers.",
    example: "42",
  },
  {
    id: "array",
    label: "List of values (Array)",
    dot: "bg-purple-500",
    hint: "Describe each item the list should contain, and how the AI should order and de-duplicate them.",
    example: '["first item", "second item"]',
  },
  {
    id: "object",
    label: "Multiple fields (Object)",
    dot: "bg-cyan-500",
    hint: "Describe each field the object should contain and what value the AI should place in it.",
    example: '{\n  "key": "value"\n}',
  },
];

const ENDED_REASON_CONDITIONS = ["No condition", "Is one of", "Is not one of"];

/**
 * The extraction model a customer may choose.
 *
 * "Use default" is the Acalys managed extraction model, which is deployment configuration
 * rather than a model name frozen into the UI: naming a specific model here would be a claim
 * this page cannot keep, and the run record reports the model that actually executed.
 *
 * Providers this deployment cannot execute are still offered, and the server refuses them with
 * a reason the drawer shows. That is deliberate — the alternative, silently substituting a
 * provider the customer did not pick, is the one outcome that must never happen.
 */
export const MODEL_PROVIDERS = [
  "Use default (Acalys managed)",
  "OpenAI",
  "Anthropic",
  "Anthropic Bedrock",
  "Google",
  "Groq",
];

/* ------------------------------------------------------------------ */
/* Small shared bits                                                   */
/* ------------------------------------------------------------------ */

function Card({
  title,
  badge,
  description,
  action,
  collapsible,
  children,
}: {
  title: string;
  /** Count pill beside the title, e.g. Attached Monitors. */
  badge?: number;
  description: string;
  action?: React.ReactNode;
  collapsible?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold text-white">
            {title}
            {badge !== undefined ? (
              <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-teal-600/30 px-1.5 text-xs font-medium text-teal-200">
                {badge}
              </span>
            ) : null}
          </h2>
          <p className="mt-1 text-sm text-white/50">{description}</p>
        </div>
        {action}
        {collapsible ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`Toggle ${title}`}
            onClick={() => setOpen((v) => !v)}
            className="shrink-0 cursor-pointer text-white/50 transition-colors hover:text-white"
          >
            {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>
        ) : null}
      </div>
      {!collapsible || open ? <div className="mt-4">{children}</div> : null}
    </section>
  );
}

function FieldLabel({ children, hint }: { children: string; hint?: string }) {
  return (
    <div className="mb-1.5 flex items-center gap-1.5">
      <span className="text-sm font-medium text-white">{children}</span>
      {hint ? (
        <span title={hint} className="cursor-help text-white/40">
          ⓘ
        </span>
      ) : null}
    </div>
  );
}

const INPUT_CLASS =
  "w-full rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500";

function HelpText({ children }: { children: string }) {
  return <p className="mb-1.5 text-xs leading-[18px] text-white/50">{children}</p>;
}

/* ------------------------------------------------------------------ */
/* Result format picker (coloured dots)                                */
/* ------------------------------------------------------------------ */

function ResultFormatSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const selected = RESULT_FORMATS.find((f) => f.id === value) ?? RESULT_FORMATS[0];

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Result Format"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-3 py-2 text-left transition-colors hover:border-zinc-600"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("h-2 w-2 shrink-0 rounded-full", selected.dot)} />
          <span className="truncate text-sm text-white">{selected.label}</span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
          {RESULT_FORMATS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => {
                onChange(f.id);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
            >
              <span className={cn("h-2 w-2 shrink-0 rounded-full", f.dot)} />
              <span className="min-w-0 flex-1 truncate">{f.label}</span>
              {f.id === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Add monitor                                                         */
/* ------------------------------------------------------------------ */

/** Monitors attached to a new assistant by default. */
const ATTACHED_MONITORS = [
  { id: "tool-failed", summary: "Tool Failed", detail: "Monitors when tool failed occurs" },
  { id: "call-ended-error", summary: "Call Ended (Error)", detail: "Monitors when call ended (error) occurs" },
  { id: "model-request-failed", summary: "Model Request Failed", detail: "Monitors when model request failed occurs" },
  { id: "voice-request-failed", summary: "Voice Request Failed", detail: "Monitors when voice request failed occurs" },
  { id: "transfer-failed", summary: "Transfer Failed", detail: "Monitors when transfer failed occurs" },
  { id: "transcriber-request-failed", summary: "Transcriber Request Failed", detail: "Monitors when transcriber request failed occurs" },
];

/** Monitors available to attach — empty while all of them are already on. */
const AVAILABLE_MONITORS: string[] = [];

function AddMonitorMenu() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const rows = AVAILABLE_MONITORS.filter((m) =>
    m.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-zinc-800/80 bg-zinc-900/40 py-3 text-sm text-white transition-colors hover:bg-zinc-800/60"
      >
        <Plus className="h-4 w-4" />
        Add Monitor
      </button>

      {open ? (
        <div className="absolute right-0 top-full z-50 mt-2 w-[355px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search"
              aria-label="Search monitors"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <div className="max-h-[240px] overflow-y-auto overscroll-contain">
            {rows.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-white/60">
                {AVAILABLE_MONITORS.length === 0
                  ? "All monitors are already attached"
                  : "No monitors match."}
              </p>
            ) : (
              rows.map((m) => (
                <button
                  key={m}
                  type="button"
                  className="flex w-full cursor-pointer items-center px-4 py-2.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  {m}
                </button>
              ))
            )}
          </div>

          <button
            type="button"
            // TODO: route to Monitoring in the sidebar once that section exists.
            onClick={() => setOpen(false)}
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 border-t border-zinc-800 py-3 text-sm text-teal-400 transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-4 w-4" />
            Add New Monitor
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Ended reasons — grouped multi-select                                */
/* ------------------------------------------------------------------ */

/** How many reasons show as chips before collapsing into "+ N more". */
const CHIP_LIMIT = 2;

function Chip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="flex items-center gap-1 rounded-full bg-teal-600/30 px-2 py-0.5 text-xs text-teal-200">
      {label}
      <span
        role="button"
        tabIndex={-1}
        aria-label={`Remove ${label}`}
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        className="cursor-pointer text-teal-200/70 hover:text-white"
      >
        ⊗
      </span>
    </span>
  );
}

function CheckBox({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
        on ? "border-teal-500 bg-teal-500" : "border-zinc-600",
      )}
    >
      {on ? <Check className="h-3 w-3 text-black" /> : null}
    </span>
  );
}

function EndedReasonsSelect({
  selected,
  onChange,
  disabled,
}: {
  selected: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const q = query.trim().toLowerCase();
  const visible = ALL_ENDED_REASONS.filter((r) => r.includes(q));
  const allSelected = visible.length > 0 && visible.every((r) => selected.includes(r));

  const toggle = (reason: string) =>
    onChange(selected.includes(reason) ? selected.filter((r) => r !== reason) : [...selected, reason]);


  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-label="Select ended reasons"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex min-h-[38px] w-full items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-black/40 px-2 py-1.5 text-left transition-colors",
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:border-zinc-700",
        )}
      >
        {selected.length === 0 ? (
          <span className="px-1 text-sm text-white/40">Select ended reasons</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {selected.slice(0, CHIP_LIMIT).map((r) => (
              <Chip key={r} label={r} onRemove={() => toggle(r)} />
            ))}
            {selected.length > CHIP_LIMIT ? (
              <Chip
                label={`+ ${selected.length - CHIP_LIMIT} more`}
                onRemove={() => onChange(selected.slice(0, CHIP_LIMIT))}
              />
            ) : null}
          </span>
        )}
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {/* Opens upward: the field sits near the bottom of the drawer, so a
          downward list would run off the panel. */}
      {open ? (
        <div className="absolute bottom-full left-0 right-0 z-[70] mb-1 rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search ended reasons..."
              aria-label="Search ended reasons"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <div className="max-h-[300px] overflow-y-auto overscroll-contain py-1">
            {visible.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-white/40">No ended reasons match.</p>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() =>
                    onChange(
                      allSelected
                        ? selected.filter((r) => !visible.includes(r))
                        : [...new Set([...selected, ...visible])],
                    )
                  }
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-zinc-800"
                >
                  <CheckBox on={allSelected} />
                  Select All
                </button>

                {visible.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => toggle(r)}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-zinc-800"
                  >
                    <CheckBox on={selected.includes(r)} />
                    <span className="min-w-0 truncate text-sm text-white/85">{r}</span>
                  </button>
                ))}
              </>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-zinc-800 px-3 py-2 text-xs text-white/50">
            <span>{selected.length} selected</span>
            <button
              type="button"
              onClick={() => onChange([])}
              className="cursor-pointer text-white/60 transition-colors hover:text-white"
            >
              Clear
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Assistants multi-select                                             */
/* ------------------------------------------------------------------ */

function AssistantsSelect({
  options,
  selected,
  onChange,
}: {
  options: { id: string; name: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const rows = options.filter((o) => o.name.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = rows.length > 0 && rows.every((o) => selected.includes(o.id));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Assistants"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[38px] w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-2 py-1.5 transition-colors hover:border-zinc-600"
      >
        <span className="flex flex-wrap gap-1">
          {selected.length === 0 ? (
            <span className="px-1 text-sm text-white/40">Select assistants</span>
          ) : (
            options
              .filter((o) => selected.includes(o.id))
              .map((o) => (
                <span
                  key={o.id}
                  className="flex items-center gap-1 rounded-full bg-teal-600/30 px-2 py-0.5 text-xs text-teal-300"
                >
                  {o.name}
                  <span
                    role="button"
                    tabIndex={-1}
                    aria-label={`Remove ${o.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onChange(selected.filter((s) => s !== o.id));
                    }}
                    className="cursor-pointer text-teal-300/70 hover:text-white"
                  >
                    ⊗
                  </span>
                </span>
              ))
          )}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute bottom-full left-0 right-0 z-50 mb-1 rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search..."
              aria-label="Search assistants"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[220px] overflow-y-auto overscroll-contain py-1">
            <button
              type="button"
              onClick={() => onChange(allSelected ? [] : rows.map((o) => o.id))}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              <span
                className={cn(
                  "flex h-4 w-4 items-center justify-center rounded-[3px] border",
                  allSelected ? "border-teal-500 bg-teal-500" : "border-zinc-600",
                )}
              >
                {allSelected ? <Check className="h-3 w-3 text-black" /> : null}
              </span>
              Select All
            </button>
            {rows.map((o) => {
              const on = selected.includes(o.id);
              return (
                <button
                  key={o.id}
                  type="button"
                  onClick={() =>
                    onChange(on ? selected.filter((s) => s !== o.id) : [...selected, o.id])
                  }
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <span
                    className={cn(
                      "flex h-4 w-4 items-center justify-center rounded-[3px] border",
                      on ? "border-teal-500 bg-teal-500" : "border-zinc-600",
                    )}
                  >
                    {on ? <Check className="h-3 w-3 text-black" /> : null}
                  </span>
                  {o.name}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Create Structured Output drawer                                     */
/* ------------------------------------------------------------------ */

type DrawerTab = "Schema" | "Advanced settings" | "Test";

function ExtractionMethodCard({
  icon,
  title,
  body,
  selected,
  onSelect,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        // The chosen method is filled solid with the app's teal — one flat matte
        // colour, fully opaque: no translucency, no gradient, no glass.
        "flex flex-1 cursor-pointer gap-2.5 rounded-xl border p-3.5 text-left transition-colors",
        selected
          ? "border-teal-600 bg-teal-600"
          : "border-zinc-800/80 bg-zinc-900/30 hover:border-zinc-700",
      )}
    >
      <span className={cn("mt-0.5 shrink-0", selected ? "text-white" : "text-white/40")}>{icon}</span>
      <span>
        <span className="block text-sm font-medium text-white">{title}</span>
        <span className={cn("mt-0.5 block text-xs leading-[18px]", selected ? "text-teal-50" : "text-white/50")}>
          {body}
        </span>
      </span>
    </button>
  );
}

/**
 * What a save attempt reported back.
 *
 * The drawer stays open on failure and shows the reason, because the alternative -- closing and
 * discarding what the customer typed -- loses their work over a fixable validation error.
 */
export type StructuredOutputSaveResult =
  | { ok: true }
  | { ok: false; message: string; code?: string; needsSchemaOverride?: boolean };

export function CreateStructuredOutputDrawer({
  assistants,
  currentAssistantId,
  initial,
  title = "Create Structured Output",
  onSave,
  onClose,
}: {
  assistants: { id: string; name: string }[];
  /** Pre-attaches the assistant whose editor opened the drawer, when there is one. */
  currentAssistantId?: string;
  /** Existing output to edit; omit to start from a blank draft. */
  initial?: StructuredOutputDraft;
  title?: string;
  /**
   * Persist the finished draft. Without it, Save just closes the drawer.
   *
   * `schemaOverride` is passed through on a retry: changing the result format of an output that
   * already has results changes the shape of every one of them, so the server refuses it until
   * the customer confirms.
   */
  onSave?: (
    draft: StructuredOutputDraft,
    options: { schemaOverride?: boolean },
  ) => void | Promise<StructuredOutputSaveResult | { ok: true; output?: unknown } | void>;
  onClose: () => void;
}) {
  const [method, setMethod] = useState<"ai" | "regex">(initial?.method ?? "ai");
  const [tab, setTab] = useState<DrawerTab>("Schema");

  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [format, setFormat] = useState(initial?.format ?? "boolean");
  const [formatDescription, setFormatDescription] = useState(initial?.formatDescription ?? "");
  const [regexPattern, setRegexPattern] = useState(initial?.regexPattern ?? "");
  const [attachedAssistants, setAttachedAssistants] = useState<string[]>(
    initial?.assistantIds ?? (currentAssistantId ? [currentAssistantId] : []),
  );

  const [conditionsOpen, setConditionsOpen] = useState(true);
  const [minMessages, setMinMessages] = useState(initial?.minMessages ?? "");
  const [minDuration, setMinDuration] = useState(initial?.minDuration ?? "");
  const [endedCondition, setEndedCondition] = useState(initial?.endedCondition ?? ENDED_REASON_CONDITIONS[0]);
  const [endedReasons, setEndedReasons] = useState<string[]>(initial?.endedReasons ?? []);

  const [modelOpen, setModelOpen] = useState(false);
  const [modelProvider, setModelProvider] = useState(initial?.modelProvider ?? MODEL_PROVIDERS[0]);
  const [temperature, setTemperature] = useState(initial?.temperature ?? "");
  const [maxTokens, setMaxTokens] = useState(initial?.maxTokens ?? "");

  const [complianceOpen, setComplianceOpen] = useState(false);
  const [hipaaStorage, setHipaaStorage] = useState(initial?.hipaaStorage ?? false);

  /**
   * The Test tab.
   *
   * Calls are loaded when the drawer opens rather than on tab change, so the picker is already
   * populated when somebody reaches it. A failure leaves the list empty -- the rest of the
   * drawer still works, and a broken picker must not block saving a definition.
   */
  const [recentCalls, setRecentCalls] = useState<{ id: string; label: string }[]>([]);
  const [previewCallId, setPreviewCallId] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewOutcome | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    listDashboardCalls({ limit: 20 }, controller.signal)
      .then((page) => setRecentCalls(page.items.map(toPreviewOption)))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Set when the server refused a result-format change until the customer confirms it. */
  const [confirmFormatChange, setConfirmFormatChange] = useState(false);

  const selectedFormat = RESULT_FORMATS.find((f) => f.id === format) ?? RESULT_FORMATS[0];

  const currentDraft = (): StructuredOutputDraft => ({
    name: name.trim(),
    description,
    method,
    format,
    formatDescription,
    regexPattern,
    assistantIds: attachedAssistants,
    minMessages,
    minDuration,
    endedCondition,
    endedReasons,
    modelProvider,
    temperature,
    maxTokens,
    hipaaStorage,
  });

  /**
   * Preview this draft against the selected call.
   *
   * Sent as a TRANSIENT definition -- exactly what is on screen, saved or not -- so the preview
   * answers "what would this configuration extract", which is the question being asked. A saved
   * definition would answer a different one whenever the drawer has unsaved edits.
   */
  const runPreview = async () => {
    if (!previewCallId) return;
    setPreviewing(true);
    setPreview(null);
    try {
      const response = await previewStructuredOutput({
        callId: previewCallId,
        structuredOutput: draftToWrite(currentDraft()),
      });
      setPreview(readPreview(response, currentDraft().name));
    } catch (error) {
      setPreview({ kind: "error", message: describePreviewError(error) });
    } finally {
      setPreviewing(false);
    }
  };

  /**
   * Save, and only close when the platform actually accepted it.
   *
   * A drawer that closes on a failed write tells the customer their extraction is configured
   * when it is not -- and the next call proves otherwise, silently, hours later.
   */
  const save = async (close: () => void, options: { schemaOverride?: boolean } = {}) => {
    if (!onSave) {
      close();
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const result = await onSave(currentDraft(), options);
      if (!result || result.ok) {
        close();
        return;
      }
      setSaveError(result.message);
      setConfirmFormatChange(Boolean(result.needsSchemaOverride));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PanelShell
      icon={<Flag className="h-4 w-4" />}
      title={title}
      onClose={onClose}
      defaultWidth={730}
      overlay
      footer={(close) => (
        <>
          {saveError ? (
            <p role="alert" className="mr-auto max-w-[420px] whitespace-pre-line text-xs leading-[18px] text-rose-300">
              {saveError}
            </p>
          ) : null}
          <button
            type="button"
            onClick={close}
            className="cursor-pointer rounded-md border border-zinc-700 bg-neutral-900 px-4 py-2 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          {confirmFormatChange ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void save(close, { schemaOverride: true })}
              className="cursor-pointer rounded-md bg-amber-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Change result format anyway
            </button>
          ) : null}
          <button
            type="button"
            disabled={!name.trim() || saving}
            onClick={() => void save(close)}
            className="cursor-pointer rounded-md bg-teal-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      )}
    >
      {/* Extraction method */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide text-white/70">Extraction method</div>
        <p className="mt-1 text-xs text-white/50">
          Choose how Acalys should find the data in each call transcript.
        </p>
        <div className="mt-3 flex gap-3">
          <ExtractionMethodCard
            icon={<Sparkles className="h-4 w-4" />}
            title="AI extraction"
            body="Best for outcomes, summaries, sentiment, and details that require context from the conversation."
            selected={method === "ai"}
            onSelect={() => setMethod("ai")}
          />
          <ExtractionMethodCard
            icon={<Regex className="h-4 w-4" />}
            title="Regex extraction"
            body="Best for exact patterns like order IDs, phone numbers, confirmation codes, or fixed text formats."
            selected={method === "regex"}
            onSelect={() => setMethod("regex")}
          />
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-6 border-b border-zinc-800">
        {(["Schema", "Advanced settings", "Test"] as DrawerTab[]).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 pb-2.5 text-sm transition-colors",
              tab === t ? "border-teal-400 font-medium text-white" : "border-transparent text-white/60 hover:text-white",
            )}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "Schema" ? (
        <>
          <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-4">
            <h3 className="mb-3 text-sm font-semibold text-white">Basic Info</h3>
            <FieldLabel>Name</FieldLabel>
            <input
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. booking_made"
              aria-label="Name"
              className={INPUT_CLASS}
            />
            <div className="mt-4">
              <FieldLabel hint="Shown to your team so they know what this output is for.">Description</FieldLabel>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
                placeholder="Share how your team plans to use this structured output"
                aria-label="Description"
                className={cn(INPUT_CLASS, "resize-y leading-5")}
              />
            </div>
          </section>

          <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-4">
            <h3 className="text-sm font-semibold text-white">Fields to Extract</h3>
            <p className="mt-1 mb-3 text-xs text-white/50">
              Choose the data shape and fields Acalys should return after each call.
            </p>

            {method === "regex" ? (
              <div className="mb-4">
                <FieldLabel hint="The pattern Acalys matches against each call transcript.">
                  Regex Pattern
                </FieldLabel>
                <input
                  value={regexPattern}
                  maxLength={1000}
                  onChange={(e) => setRegexPattern(e.target.value)}
                  placeholder="/pattern/flags or raw pattern"
                  aria-label="Regex Pattern"
                  className={cn(INPUT_CLASS, "font-mono")}
                />
                <div className="mt-1.5 flex items-start justify-between gap-3 text-xs text-white/50">
                  <span>RE2 syntax — no backreferences, lookahead, or lookbehind</span>
                  <span className="shrink-0">{regexPattern.length}/1000</span>
                </div>
              </div>
            ) : null}

            <FieldLabel hint="The data type Acalys returns for this output.">Result Format</FieldLabel>
            <ResultFormatSelect
              value={format}
              onChange={(v) => {
                setFormat(v);
                setFormatDescription("");
              }}
            />

            {method === "ai" ? (
              <div className="mt-4">
                <FieldLabel>Description</FieldLabel>
                <textarea
                  value={formatDescription}
                  onChange={(e) => setFormatDescription(e.target.value)}
                  rows={4}
                  placeholder={selectedFormat.hint}
                  aria-label="Result description"
                  className={cn(INPUT_CLASS, "resize-y leading-5")}
                />
              </div>
            ) : null}

            <div className="mt-4 rounded-xl border border-zinc-800/80 bg-black/20 p-3">
              <div className="text-sm font-medium text-white">Example output</div>
              <p className="mt-1 text-xs text-white/50">
                This is the kind of data Acalys will add to the call after the extraction runs.
              </p>
              <pre className="mt-2 overflow-x-auto rounded-md border border-zinc-800 bg-black px-3 py-2 font-mono text-xs text-white">
                {selectedFormat.example}
              </pre>
            </div>
          </section>

          <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-4">
            <h3 className="text-sm font-semibold text-white">Where This Runs</h3>
            <p className="mt-1 mb-3 text-xs text-white/50">
              Attach this extraction to assistants so it runs automatically after their calls.
            </p>
            <FieldLabel>Assistants</FieldLabel>
            <AssistantsSelect
              options={assistants}
              selected={attachedAssistants}
              onChange={setAttachedAssistants}
            />
          </section>
        </>
      ) : tab === "Advanced settings" ? (
        <>
          <Collapsible
            title="Define conditions"
            description="Only runs when every condition below is met"
            open={conditionsOpen}
            onToggle={() => setConditionsOpen((v) => !v)}
          >
            <div className="space-y-4">
              <div>
                <FieldLabel>Minimum messages</FieldLabel>
                <HelpText>
                  Optional. Runs only when the call has at least this many messages, counting each thing the
                  caller and agent both say.
                </HelpText>
                <input
                  value={minMessages}
                  onChange={(e) => setMinMessages(e.target.value)}
                  placeholder="e.g. 4"
                  aria-label="Minimum messages"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <FieldLabel>Minimum call duration (seconds)</FieldLabel>
                <HelpText>
                  Optional. Runs only when the call lasted at least this many seconds. Doesn&apos;t apply to
                  chat conversations.
                </HelpText>
                <input
                  value={minDuration}
                  onChange={(e) => setMinDuration(e.target.value)}
                  placeholder="e.g. 10"
                  aria-label="Minimum call duration"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <FieldLabel>Ended reason</FieldLabel>
                <HelpText>
                  Optional. Runs only when the call ended for one of the reasons you choose below. You can
                  select specific reasons or exclude specific ones.
                </HelpText>
                <div className="flex gap-2">
                  <div className="w-[170px] shrink-0">
                    <Dropdown
                      ariaLabel="Ended reason condition"
                      value={endedCondition}
                      options={ENDED_REASON_CONDITIONS.map((c) => ({ value: c, label: c }))}
                      onChange={setEndedCondition}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <EndedReasonsSelect
                      selected={endedReasons}
                      onChange={setEndedReasons}
                      disabled={endedCondition === "No condition"}
                    />
                  </div>
                </div>
              </div>
            </div>
          </Collapsible>

          {method === "ai" ? (
          <Collapsible
            title="Model configuration"
            description="Optional. Override the default Acalys extractor and tune generation."
            open={modelOpen}
            onToggle={() => setModelOpen((v) => !v)}
          >
            <div className="space-y-4">
              <div>
                <FieldLabel>Model provider</FieldLabel>
                <HelpText>
                  Optional. Select a specific provider to override the default Acalys extractor.
                  Acalys picks that provider&apos;s default extraction model, and every call records the
                  model that actually ran.
                </HelpText>
                <Dropdown
                  ariaLabel="Model provider"
                  value={modelProvider}
                  options={MODEL_PROVIDERS.map((p) => ({ value: p, label: p }))}
                  onChange={setModelProvider}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <FieldLabel>Temperature</FieldLabel>
                  <HelpText>Optional. Range 0 – 2. Leave blank to use the default for the selected model.</HelpText>
                  <input
                    value={temperature}
                    onChange={(e) => setTemperature(e.target.value)}
                    placeholder="Default"
                    aria-label="Temperature"
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <FieldLabel>Max Tokens</FieldLabel>
                  <HelpText>
                    Optional. Typical range 50 – 10,000. Leave blank to inherit the model default.
                  </HelpText>
                  <input
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(e.target.value)}
                    placeholder="Default"
                    aria-label="Max Tokens"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            </div>
          </Collapsible>
          ) : null}

          <Collapsible
            title="Compliance"
            description="Control whether structured outputs are stored while HIPAA mode is on."
            open={complianceOpen}
            onToggle={() => setComplianceOpen((v) => !v)}
          >
            <div className="space-y-4">
              <div className="flex gap-2.5 rounded-xl border border-zinc-800/80 bg-black/20 p-3">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-white/50" />
                <div className="space-y-2 text-xs leading-[18px] text-white/60">
                  <p>
                    When HIPAA mode is on, Acalys doesn&apos;t store structured outputs by default. This keeps
                    data private but limits your ability to use structured outputs in Insights and Call Logs.
                  </p>
                  <p>Turn this on to allow Acalys to store structured outputs even in HIPAA mode.</p>
                </div>
              </div>

              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-white">
                    Enable Storage of Structured Outputs while on HIPAA Mode
                  </div>
                  <p className="mt-0.5 text-xs text-white/50">
                    Recommendation: Only use if your structured output does not extract or generate sensitive
                    information
                  </p>
                </div>
                <Toggle
                  on={hipaaStorage}
                  onChange={setHipaaStorage}
                  label="Enable storage of structured outputs while on HIPAA mode"
                />
              </div>
            </div>
          </Collapsible>
        </>
      ) : (
        <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-4">
          <h3 className="text-sm font-semibold text-white">Test with Call</h3>
          <p className="mt-1 mb-4 text-xs text-white/50">
            Select a recent call to preview the structured output extraction. The preview runs
            the real extraction against that call and never changes it.
          </p>
          <div className="flex items-end gap-3">
            <div className="min-w-0 flex-1">
              <FieldLabel>Recent call</FieldLabel>
              <Dropdown
                ariaLabel="Recent call"
                placeholder={recentCalls.length === 0 ? "No recent calls found" : "Select a call"}
                emptyText="No recent calls found."
                value={previewCallId}
                options={recentCalls.map((call) => ({ value: call.id, label: call.label }))}
                onChange={setPreviewCallId}
              />
            </div>
            <button
              type="button"
              disabled={!previewCallId || previewing}
              onClick={() => void runPreview()}
              className="flex h-[38px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-700 bg-neutral-900 px-4 text-sm text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 fill-white" />
              {previewing ? "Running…" : "Preview"}
            </button>
          </div>

          {preview ? (
            <div
              className={cn(
                "mt-4 rounded-xl border p-3",
                preview.kind === "result" ? "border-teal-700/40 bg-teal-500/5" : "",
                preview.kind === "skipped" ? "border-amber-700/40 bg-amber-500/5" : "",
                preview.kind === "error" ? "border-rose-700/40 bg-rose-500/5" : "",
              )}
            >
              <div className="text-xs font-semibold uppercase tracking-wide text-white/70">
                {preview.kind === "result" ? "Extracted" : preview.kind === "skipped" ? "Skipped" : "Could not extract"}
              </div>
              {preview.kind === "result" ? (
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-md border border-zinc-800 bg-black px-3 py-2 font-mono text-xs text-white">
                  {preview.value}
                </pre>
              ) : (
                <p className="mt-1.5 whitespace-pre-line text-xs leading-[18px] text-white/70">{preview.message}</p>
              )}
            </div>
          ) : null}
        </section>
      )}
    </PanelShell>
  );
}

/* ------------------------------------------------------------------ */

/**
 * The Create Structured Output drawer is a flex sibling of the editor, so the
 * shell owns it and this tab only asks for it to open.
 */
export function AssistantAnalysisTab({ onAddField }: { onAddField: () => void }) {
  const [monitors, setMonitors] = useState(ATTACHED_MONITORS);

  return (
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-5">
        <Card
          title="Structured Outputs"
          description="Extract fields from calls for reporting, automations, and scorecards."
          action={
            <button
              type="button"
              onClick={onAddField}
              className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-700 bg-neutral-900 px-3 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              <Plus className="h-4 w-4" />
              Add Field
            </button>
          }
        >
          <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-6 py-12">
            <Flag className="h-7 w-7 text-zinc-600" strokeWidth={1.5} />
            <p className="mt-4 text-sm font-semibold text-white">No fields are being extracted yet</p>
            <p className="mt-1 max-w-[460px] text-center text-xs leading-[18px] text-white/50">
              Create a structured output to capture call details like booking status, customer info, or
              requested services.
            </p>
          </div>
        </Card>

        <Card
          title="Scorecard"
          description="Grade calls automatically using boolean or number structured outputs."
        >
          <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-6 py-12">
            <Flag className="h-7 w-7 text-zinc-600" strokeWidth={1.5} />
            <p className="mt-4 text-sm font-semibold text-white">
              No gradeable structured outputs attached yet
            </p>
            <p className="mt-1 max-w-[470px] text-center text-xs leading-[18px] text-white/50">
              Attach a structured output of type <code className="font-mono text-white/70">number</code> or{" "}
              <code className="font-mono text-white/70">boolean</code> to this assistant — only those types can
              contribute to a scorecard right now.
            </p>
          </div>
        </Card>

        <Card
          title="Attached Monitors"
          badge={monitors.length}
          description="Oversee performance of your agent calls across multiple categories."
          collapsible
        >
          <AddMonitorMenu />

          {monitors.length === 0 ? (
            <p className="mt-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 py-10 text-center text-sm text-white/50">
              No monitors attached to this assistant
            </p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-xl border border-zinc-800/80">
              <div className="grid grid-cols-[minmax(0,1fr)_140px_150px_40px] items-center gap-3 border-b border-zinc-800/80 bg-zinc-900/40 px-4 py-2.5 text-xs text-white/50">
                <span>Summary</span>
                <span />
                <span>Category</span>
                <span />
              </div>
              {monitors.map((m) => (
                <div
                  key={m.id}
                  className="grid grid-cols-[minmax(0,1fr)_140px_150px_40px] items-center gap-3 border-b border-zinc-800/60 px-4 py-3 last:border-b-0"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-white">{m.summary}</span>
                    <span className="mt-0.5 block truncate text-xs text-white/50">{m.detail}</span>
                  </span>
                  <span className="flex items-center gap-1.5 text-sm text-white/70">
                    <span className="h-1.5 w-1.5 rounded-full bg-teal-400" />
                    Enabled
                  </span>
                  <span className="flex w-fit items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs text-white/80">
                    <Wrench className="h-3 w-3 text-teal-400" />
                    Technical
                  </span>
                  <button
                    type="button"
                    aria-label={`Actions for ${m.summary}`}
                    onClick={() => setMonitors((prev) => prev.filter((x) => x.id !== m.id))}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center justify-self-end rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </Card>
    </div>
  );
}


/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

type PreviewOutcome =
  | { kind: "result"; value: string }
  | { kind: "skipped"; message: string }
  | { kind: "error"; message: string };

/** A call, as the Test tab's picker labels it. */
function toPreviewOption(call: DashboardCall): { id: string; label: string } {
  const when = new Date(call.startedAt ?? call.createdAt).toLocaleString();
  const who = call.assistantName || call.assistantId;
  return { id: call.id, label: `${when} · ${who}${call.endedReason ? ` · ${call.endedReason}` : ""}` };
}

/**
 * Read the preview response.
 *
 * The shape is the reference platform's: results keyed by output id at the top level, with
 * `skipped` beside them. A skipped preview is reported AS skipped -- rendering it as an empty
 * result is exactly the confusion the separate state exists to prevent.
 */
function readPreview(response: Record<string, unknown>, name: string): PreviewOutcome {
  const skipped = response.skipped as Record<string, { name: string; unmetCondition?: unknown }> | undefined;
  const firstSkip = skipped ? Object.values(skipped)[0] : undefined;
  if (firstSkip) {
    return {
      kind: "skipped",
      message: `This call did not meet the conditions for ${firstSkip.name || name}, so no extraction ran.`,
    };
  }
  const entry = Object.entries(response).find(([key]) => key !== "skipped")?.[1] as
    | { name?: string; result?: unknown }
    | undefined;
  if (!entry) return { kind: "error", message: "The preview returned no result." };
  return { kind: "result", value: JSON.stringify(entry.result ?? null, null, 2) };
}

/** The server's reason, which names the field or the classified failure. */
function describePreviewError(error: unknown): string {
  if (error instanceof AcalysApiError) {
    const details = error.details as Record<string, unknown> | undefined;
    const fields = details && typeof details === "object" && !Array.isArray(details)
      ? Object.entries(details)
        .filter(([key, value]) => typeof value === "string" && key !== "failureCode")
        .map(([key, value]) => `${key}: ${value as string}`)
      : [];
    return fields.length > 0 ? `${error.message}\n${fields.join("\n")}` : error.message;
  }
  return error instanceof Error ? error.message : "The preview could not be run.";
}
