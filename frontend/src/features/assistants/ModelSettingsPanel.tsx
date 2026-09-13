"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Brain,
  ChevronDown,
  Check,
  Thermometer,
  Boxes,
  FastForward,
  Database,
  KeyRound,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { fetchModelCatalog, type ModelCatalogEntry } from "@/lib/api/catalog";
import type { ModelProvider } from "@/types/acalys-assistant";
import {
  Collapsible,
  dropClasses,
  Dropdown,
  Field,
  InfoDot,
  NumberInput,
  PanelShell,
  pickDropDirection,
  PickerHeader,
  SegmentedControl,
  Slider,
  useDismiss,
} from "./panel-primitives";

/* ------------------------------------------------------------------ */
/* Model catalogue                                                     */
/* ------------------------------------------------------------------ */

/** What the picker saves: a provider and that provider's own model id, never a display name. */
export type ModelChoice = { provider: ModelProvider; model: string };

/**
 * The providers an Assistant may currently select, as the Assistant schema spells them.
 *
 * The catalogue's `selectable` flag decides which appear; this only guards the type, so a
 * provider the server starts offering before the dashboard knows its key is skipped rather than
 * saved as a value the Assistant type cannot hold.
 */
const MODEL_PROVIDERS: readonly ModelProvider[] = ["openai", "anthropic", "groq", "together", "anyscale", "custom-llm"];

const PROVIDER_LABELS: Record<ModelProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  groq: "Groq",
  together: "Together AI",
  anyscale: "Anyscale",
  "custom-llm": "Custom LLM",
};

const SORT_OPTIONS = ["Provider", "Model id"];
const TOOL_STRICT_OPTIONS = ["Off", "Auto", "On"];

function isModelProvider(key: string): key is ModelProvider {
  return (MODEL_PROVIDERS as readonly string[]).includes(key);
}

function providerLabel(key: string): string {
  return isModelProvider(key) ? PROVIDER_LABELS[key] : key;
}

/**
 * The model catalogue, loaded only while the panel is open.
 *
 * A failure is reported but never fatal: not being able to LIST models must not stop someone
 * editing the rest of the Assistant, and the current model is still shown.
 */
function useModelCatalog(enabled: boolean) {
  const [entries, setEntries] = useState<ModelCatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await fetchModelCatalog({ kind: "model" }, controller.signal);
        if (!disposed) {
          setEntries(rows.filter((row) => row.selectable && isModelProvider(row.provider)));
          setError(null);
        }
      } catch (failure) {
        if (disposed || controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Could not load the model catalogue.");
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [enabled]);

  return { entries, error };
}

type Row = { provider: ModelProvider; model: string; executable: boolean; custom?: true };

function rowMeta(row: Row): string {
  const runs = row.executable ? "Runs in this deployment" : "Not runnable in this deployment yet";
  return `${providerLabel(row.provider)} · ${row.custom ? "Custom model id" : runs}`;
}

/* ------------------------------------------------------------------ */

function ModelPicker({
  value,
  entries,
  error,
  onChange,
}: {
  value: { provider: string; model: string };
  entries: ModelCatalogEntry[] | null;
  error: string | null;
  onChange: (choice: ModelChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("All");
  const [sort, setSort] = useState(SORT_OPTIONS[0]!);
  const ref = useDismiss(open, () => setOpen(false));

  const providerLabels = useMemo(
    () => (entries ?? []).map((entry) => providerLabel(entry.provider)),
    [entries],
  );

  const rows = useMemo<Row[]>(() => {
    const needle = query.trim().toLowerCase();
    const listed: Row[] = (entries ?? []).flatMap((entry) =>
      isModelProvider(entry.provider)
        ? (entry.models?.values ?? []).map((model): Row => ({ provider: entry.provider as ModelProvider, model, executable: entry.executable }))
        : [],
    );
    const filtered = listed.filter(
      (row) =>
        (provider === "All" || providerLabel(row.provider) === provider) &&
        (row.model.toLowerCase().includes(needle) || providerLabel(row.provider).toLowerCase().includes(needle)),
    );
    const sorted = [...filtered].sort((a, b) =>
      sort === "Provider"
        ? providerLabel(a.provider).localeCompare(providerLabel(b.provider)) || a.model.localeCompare(b.model)
        : a.model.localeCompare(b.model),
    );

    // A provider whose list accepts unlisted ids (a custom endpoint, an aggregator) can take any id
    // the customer types. Offered only once a provider is chosen, so an id is never saved under a
    // provider the customer did not pick.
    const chosen = (entries ?? []).find((entry) => providerLabel(entry.provider) === provider);
    const typed = query.trim();
    if (chosen && isModelProvider(chosen.provider) && chosen.models?.acceptsUnlisted && typed
      && !sorted.some((row) => row.model === typed)) {
      sorted.unshift({ provider: chosen.provider, model: typed, executable: chosen.executable, custom: true });
    }
    return sorted;
  }, [entries, query, provider, sort]);

  const chosenAcceptsUnlisted = (entries ?? []).some(
    (entry) => providerLabel(entry.provider) === provider && entry.models?.acceptsUnlisted,
  );

  const emptyMessage = error
    ? "Could not load the model catalogue. The current model is unchanged."
    : entries === null
      ? "Loading models…"
      : chosenAcceptsUnlisted
        ? "Type a model id to use it with this provider."
        : "No models match.";

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          if (!open) setDirection(pickDropDirection(ref.current));
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between rounded-md border border-zinc-700 bg-black px-3 py-2.5 text-left transition-colors hover:border-zinc-600"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-zinc-700 text-[10px] font-bold text-white">
            {providerLabel(value.provider).charAt(0)}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{value.model || "No model selected"}</span>
            <span className="block truncate text-xs text-white/50">{providerLabel(value.provider)}</span>
          </span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {/* The open panel deliberately has no overflow-hidden — it would clip the
          provider/sort popovers, which are meant to overlay the model list. */}
      {open ? (
        <div className={cn("absolute left-0 right-0 z-50 rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl", dropClasses(direction))}>
          <PickerHeader
            query={query}
            onQueryChange={setQuery}
            placeholder="Search provider models"
            sortOptions={SORT_OPTIONS}
            sortValue={sort}
            onSortChange={setSort}
            providers={providerLabels}
            provider={provider}
            onProviderChange={setProvider}
          />
          <div className="max-h-[320px] overflow-y-auto overscroll-contain rounded-b-md pb-1">
            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-white/40">{emptyMessage}</p>
            ) : (
              rows.map((row) => {
                const selected = row.provider === value.provider && row.model === value.model;
                return (
                  <button
                    key={`${row.provider}:${row.model}:${row.custom ? "custom" : "listed"}`}
                    type="button"
                    onClick={() => {
                      onChange({ provider: row.provider, model: row.model });
                      setOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-zinc-800",
                      selected && "bg-zinc-800/60",
                    )}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-zinc-700 text-[10px] font-bold text-white">
                      {providerLabel(row.provider).charAt(0)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-white">
                        {row.custom ? `Use “${row.model}”` : row.model}
                      </span>
                      <span className="block truncate text-xs text-white/50">{rowMeta(row)}</span>
                    </span>
                    {selected ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */

export function ModelSettingsPanel({
  open,
  onClose,
  current,
  onModelChange,
}: {
  open: boolean;
  onClose: () => void;
  /** The Assistant's saved model, so the picker shows what is actually configured. */
  current: { provider: string; model: string };
  /** Receives the provider AND its model id; the parent saves both together. */
  onModelChange?: (choice: ModelChoice) => void;
}) {
  const { entries, error } = useModelCatalog(open);
  const [temperature, setTemperature] = useState(0.5);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxTokens, setMaxTokens] = useState(250);
  const [fastTurns, setFastTurns] = useState(0);
  const [cacheRetention, setCacheRetention] = useState("In memory");
  const [cacheKey, setCacheKey] = useState("");
  const [toolStrict, setToolStrict] = useState("Off");

  if (!open) return null;

  return (
    <PanelShell
      icon={<Brain className="h-4 w-4" />}
      title="Model Settings"
      description="Configure the LLM that powers your assistant's intelligence, reasoning, and conversation abilities."
      onClose={onClose}
    >
      <div>
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="text-sm font-medium text-white">Model</span>
          <InfoDot hint="The LLM used to generate this assistant's replies." />
        </div>
        <ModelPicker value={current} entries={entries} error={error} onChange={(choice) => onModelChange?.(choice)} />
      </div>

      <Field
        icon={<Thermometer className="h-4 w-4" />}
        title="Temperature"
        description="Controls randomness. Lower values are more deterministic, higher values more creative."
      >
        <Slider
          ariaLabel="Temperature"
          value={temperature}
          min={0}
          max={1}
          step={0.1}
          onChange={(v) => setTemperature(Number(v.toFixed(1)))}
          minLabel="Precise"
          maxLabel="Creative"
          displayValue={temperature.toFixed(1)}
        />
      </Field>

      <Collapsible title="Advanced" open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)}>
        <div className="space-y-5">
          <Field
            icon={<Boxes className="h-4 w-4" />}
            title="Max Tokens"
            description="Max number of tokens the assistant can generate in each turn of the conversation."
          >
            <NumberInput ariaLabel="Max Tokens" value={maxTokens} onChange={setMaxTokens} min={1} step={10} />
          </Field>

          <Field
            icon={<FastForward className="h-4 w-4" />}
            title="Fast Turns"
            description="How many turns at the start of the call to answer with a smaller, faster model from the same provider before switching to the one above."
          >
            <NumberInput ariaLabel="Fast Turns" value={fastTurns} onChange={setFastTurns} min={0} step={1} />
          </Field>

          <Field
            icon={<Database className="h-4 w-4" />}
            title="Prompt Cache Retention"
            description="Controls how long cached prompts are retained. Use 24h for extended caching."
          >
            <SegmentedControl
              ariaLabel="Prompt Cache Retention"
              value={cacheRetention}
              options={["In memory", "24 hours"]}
              onChange={setCacheRetention}
            />
          </Field>

          <Field
            icon={<KeyRound className="h-4 w-4" />}
            title="Prompt Cache Key"
            description="Optional key to share cached prefixes across requests. Max 64 characters."
          >
            <input
              value={cacheKey}
              maxLength={64}
              onChange={(e) => setCacheKey(e.target.value)}
              placeholder="Optional cache key"
              aria-label="Prompt Cache Key"
              className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<Wrench className="h-4 w-4" />}
            title="Tool Strict Compatibility"
            description="How to adapt tool schemas for endpoints that reject strict-mode validation keywords, such as Azure OpenAI's lack of maxLength support."
          >
            <Dropdown
              ariaLabel="Tool Strict Compatibility"
              value={toolStrict}
              options={TOOL_STRICT_OPTIONS.map((o) => ({ value: o, label: o }))}
              onChange={setToolStrict}
            />
          </Field>
        </div>
      </Collapsible>
    </PanelShell>
  );
}
