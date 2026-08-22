"use client";

import { useMemo, useState } from "react";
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
/* Provider / model catalogue                                          */
/* ------------------------------------------------------------------ */

export type LlmModel = {
  id: string;
  name: string;
  provider: string;
  latencyMs: number;
  costPerMin: string;
  /** Absent for models Acalys doesn't score — e.g. GPT Instant (latest). */
  intelligence?: number;
};

/**
 * Provider catalogue exposed by the current model editor. This static catalogue
 * is replaced by provider-resource synchronization in the control plane.
 */
export const LLM_PROVIDERS = [
  "Anthropic",
  "Anthropic Bedrock",
  "Anyscale",
  "Azure OpenAI",
  "Cerebras",
  "Custom LLM",
  "DeepInfra",
  "Deepseek",
  "Google",
  "Groq",
  "Inflection AI",
  "MiniMax",
  "Mistral",
  "OpenAI",
  "OpenRouter",
  "Perplexity AI",
  "Together AI",
  "xAI",
] as const;

export const LLM_SORT_OPTIONS = ["Low latency", "High intelligence", "Low cost per minute"];

export const LLM_MODELS: LlmModel[] = [
  // OpenAI models currently exposed by this editor.
  { id: "gpt-5.5", name: "GPT-5.5", provider: "OpenAI", latencyMs: 1250, costPerMin: "$0.010/min", intelligence: 36 },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", provider: "OpenAI", latencyMs: 1060, costPerMin: "$0.010/min", intelligence: 42 },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "OpenAI", latencyMs: 870, costPerMin: "$0.010/min", intelligence: 35 },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "OpenAI", latencyMs: 770, costPerMin: "$0.010/min", intelligence: 27 },
  { id: "gpt-instant-latest", name: "GPT Instant (latest)", provider: "OpenAI", latencyMs: 700, costPerMin: "$0.010/min" },
  { id: "gpt-5.4", name: "GPT-5.4", provider: "OpenAI", latencyMs: 800, costPerMin: "$0.010/min", intelligence: 28 },
  // Static fallback entries until provider-resource synchronization is connected.
  { id: "claude-opus-4.5", name: "Claude Opus 4.5", provider: "Anthropic", latencyMs: 1180, costPerMin: "$0.030/min", intelligence: 44 },
  { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", provider: "Anthropic", latencyMs: 890, costPerMin: "$0.012/min", intelligence: 38 },
  { id: "claude-haiku-4.5", name: "Claude Haiku 4.5", provider: "Anthropic", latencyMs: 520, costPerMin: "$0.004/min", intelligence: 25 },
  { id: "bedrock-claude-sonnet", name: "Claude Sonnet (Bedrock)", provider: "Anthropic Bedrock", latencyMs: 960, costPerMin: "$0.013/min", intelligence: 37 },
  { id: "anyscale-llama-70b", name: "Llama 3.3 70B", provider: "Anyscale", latencyMs: 740, costPerMin: "$0.006/min", intelligence: 24 },
  { id: "azure-gpt-5.4", name: "GPT-5.4 (Azure)", provider: "Azure OpenAI", latencyMs: 830, costPerMin: "$0.010/min", intelligence: 28 },
  { id: "cerebras-llama-8b", name: "Llama 3.1 8B", provider: "Cerebras", latencyMs: 190, costPerMin: "$0.002/min", intelligence: 14 },
  { id: "custom-llm", name: "Custom Endpoint", provider: "Custom LLM", latencyMs: 900, costPerMin: "$0.000/min" },
  { id: "deepinfra-qwen", name: "Qwen 3 32B", provider: "DeepInfra", latencyMs: 680, costPerMin: "$0.004/min", intelligence: 22 },
  { id: "deepseek-v3", name: "DeepSeek V3", provider: "Deepseek", latencyMs: 940, costPerMin: "$0.003/min", intelligence: 31 },
  { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "Google", latencyMs: 1020, costPerMin: "$0.011/min", intelligence: 40 },
  { id: "gemini-3-flash", name: "Gemini 3 Flash", provider: "Google", latencyMs: 480, costPerMin: "$0.003/min", intelligence: 26 },
  { id: "groq-llama-70b", name: "Llama 3.3 70B Versatile", provider: "Groq", latencyMs: 230, costPerMin: "$0.003/min", intelligence: 24 },
  { id: "inflection-3-pi", name: "Inflection 3 Pi", provider: "Inflection AI", latencyMs: 810, costPerMin: "$0.008/min", intelligence: 21 },
  { id: "minimax-m2", name: "MiniMax M2", provider: "MiniMax", latencyMs: 870, costPerMin: "$0.005/min", intelligence: 29 },
  { id: "mistral-large", name: "Mistral Large", provider: "Mistral", latencyMs: 790, costPerMin: "$0.008/min", intelligence: 30 },
  { id: "openrouter-auto", name: "Auto Router", provider: "OpenRouter", latencyMs: 950, costPerMin: "$0.010/min" },
  { id: "perplexity-sonar", name: "Sonar", provider: "Perplexity AI", latencyMs: 1100, costPerMin: "$0.009/min", intelligence: 23 },
  { id: "together-llama-70b", name: "Llama 3.3 70B Turbo", provider: "Together AI", latencyMs: 700, costPerMin: "$0.005/min", intelligence: 24 },
  { id: "grok-4", name: "Grok 4", provider: "xAI", latencyMs: 990, costPerMin: "$0.012/min", intelligence: 39 },
];

const TOOL_STRICT_OPTIONS = ["Off", "Auto", "On"];

/** "1250ms · $0.010/min · 36 Intelligence" — intelligence is dropped when unscored. */
function modelMeta(m: LlmModel) {
  const parts = [`${m.latencyMs}ms`, m.costPerMin];
  if (m.intelligence !== undefined) parts.push(`${m.intelligence} Intelligence`);
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ */

function ModelPicker({ value, onChange }: { value: LlmModel; onChange: (m: LlmModel) => void }) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("All");
  const [sort, setSort] = useState(LLM_SORT_OPTIONS[0]);
  const ref = useDismiss(open, () => setOpen(false));

  const rows = useMemo(() => {
    const list = LLM_MODELS.filter(
      (m) =>
        (provider === "All" || m.provider === provider) &&
        m.name.toLowerCase().includes(query.trim().toLowerCase()),
    );
    return [...list].sort((a, b) => {
      if (sort === "Low latency") return a.latencyMs - b.latencyMs;
      if (sort === "High intelligence") return (b.intelligence ?? -1) - (a.intelligence ?? -1);
      return parseFloat(a.costPerMin.slice(1)) - parseFloat(b.costPerMin.slice(1));
    });
  }, [query, provider, sort]);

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
            {value.provider.charAt(0)}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{value.name}</span>
            <span className="block truncate text-xs text-white/50">{modelMeta(value)}</span>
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
            sortOptions={LLM_SORT_OPTIONS}
            sortValue={sort}
            onSortChange={setSort}
            providers={LLM_PROVIDERS}
            provider={provider}
            onProviderChange={setProvider}
          />
          <div className="max-h-[320px] overflow-y-auto overscroll-contain rounded-b-md pb-1">
            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-white/40">No models match.</p>
            ) : (
              rows.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    onChange(m);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-zinc-800",
                    m.id === value.id && "bg-zinc-800/60",
                  )}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-zinc-700 text-[10px] font-bold text-white">
                    {m.provider.charAt(0)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-white">{m.name}</span>
                    <span className="block truncate text-xs text-white/50">{modelMeta(m)}</span>
                  </span>
                  {m.id === value.id ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
                </button>
              ))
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
  onModelChange,
}: {
  open: boolean;
  onClose: () => void;
  /** Lets the parent mirror the picked model onto the MODEL summary card. */
  onModelChange?: (m: LlmModel) => void;
}) {
  const [model, setModel] = useState<LlmModel>(LLM_MODELS[0]);
  const [temperature, setTemperature] = useState(0.5);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxTokens, setMaxTokens] = useState(250);
  const [fastTurns, setFastTurns] = useState(0);
  const [cacheRetention, setCacheRetention] = useState("In memory");
  const [cacheKey, setCacheKey] = useState("");
  const [toolStrict, setToolStrict] = useState("Off");

  if (!open) return null;

  const pickModel = (m: LlmModel) => {
    setModel(m);
    onModelChange?.(m);
  };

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
        <ModelPicker value={model} onChange={pickModel} />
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
