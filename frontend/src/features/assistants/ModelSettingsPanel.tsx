"use client";

import { useState } from "react";
import {
  Brain,
  Thermometer,
  Boxes,
  FastForward,
  Database,
  KeyRound,
  Wrench,
} from "lucide-react";
import type { ModelProvider } from "@/types/acalys-assistant";
import { CatalogModelPicker, type CatalogModelChoice } from "./CatalogModelPicker";
import {
  Collapsible,
  Dropdown,
  Field,
  InfoDot,
  NumberInput,
  PanelShell,
  SegmentedControl,
  Slider,
} from "./panel-primitives";

/* ------------------------------------------------------------------ */
/* Model providers                                                     */
/* ------------------------------------------------------------------ */

/** What the picker saves: a provider and that provider's own model id, never a display name. */
export type ModelChoice = CatalogModelChoice<ModelProvider>;

/**
 * The providers an Assistant may select for its model, as the Assistant schema spells them. The
 * catalogue's `selectable` flag decides which appear; this map only supplies their labels and keeps
 * the saved provider inside the Assistant type.
 */
const MODEL_PROVIDER_LABELS: Readonly<Record<ModelProvider, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  groq: "Groq",
  together: "Together AI",
  anyscale: "Anyscale",
  "custom-llm": "Custom LLM",
};

const TOOL_STRICT_OPTIONS = ["Off", "Auto", "On"];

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
  const [temperature, setTemperature] = useState(0.5);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxTokens, setMaxTokens] = useState(250);
  const [fastTurns, setFastTurns] = useState(0);
  const [cacheRetention, setCacheRetention] = useState("In memory");
  const [cacheKey, setCacheKey] = useState("");
  const [toolStrict, setToolStrict] = useState("Off");

  // The picker loads the catalogue when it mounts, so a closed panel -- which renders nothing --
  // never fetches it.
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
        <CatalogModelPicker
          kind="model"
          value={current}
          providerLabels={MODEL_PROVIDER_LABELS}
          onChange={(choice) => onModelChange?.(choice)}
        />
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
