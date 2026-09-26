"use client";

import { useState } from "react";
import type { AdvancedConfig } from "@/types/acalys-assistant";
import {
  AudioLines,
  AlignLeft,
  BookOpen,
  Crown,
  Plus,
  Trash2,
  Shield,
  Lock,
  ExternalLink,
  Zap,
  Target,
  Timer,
  List,
  Globe,
  Network,
  Unplug,
  Clock,
  Radar,
  Hourglass,
  IndentDecrease,
  Mic,
  RefreshCw,
  Voicemail,
  PhoneOff,
  Grid3x3,
  Hash,
  FileText,
  Quote,
  Music,
  Video,
  MessageSquare,
  Cloud,
  Phone,
  Network as NetworkIcon,
  Search,
  Check,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Collapsible, Dropdown, Field, MiniSelect, Slider, Toggle, useDismiss } from "../panel-primitives";
import { STT_LANGUAGES, STT_MODELS, STT_PROVIDERS } from "../TranscriberSettingsPanel";
import { COUNTRIES } from "../countries";
import { VOICE_MODELS, VOICE_PROVIDERS } from "../VoiceSettingsPanel";
import { AssistantPlatformWebhook } from "../AssistantPlatformWebhook";
import { VoicemailDetectionSettings } from "./VoicemailDetectionSettings";
import { useRuntimeServer } from "../use-runtime-server";
import { useCredentials } from "../use-credentials";
import type { RuntimeServerHeader } from "@/lib/api/assistants";

/** The runtime message a Runtime Server subscribes to in order to receive Function Tool calls. */
const TOOL_CALLS_RUNTIME_MESSAGE = "runtime.tool.calls.requested";

/* ------------------------------------------------------------------ */
/* Section list                                                        */
/* ------------------------------------------------------------------ */

/**
 * Fallback voices currently exposed by each provider. Keep provider-specific
 * values explicit until the voice catalogue is synchronized from the backend.
 */
const FALLBACK_VOICES: Record<string, { id: string; name: string; tags: string[] }[]> = {
  ElevenLabs: [
    {
      id: "sarah",
      name: "Sarah mature, reassuring...",
      tags: [
        "Young adult woman with a confident and warm",
        "Mature quality and a reassuring",
        "Professional tone.",
      ],
    },
    { id: "rachel", name: "Rachel calm, narrative...", tags: ["Young adult woman", "Calm delivery", "Narration tone."] },
    { id: "adam", name: "Adam deep, articulate...", tags: ["Adult man", "Deep timbre", "Articulate tone."] },
  ],
};

/** The choice that means "send no Authorization header", distinct from any real credential. */
const NO_CREDENTIAL = "";

const SMART_ENDPOINTING = ["Off", "Acalys", "LiveKit"];

const RECORDING_FORMATS = ["WAV", "MP3"];

/** Comma-separated phrases, trimmed, deduplicated, and held to what the server accepts. */
export function parseEndCallPhrases(text: string): string[] {
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const raw of text.split(",")) {
    const phrase = raw.trim().replace(/\s+/g, " ").slice(0, 140);
    const key = phrase.toLowerCase();
    if (phrase.length < 2 || seen.has(key)) continue;
    seen.add(key);
    phrases.push(phrase);
    if (phrases.length === 50) break;
  }
  return phrases;
}

const KEYPAD_DELIMITERS = ["#", "*"];

const CLIENT_MESSAGES = [
  "assistant.speechStarted", "conversation-update", "function-call", "function-call-result",
  "hang", "metadata", "model-output", "speech-update", "status-update", "transcript",
  "tool-calls", "tool-calls-result", "tool.completed", "transfer-update", "user-interrupted",
  "voice-input", "workflow.node.started", "assistant.started",
];

const DEFAULT_CLIENT_MESSAGES = [
  "conversation-update", "function-call", "hang", "model-output", "speech-update",
  "status-update", "transcript", "tool-calls", "transfer-update", "user-interrupted",
  "voice-input", "workflow.node.started", "assistant.started",
];

const SERVER_MESSAGES = [
  "assistant.started", "assistant.speechStarted", "conversation-update", "transfer-update",
  "end-of-call-report", "function-call", "hang", "model-output", "phone-call-control",
  "speech-update", "status-update", "transcript", "Transcript (Final)", "tool-calls",
  "transfer-destination-request", "handoff-destination-request", "user-interrupted",
  "voice-input", "chat.created", "chat.deleted", "session.created", "session.updated",
  "session.deleted", "Artifact upload",
];

const DEFAULT_SERVER_MESSAGES = [
  "assistant.started", "conversation-update", "end-of-call-report", "function-call", "hang",
  "speech-update", "status-update", "tool-calls", "transfer-destination-request",
  "handoff-destination-request", "user-interrupted",
];

/**
 * LiveKit wait-function presets. Runtime benchmarking will ultimately own and
 * version these tuning values.
 */
const WAIT_FUNCTIONS: Record<string, string> = {
  Aggressive: "2000 / (1 + exp(-10 * (x - 0.5)))",
  Normal: "1700 / (1 + exp(-10 * (x - 0.5)))",
  Conservative: "20 + 500 * sqrt(x) + 2500 * x^3",
};

/* ------------------------------------------------------------------ */
/* Bits                                                                */
/* ------------------------------------------------------------------ */

function SectionCard({
  title,
  description,
  open,
  onToggle,
  children,
}: {
  title: string;
  description: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <Collapsible title={title} description={description} open={open} onToggle={onToggle}>
      {children}
    </Collapsible>
  );
}

function AddButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-zinc-800 bg-black/30 py-2.5 text-sm text-white transition-colors hover:bg-zinc-800/60"
    >
      <Plus className="h-4 w-4" />
      Add
    </button>
  );
}

function FallbackCard({
  index,
  provider,
  onDelete,
  children,
}: {
  index: number;
  provider: string;
  onDelete: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-3 space-y-3 rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-white/80">
          Fallback {index} • {provider}
        </span>
        <button
          type="button"
          aria-label={`Delete fallback ${index}`}
          onClick={onDelete}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
      {children}
    </div>
  );
}

function VoiceTag({ children }: { children: string }) {
  return (
    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] leading-4 text-white/70">{children}</span>
  );
}

function EndLabel({ children, hint }: { children: string; hint?: string }) {
  return (
    <span className="flex items-center gap-1">
      {children}
      {hint ? (
        <span title={hint} className="cursor-help text-white/40">
          ⓘ
        </span>
      ) : null}
    </span>
  );
}

/**
 * Slider that renders its own end labels, so they can carry the ⓘ affordances
 * the design shows on several of the voice settings.
 */
function LabelledSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  minLabel,
  maxLabel,
  display,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  minLabel: React.ReactNode;
  maxLabel: React.ReactNode;
  display: string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="mb-1.5 text-sm font-medium text-white">{label}</div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={label}
          onChange={(e) => onChange(Number(e.target.value))}
          className="h-1 flex-1 cursor-pointer appearance-none rounded-full outline-none
            [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none
            [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white
            [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-full
            [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white"
          style={{ background: `linear-gradient(to right, #14b8a6 ${pct}%, #3f3f46 ${pct}%)` }}
        />
        <span className="flex h-7 w-[64px] shrink-0 items-center justify-center rounded-md border border-zinc-700 bg-black font-mono text-xs text-white">
          {display}
        </span>
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-white/40">
        {minLabel}
        {maxLabel}
      </div>
    </div>
  );
}

/** Compact pill group used by Smart Endpointing. */
function PillGroup({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: string[];
  onChange: (v: string) => void;
  ariaLabel: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="flex shrink-0 rounded-lg border border-zinc-700 bg-black/40 p-0.5">
      {options.map((o) => (
        <button
          key={o}
          type="button"
          aria-pressed={o === value}
          onClick={() => onChange(o)}
          className={cn(
            "cursor-pointer rounded-md px-3 py-1 text-sm transition-colors",
            o === value ? "bg-zinc-800 font-medium text-teal-400" : "text-white/60 hover:text-white",
          )}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

function LinkButton({ children }: { children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-black/30 px-3 py-1.5 text-sm text-white transition-colors hover:bg-zinc-800/60"
    >
      {children}
    </button>
  );
}

/** Multi-select whose trigger shows chips and collapses the overflow. */
function ChipMultiSelect({
  ariaLabel,
  options,
  selected,
  onChange,
  placeholder,
  chipLimit = 3,
}: {
  ariaLabel: string;
  options: string[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  chipLimit?: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const rows = options.filter((o) => o.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = rows.length > 0 && rows.every((o) => selected.includes(o));
  const toggle = (o: string) =>
    onChange(selected.includes(o) ? selected.filter((x) => x !== o) : [...selected, o]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[38px] w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-black/40 px-2 py-1.5 text-left transition-colors hover:border-zinc-700"
      >
        {selected.length === 0 ? (
          <span className="px-1 text-sm text-white/40">{placeholder}</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {selected.slice(0, chipLimit).map((o) => (
              <MessageChip key={o} label={o} onRemove={() => toggle(o)} />
            ))}
            {selected.length > chipLimit ? (
              <MessageChip
                label={`+ ${selected.length - chipLimit} more`}
                onRemove={() => onChange(selected.slice(0, chipLimit))}
              />
            ) : null}
          </span>
        )}
        <ChevronDownIcon open={open} />
      </button>

      {open ? (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search..."
              aria-label={`Search ${ariaLabel}`}
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[300px] overflow-y-auto overscroll-contain py-1">
            <button
              type="button"
              onClick={() =>
                onChange(allSelected ? selected.filter((o) => !rows.includes(o)) : [...new Set([...selected, ...rows])])
              }
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              <TickBox on={allSelected} />
              Select All
            </button>
            {rows.map((o) => (
              <button
                key={o}
                type="button"
                onClick={() => toggle(o)}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
              >
                <TickBox on={selected.includes(o)} />
                {o}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MessageChip({ label, onRemove }: { label: string; onRemove: () => void }) {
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

function TickBox({ on }: { on: boolean }) {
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

function ChevronDownIcon({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** Country dial-code picker for the forwarding number. */
function CountrySelect({ value, onChange }: { value: string; onChange: (iso2: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const selected = COUNTRIES.find((c) => c.iso2 === value) ?? COUNTRIES[0];
  const q = query.trim().toLowerCase();
  const rows = COUNTRIES.filter(
    (c) => c.name.toLowerCase().includes(q) || c.dial.includes(q) || c.iso2.toLowerCase() === q,
  );

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-label="Country dialling code"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-full cursor-pointer items-center gap-1.5 rounded-l-lg border-r border-zinc-800 px-3 text-sm text-white transition-colors hover:bg-zinc-800/60"
      >
        <span className="text-base leading-none">{selected.flag}</span>
        <ChevronDownIcon open={open} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 w-[320px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search country or code"
              aria-label="Search country"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[280px] overflow-y-auto overscroll-contain py-1">
            {rows.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-white/40">No countries match.</p>
            ) : (
              rows.map((c) => (
                <button
                  key={c.iso2}
                  type="button"
                  onClick={() => {
                    onChange(c.iso2);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                >
                  <span className="text-base leading-none">{c.flag}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-white">{c.name}</span>
                  <span className="shrink-0 font-mono text-xs text-white/50">{c.dial}</span>
                  {c.iso2 === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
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
/* Fallback voice / transcriber entries                                */
/* ------------------------------------------------------------------ */

type VoiceFallback = {
  id: string;
  provider: string;
  voiceId: string;
  manualVoiceId: boolean;
  modelId: string;
  stability: number;
  clarity: number;
  speed: number;
  styleExaggeration: number;
  streamingLatency: number;
  speakerBoost: boolean;
  autoMode: boolean;
};

type TranscriberFallback = {
  id: string;
  provider: string;
  language: string;
  modelId: string;
  confidence: number;
  keyterms: string;
  eagerEndOfTurn: number;
  endOfTurnConfidence: number;
  endOfTurnTimeout: number;
};

function VoiceFallbackEntry({
  index,
  value,
  onChange,
  onDelete,
}: {
  index: number;
  value: VoiceFallback;
  onChange: (next: VoiceFallback) => void;
  onDelete: () => void;
}) {
  const [additionalOpen, setAdditionalOpen] = useState(false);

  const voices = FALLBACK_VOICES[value.provider] ?? [];
  const voice = voices.find((v) => v.id === value.voiceId) ?? voices[0];
  const providerModels = VOICE_MODELS.filter((m) => m.provider === value.provider);
  const model = VOICE_MODELS.find((m) => m.id === value.modelId) ?? providerModels[0];

  const set = <K extends keyof VoiceFallback>(key: K, v: VoiceFallback[K]) =>
    onChange({ ...value, [key]: v });

  return (
    <FallbackCard index={index} provider={value.provider} onDelete={onDelete}>
      <MiniSelect
        label="Provider"
        value={value.provider}
        options={VOICE_PROVIDERS.map((p) => ({ value: p, label: p }))}
        onChange={(p) => {
          const first = VOICE_MODELS.find((m) => m.provider === p);
          const firstVoice = (FALLBACK_VOICES[p] ?? [])[0];
          onChange({
            ...value,
            provider: p,
            modelId: first ? first.id : "",
            voiceId: firstVoice ? firstVoice.id : "",
          });
        }}
      />

      <div>
        <div className="mb-1 text-sm font-medium text-white">Voice</div>
        {voice ? (
          <Dropdown
            ariaLabel="Voice"
            value={voice.id}
            emptyText="No voices available for this provider."
            options={voices.map((v) => ({
              value: v.id,
              label: v.name,
              icon: <span className="h-6 w-6 shrink-0 rounded-full bg-gradient-to-br from-fuchsia-500 via-violet-500 to-cyan-400" />,
            }))}
            onChange={(v) => set("voiceId", v)}
          />
        ) : (
          <p className="rounded-lg border border-zinc-800 bg-black/30 px-3 py-2.5 text-sm text-white/40">
            No voices available for this provider.
          </p>
        )}
        {voice ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {voice.tags.map((t) => (
              <VoiceTag key={t}>{t}</VoiceTag>
            ))}
          </div>
        ) : null}
      </div>

      <button
        type="button"
        onClick={() => set("manualVoiceId", !value.manualVoiceId)}
        className="flex cursor-pointer items-center gap-2.5 text-sm text-white"
      >
        <span
          className={cn(
            "flex h-4 w-4 items-center justify-center rounded-[3px] border transition-colors",
            value.manualVoiceId ? "border-teal-500 bg-teal-500" : "border-zinc-600",
          )}
        >
          {value.manualVoiceId ? <span className="text-[10px] leading-none text-black">✓</span> : null}
        </span>
        Add Voice ID Manually
      </button>

      <div>
        <div className="text-sm font-medium text-white">Model</div>
        <p className="mb-1.5 text-xs text-white/50">This is the model that will be used.</p>
        <Dropdown
          ariaLabel="Voice model"
          value={model ? model.id : ""}
          emptyText="No models available for this provider."
          options={providerModels.map((m) => ({
            value: m.id,
            label: m.name,
            description: [
              `${m.latencyMs}ms`,
              m.costPerMin,
              m.humanness !== undefined ? `${m.humanness} Humanness` : null,
            ]
              .filter(Boolean)
              .join(" · "),
          }))}
          onChange={(v) => set("modelId", v)}
        />
      </div>

      <Collapsible
        title="Additional Configuration"
        description="Configure additional settings for the voice of your assistant."
        open={additionalOpen}
        onToggle={() => setAdditionalOpen((v) => !v)}
      >
        <div className="space-y-5">
          <Field
            icon={<BookOpen className="h-4 w-4" />}
            title="Pronunciation Dictionaries"
            description="Override pronunciation for specific words on this voice."
          >
            <Dropdown
              ariaLabel="Pronunciation dictionaries"
              placeholder="Select dictionaries"
              emptyText="No dictionaries available."
              value=""
              options={[]}
              onChange={() => {}}
            />
          </Field>

          <LabelledSlider
            label="Stability"
            value={value.stability}
            min={0}
            max={1}
            step={0.1}
            onChange={(v) => set("stability", Number(v.toFixed(1)))}
            minLabel={<EndLabel hint="Lower values make delivery more expressive.">More Variable</EndLabel>}
            maxLabel={<EndLabel hint="Higher values make delivery more consistent.">More Stable</EndLabel>}
            display={value.stability.toFixed(1)}
          />

          <LabelledSlider
            label="Clarity + Similarity"
            value={value.clarity}
            min={0}
            max={1}
            step={0.1}
            onChange={(v) => set("clarity", Number(v.toFixed(1)))}
            minLabel={<EndLabel hint="Lower values stray further from the original voice.">Low</EndLabel>}
            maxLabel={<EndLabel hint="Higher values stay closer to the original voice.">High</EndLabel>}
            display={value.clarity.toFixed(1)}
          />

          <LabelledSlider
            label="Speed"
            value={value.speed}
            min={0.5}
            max={2}
            step={0.1}
            onChange={(v) => set("speed", Number(v.toFixed(1)))}
            minLabel={<span>Slower</span>}
            maxLabel={<span>Faster</span>}
            display={value.speed.toFixed(1)}
          />

          <LabelledSlider
            label="Style Exaggeration"
            value={value.styleExaggeration}
            min={0}
            max={1}
            step={0.1}
            onChange={(v) => set("styleExaggeration", Number(v.toFixed(1)))}
            minLabel={<span>None (Fastest)</span>}
            maxLabel={<EndLabel hint="Higher values amplify the speaking style, at a latency cost.">Exaggerated</EndLabel>}
            display={value.styleExaggeration.toFixed(1)}
          />

          <LabelledSlider
            label="Optimize Streaming Latency"
            value={value.streamingLatency}
            min={0}
            max={4}
            step={1}
            onChange={(v) => set("streamingLatency", v)}
            minLabel={<span>More Latency</span>}
            maxLabel={<span>Less Latency</span>}
            display={String(value.streamingLatency)}
          />

          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-white">Use Speaker Boost</div>
              <p className="mt-0.5 text-xs text-white/50">
                Boost the similarity of the synthesized speech and the voice at the cost of some generation
                speed.
              </p>
            </div>
            <Toggle on={value.speakerBoost} onChange={(v) => set("speakerBoost", v)} label="Use Speaker Boost" />
          </div>

          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-white">Auto Mode</div>
              <p className="mt-0.5 text-xs text-white/50">
                Reduces latency for complete sentences but may affect quality with partial phrases.
              </p>
            </div>
            <Toggle on={value.autoMode} onChange={(v) => set("autoMode", v)} label="Auto Mode" />
          </div>
        </div>
      </Collapsible>
    </FallbackCard>
  );
}

function TranscriberFallbackEntry({
  index,
  value,
  onChange,
  onDelete,
}: {
  index: number;
  value: TranscriberFallback;
  onChange: (next: TranscriberFallback) => void;
  onDelete: () => void;
}) {
  const [additionalOpen, setAdditionalOpen] = useState(false);

  const providerModels = STT_MODELS.filter((m) => m.provider === value.provider);
  const model = STT_MODELS.find((m) => m.id === value.modelId) ?? providerModels[0];

  const set = <K extends keyof TranscriberFallback>(key: K, v: TranscriberFallback[K]) =>
    onChange({ ...value, [key]: v });

  return (
    <FallbackCard index={index} provider={value.provider} onDelete={onDelete}>
      <MiniSelect
        label="Provider"
        value={value.provider}
        options={STT_PROVIDERS.map((p) => ({ value: p, label: p }))}
        onChange={(p) => {
          const first = STT_MODELS.find((m) => m.provider === p);
          onChange({ ...value, provider: p, modelId: first ? first.id : "" });
        }}
      />
      <MiniSelect
        label="Language"
        value={value.language}
        options={STT_LANGUAGES.map((l) => ({ value: l, label: l }))}
        onChange={(l) => set("language", l)}
      />
      <MiniSelect
        label="Model"
        value={model ? model.id : ""}
        options={providerModels.map((m) => ({
          value: m.id,
          label: m.name,
          description: `${m.latencyMs}ms · ${m.wer} · ${m.costPerMin}`,
        }))}
        onChange={(v) => set("modelId", v)}
      />

      <Collapsible
        title="Additional Configuration"
        description="Configure additional settings for the transcriber of your assistant."
        open={additionalOpen}
        onToggle={() => setAdditionalOpen((v) => !v)}
      >
        <div className="space-y-5">
          <Field
            icon={<List className="h-4 w-4" />}
            title="Confidence Threshold"
            description="Transcripts below this confidence score will be filtered out."
          >
            <Slider
              ariaLabel="Confidence Threshold"
              value={value.confidence}
              min={0}
              max={1}
              step={0.01}
              onChange={(v) => set("confidence", Number(v.toFixed(2)))}
              minLabel="0"
              maxLabel="1.0"
              displayValue={value.confidence.toFixed(2)}
            />
          </Field>

          <Field
            icon={<List className="h-4 w-4" />}
            title="Keyterms"
            description="Keywords to boost recognition during transcription."
          >
            <input
              value={value.keyterms}
              onChange={(e) => set("keyterms", e.target.value)}
              placeholder="e.g. Acalys"
              aria-label="Keyterms"
              className="w-full rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
            <p className="mt-1.5 text-xs text-white/50">
              Currently ~{value.keyterms.trim() ? value.keyterms.trim().split(/\s+/).length : 0} tokens used.
            </p>
          </Field>

          <Field
            icon={<Zap className="h-4 w-4" />}
            title="Eager End of Turn Confidence"
            description="Threshold (0–1, lower = more eager) to fire eager end-of-turn detection. Enables EagerEndOfTurn and SpeechResumed events. Disabled by default — leave unset to disable."
          >
            <Slider
              ariaLabel="Eager End of Turn Confidence"
              value={value.eagerEndOfTurn}
              min={0}
              max={1}
              step={0.01}
              onChange={(v) => set("eagerEndOfTurn", Number(v.toFixed(2)))}
              minLabel="0"
              maxLabel="1.0"
              displayValue={value.eagerEndOfTurn.toFixed(2)}
            />
          </Field>

          <Field
            icon={<Target className="h-4 w-4" />}
            title="End of Turn Confidence"
            description="Confidence threshold required to finish a turn."
          >
            <Slider
              ariaLabel="End of Turn Confidence"
              value={value.endOfTurnConfidence}
              min={0.5}
              max={0.9}
              step={0.01}
              onChange={(v) => set("endOfTurnConfidence", Number(v.toFixed(2)))}
              minLabel="0.5"
              maxLabel="0.9"
              displayValue={value.endOfTurnConfidence.toFixed(2)}
            />
          </Field>

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="End of Turn Timeout"
            description="Maximum time to wait after speech before finishing a turn."
          >
            <Slider
              ariaLabel="End of Turn Timeout"
              value={value.endOfTurnTimeout}
              min={500}
              max={10000}
              step={100}
              onChange={(v) => set("endOfTurnTimeout", v)}
              minLabel="500ms"
              maxLabel="10s"
              displayValue={String(value.endOfTurnTimeout)}
            />
          </Field>
        </div>
      </Collapsible>
    </FallbackCard>
  );
}

/* ------------------------------------------------------------------ */

/**
 * Save controls for the Runtime Server card.
 *
 * Saving writes to the caller's DRAFT: Runtime Server configuration is versioned Assistant
 * behaviour, so it does not affect live calls until the Assistant is published. Saying so
 * here is the difference between a control that looks applied and one that is.
 */
function RuntimeServerSaveBar({ runtime }: { runtime: ReturnType<typeof useRuntimeServer> }) {
  const { status, dirty, save, reset, reload } = runtime;
  const busy = status.kind === "loading" || status.kind === "saving";

  if (status.kind === "error") {
    return (
      <div className="rounded-md border border-input px-4 py-4 text-center" role="alert">
        <p className="text-sm text-foreground">Could not load Runtime Server settings</p>
        <p className="mt-1 text-sm text-muted-foreground">{status.message}</p>
        <button
          type="button"
          onClick={reload}
          className="mt-3 inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-input bg-background px-3.5 text-sm text-foreground transition-colors hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="border-t border-input pt-4">
      {status.kind === "saveFailed" ? (
        <p className="mb-3 text-sm text-rose-300" role="alert">
          {status.conflict
            ? "This Assistant changed somewhere else. Reload to see the current settings before saving."
            : status.message}
          {status.conflict ? (
            <button type="button" onClick={reload} className="ml-2 cursor-pointer underline">
              Reload
            </button>
          ) : null}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          {status.kind === "saved"
            ? "Saved to your draft. Publish the Assistant to make it live."
            : "Changes are saved to your draft and take effect when you publish."}
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={reset}
            className="h-9 cursor-pointer rounded-md px-4 text-sm text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            Reset
          </button>
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={() => void save()}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {status.kind === "saving" ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

type AssistantAdvancedTabProps = {
  assistantId: string;
  advanced: AdvancedConfig;
  onUpdateAdvanced: (updates: Partial<AdvancedConfig>) => void;
};

export function AssistantAdvancedTab({ assistantId, advanced, onUpdateAdvanced }: AssistantAdvancedTabProps) {
  const [openSections, setOpenSections] = useState<string[]>([]);
  const [voiceFallbacks, setVoiceFallbacks] = useState<VoiceFallback[]>([]);
  const [transcriberFallbacks, setTranscriberFallbacks] = useState<TranscriberFallback[]>([]);
  const [hipaa, setHipaa] = useState(false);
  const [zdr, setZdr] = useState(false);

  // Webhook Server -- server-backed. These controls previously held local state that was
  // discarded on unmount; they now read and write the Assistant's draft through the API.
  const runtime = useRuntimeServer(assistantId);
  const serverUrl = runtime.config?.url ?? "";
  const setServerUrl = (value: string) => runtime.update({ url: value });
  const serverTimeout = runtime.config?.timeoutSeconds ?? 20;
  const setServerTimeout = (value: number) => runtime.update({ timeoutSeconds: Math.round(value) });
  // Real organization credentials, and the Assistant's current selection. Previously a
  // hardcoded ["No authentication"] list bound to local state that went nowhere.
  const credentials = useCredentials();
  const credential = runtime.config?.credentialId ?? NO_CREDENTIAL;
  const headers: RuntimeServerHeader[] = runtime.config?.headers ?? [];
  // The Runtime Server's tool-call subscription. With it, a Function Tool that sends a tool-call
  // envelope and has no Server URL of its own delivers here; without it, nothing does.
  const serverMessagesSaved = runtime.config?.messages ?? [];
  const receivesToolCalls = serverMessagesSaved.includes(TOOL_CALLS_RUNTIME_MESSAGE);
  const setReceivesToolCalls = (on: boolean) => runtime.update({
    messages: on
      ? [...serverMessagesSaved.filter((type) => type !== TOOL_CALLS_RUNTIME_MESSAGE), TOOL_CALLS_RUNTIME_MESSAGE]
      : serverMessagesSaved.filter((type) => type !== TOOL_CALLS_RUNTIME_MESSAGE),
  });

  // Start Speaking Plan
  const [waitSeconds, setWaitSeconds] = useState(0.4);
  const [smartEndpointing, setSmartEndpointing] = useState("Off");
  const [onPunctuation, setOnPunctuation] = useState(0.1);
  const [onNoPunctuation, setOnNoPunctuation] = useState(1.5);
  const [onNumber, setOnNumber] = useState(0.5);
  const [waitFunction, setWaitFunction] = useState("Aggressive");
  const [waitFunctionAdvanced, setWaitFunctionAdvanced] = useState(false);
  const [waitExpression, setWaitExpression] = useState(WAIT_FUNCTIONS.Aggressive);

  // Stop Speaking Plan
  const [numberOfWords, setNumberOfWords] = useState(0);
  const [voiceSeconds, setVoiceSeconds] = useState(0.2);
  const [backOffSeconds, setBackOffSeconds] = useState(1);

  // Call timeout values are part of the Assistant draft and are enforced by runtime-session.
  // Keeping local defaults here previously made the controls look saved while discarding them
  // when the tab unmounted.
  const silenceTimeout = advanced.silenceTimeoutSeconds;
  const setSilenceTimeout = (value: number) => onUpdateAdvanced({ silenceTimeoutSeconds: value });
  const maximumDuration = advanced.maxDurationSeconds;
  const setMaximumDuration = (value: number) => onUpdateAdvanced({ maxDurationSeconds: value });

  // Keypad Input Settings
  const [keypadEnabled, setKeypadEnabled] = useState(false);
  const [keypadTimeout, setKeypadTimeout] = useState(2);
  const [delimiters, setDelimiters] = useState<string[]>([]);

  // Recording & Artifacts
  const audioRecording = advanced.recordingEnabled;
  const setAudioRecording = (value: boolean) => onUpdateAdvanced({ recordingEnabled: value });
  // Backed by the Assistant's persisted logging policy, not local state: the runtime honours
  // it per Squad member.
  const logging = advanced.loggingEnabled ?? true;
  const setLogging = (value: boolean) => onUpdateAdvanced({ loggingEnabled: value });
  // Backed by the Assistant's persisted transcript plan, not local state: this toggle is a
  // privacy control that the runtime honours per Squad member.
  const transcript = advanced.transcriptPlan?.enabled ?? true;
  const setTranscript = (value: boolean) =>
    onUpdateAdvanced({
      transcriptPlan: {
        enabled: value,
        assistantName: advanced.transcriptPlan?.assistantName ?? "",
        userName: advanced.transcriptPlan?.userName ?? "",
      },
    });
  const [recordingFormat, setRecordingFormat] = useState("WAV");
  const [videoRecording, setVideoRecording] = useState(false);

  // Messaging
  const [clientMessages, setClientMessages] = useState<string[]>(DEFAULT_CLIENT_MESSAGES);
  const [serverMessages, setServerMessages] = useState<string[]>(DEFAULT_SERVER_MESSAGES);
  // Server state, not component state: this used to be a `useState` that was never saved and
  // was gone on reload, while the runtime had nothing to speak.
  const voicemailMessage = advanced.voicemailMessage;
  const setVoicemailMessage = (value: string) => onUpdateAdvanced({ voicemailMessage: value });
  // Server state, like the voicemail message: the runtime speaks it as the Assistant hangs up.
  const endCallMessage = advanced.endCallMessage ?? "";
  const setEndCallMessage = (value: string) => onUpdateAdvanced({ endCallMessage: value });
  const endCallPhrases = advanced.endCallPhrases ?? [];
  const [idleMessages, setIdleMessages] = useState<string[]>([]);
  const [maxIdleMessages, setMaxIdleMessages] = useState(3);
  const [idleTimeout, setIdleTimeout] = useState(7.5);

  // Deprecated
  const [endCallFunction, setEndCallFunction] = useState(false);
  const [dialKeypad, setDialKeypad] = useState(false);
  const [forwardingCountry, setForwardingCountry] = useState("US");
  const [forwardingNumber, setForwardingNumber] = useState("");

  const isOpen = (title: string) => openSections.includes(title);
  const toggleSection = (title: string) =>
    setOpenSections((prev) => (prev.includes(title) ? prev.filter((t) => t !== title) : [...prev, title]));

  const addVoiceFallback = () =>
    setVoiceFallbacks((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        provider: "ElevenLabs",
        voiceId: "sarah",
        manualVoiceId: false,
        modelId: "eleven-turbo-v3",
        stability: 0.5,
        clarity: 0.8,
        speed: 1,
        styleExaggeration: 0,
        streamingLatency: 1,
        speakerBoost: false,
        autoMode: false,
      },
    ]);

  const addTranscriberFallback = () =>
    setTranscriberFallbacks((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        provider: "Deepgram",
        language: "English",
        modelId: "flux-general-english",
        confidence: 0.4,
        keyterms: "",
        eagerEndOfTurn: 0,
        endOfTurnConfidence: 0.7,
        endOfTurnTimeout: 5000,
      },
    ]);

  return (
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-3" data-assistant-id={assistantId}>
      <SectionCard
        title="Fallbacks"
        description="Backups if the primary fails"
        open={isOpen("Fallbacks")}
        onToggle={() => toggleSection("Fallbacks")}
      >
        <div className="space-y-6">
          <Field
            icon={<AudioLines className="h-4 w-4" />}
            title="Fallback Voices"
            description="Voice used when the primary voice fails"
          >
            <AddButton onClick={addVoiceFallback} />
            {voiceFallbacks.map((f, i) => (
              <VoiceFallbackEntry
                key={f.id}
                index={i + 1}
                value={f}
                onChange={(next) =>
                  setVoiceFallbacks((prev) => prev.map((x) => (x.id === f.id ? next : x)))
                }
                onDelete={() => setVoiceFallbacks((prev) => prev.filter((x) => x.id !== f.id))}
              />
            ))}
          </Field>

          <Field
            icon={<AlignLeft className="h-4 w-4" />}
            title="Fallback Transcriber"
            description="Backup STT provider if the primary fails"
          >
            <AddButton onClick={addTranscriberFallback} />
            {transcriberFallbacks.map((f, i) => (
              <TranscriberFallbackEntry
                key={f.id}
                index={i + 1}
                value={f}
                onChange={(next) =>
                  setTranscriberFallbacks((prev) => prev.map((x) => (x.id === f.id ? next : x)))
                }
                onDelete={() => setTranscriberFallbacks((prev) => prev.filter((x) => x.id !== f.id))}
              />
            ))}
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Compliance"
        description="Configure how the system retains and communicates data retention"
        open={isOpen("Compliance")}
        onToggle={() => toggleSection("Compliance")}
      >
        <div className="space-y-5">
          <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-8">
            <Crown className="h-7 w-7 text-zinc-600" strokeWidth={1.5} />
            <p className="mt-3 text-sm font-semibold text-white">Recording Consent Plan</p>
            <p className="mt-1 max-w-[640px] text-center text-xs leading-[18px] text-white/50">
              Ask for consent at the start of the call without storing recordings, logs, or transcripts until
              the user consents. Available on Enterprise plans.
            </p>
          </div>

          <Field
            icon={<Shield className="h-4 w-4" />}
            title="HIPAA Compliance"
            trailing={<Toggle on={hipaa} onChange={setHipaa} label="HIPAA Compliance" />}
          >
            <p className="-mt-1.5 text-xs text-white/50">
              Purchase the HIPAA add-on to enable HIPAA compliance.{" "}
              <a href="#" className="inline-flex items-center gap-0.5 text-teal-400 hover:underline">
                Go to Billing
                <ExternalLink className="h-3 w-3" />
              </a>
            </p>
          </Field>

          <Field
            icon={<Lock className="h-4 w-4" />}
            title="Zero Data Retention (ZDR)"
            trailing={<Toggle on={zdr} onChange={setZdr} label="Zero Data Retention" />}
          >
            <p className="-mt-1.5 text-xs text-white/50">
              Purchase the ZDR add-on to enable Zero Data Retention.{" "}
              <a href="#" className="inline-flex items-center gap-0.5 text-teal-400 hover:underline">
                Go to Billing
                <ExternalLink className="h-3 w-3" />
              </a>
            </p>
          </Field>
        </div>
      </SectionCard>


      <SectionCard
        title="Webhook Server"
        description="Configure a webhook server to connect tools and events to your assistant."
        open={isOpen("Webhook Server")}
        onToggle={() => toggleSection("Webhook Server")}
      >
        <div className="space-y-6">
          <Field
            icon={<Globe className="h-4 w-4" />}
            title="Server URL"
            description="Webhook and tool request endpoint."
          >
            <textarea
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              rows={2}
              placeholder="https://api.example.com/function"
              aria-label="Server URL"
              className="w-full resize-y rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<Cloud className="h-4 w-4" />}
            title="Receive tool calls"
            description="Function Tools with no Server URL of their own send their tool calls to this server. Requires a Server URL."
            trailing={
              <Toggle
                on={receivesToolCalls}
                onChange={(on) => { if (runtime.config && (serverUrl.trim() || !on)) setReceivesToolCalls(on); }}
                label="Receive tool calls"
              />
            }
          />

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="Timeout"
            description="Server request timeout in seconds."
          >
            <Slider
              ariaLabel="Timeout"
              value={serverTimeout}
              min={1}
              max={300}
              step={1}
              onChange={setServerTimeout}
              minLabel="1 sec"
              maxLabel="300 sec"
              displayValue={String(serverTimeout)}
            />
          </Field>

          <Field
            icon={<Lock className="h-4 w-4" />}
            title="Authorization"
            description="Select a custom credential to authenticate API requests."
          >
            <div className="space-y-3">
              <div className="flex justify-end">
                <LinkButton>
                  <Plus className="h-4 w-4" />
                  Add New
                  <ExternalLink className="h-3 w-3 text-white/50" />
                </LinkButton>
              </div>

              <div>
                <div className="mb-1.5 text-sm font-medium text-white">Credential</div>
                <Dropdown
                  ariaLabel="Credential"
                  value={credential}
                  options={[
                    { value: NO_CREDENTIAL, label: "No authentication" },
                    ...credentials.items.map((item: { id: string; name: string }) => ({ value: item.id, label: item.name })),
                  ]}
                  onChange={(value) => runtime.update({ credentialId: value === NO_CREDENTIAL ? null : value })}
                />
              </div>

              {credentials.items.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-8">
                <Lock className="h-6 w-6 text-zinc-600" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-white">
                  {credentials.error ? "Could not load credentials" : "No custom credentials available"}
                </p>
                <p className="mt-1 text-xs text-white/50">
                  {credentials.error ?? "Create a custom credential to authenticate your API requests."}
                </p>
                <div className="mt-4">
                  <LinkButton>
                    <Plus className="h-4 w-4" />
                    Create Credential
                    <ExternalLink className="h-3 w-3 text-white/50" />
                  </LinkButton>
                </div>
              </div>
              ) : null}
            </div>
          </Field>

          <Field
            icon={<List className="h-4 w-4" />}
            title="HTTP Headers"
            description="Custom headers to include in the request."
            trailing={
              <button
                type="button"
                onClick={() => runtime.update({ headers: [...headers, { name: "", value: "" }] })}
                disabled={!runtime.config}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-black/30 px-3 py-1.5 text-sm text-white transition-colors hover:bg-zinc-800/60"
              >
                <Plus className="h-4 w-4" />
                Add Header
              </button>
            }
          >
            {headers.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-8">
                <Unplug className="h-6 w-6 text-zinc-600" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-white">No Headers Configured</p>
              </div>
            ) : (
              <div className="space-y-2">
                {headers.map((h, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <input
                      value={h.name}
                      onChange={(e) =>
                        runtime.update({
                          headers: headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)),
                        })
                      }
                      placeholder="Header Name"
                      aria-label={`Header ${i + 1} name`}
                      className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                    />
                    <input
                      value={h.value}
                      onChange={(e) =>
                        runtime.update({
                          headers: headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)),
                        })
                      }
                      type="password"
                      placeholder={h.name && !h.value ? "Saved — leave blank to keep" : "Value"}
                      aria-label={`Header ${i + 1} value`}
                      className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                    />
                    <button
                      type="button"
                      aria-label={`Delete header ${i + 1}`}
                      onClick={() => runtime.update({ headers: headers.filter((_, j) => j !== i) })}
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </Field>

          <Field
            icon={<Network className="h-4 w-4" />}
            title="Static IP Addresses"
            description="Not available yet. Acalys does not operate a fixed egress range, so enabling this would promise a firewall guarantee it cannot keep."
            trailing={
              <span className="shrink-0 rounded-md border border-input px-2 py-1 text-xs text-muted-foreground">
                Unavailable
              </span>
            }
          />

          <RuntimeServerSaveBar runtime={runtime} />
        </div>
      </SectionCard>

      {/*
        Deliberately its own section rather than a field inside "Webhook Server" above.
        That card mirrors the Vapi-compatible runtime Server URL, which handles live-call
        messages. Platform events are a different contract -- control-plane facts about this
        Assistant -- and nesting them together made the familiar field ambiguous.
      */}
      <SectionCard
        title="Acalys platform events"
        description="Where Acalys sends platform events about this Assistant, such as configuration and Call lifecycle updates. Separate from the Server URL used by live calls."
        open={isOpen("Acalys platform events")}
        onToggle={() => toggleSection("Acalys platform events")}
      >
        <AssistantPlatformWebhook assistantId={assistantId} />
      </SectionCard>

      <SectionCard
        title="Start Speaking Plan"
        description="Plan for when the assistant should start talking."
        open={isOpen("Start Speaking Plan")}
        onToggle={() => toggleSection("Start Speaking Plan")}
      >
        <div className="space-y-6">
          <Field
            icon={<Clock className="h-4 w-4" />}
            title="Wait Seconds"
            description="How long the assistant waits before speaking."
          >
            <Slider
              ariaLabel="Wait Seconds"
              value={waitSeconds}
              min={0}
              max={5}
              step={0.1}
              onChange={(v) => setWaitSeconds(Number(v.toFixed(1)))}
              minLabel="0 sec"
              maxLabel="5 sec"
              displayValue={waitSeconds.toFixed(1)}
            />
          </Field>

          <Field
            icon={<Radar className="h-4 w-4" />}
            title="Smart Endpointing"
            description="Enable for more accurate speech endpoint detection. LiveKit is only available in English."
            trailing={
              <PillGroup
                ariaLabel="Smart Endpointing"
                value={smartEndpointing}
                options={SMART_ENDPOINTING}
                onChange={setSmartEndpointing}
              />
            }
          />

          {/* Off exposes the per-ending delays; LiveKit swaps them for a wait
              function; Acalys-managed endpointing shows neither. */}
          {smartEndpointing === "Off" ? (
            <>
              <Field
                icon={<Clock className="h-4 w-4" />}
                title="On Punctuation Seconds"
                description="Minimum seconds to wait after transcription ending with punctuation."
              >
                <Slider
                  ariaLabel="On Punctuation Seconds"
                  value={onPunctuation}
                  min={0}
                  max={3}
                  step={0.1}
                  onChange={(v) => setOnPunctuation(Number(v.toFixed(1)))}
                  minLabel="0 sec"
                  maxLabel="3 sec"
                  displayValue={onPunctuation.toFixed(1)}
                />
              </Field>

              <Field
                icon={<Clock className="h-4 w-4" />}
                title="On No Punctuation Seconds"
                description="Minimum seconds to wait after transcription ending without punctuation."
              >
                <Slider
                  ariaLabel="On No Punctuation Seconds"
                  value={onNoPunctuation}
                  min={0}
                  max={3}
                  step={0.1}
                  onChange={(v) => setOnNoPunctuation(Number(v.toFixed(1)))}
                  minLabel="0 sec"
                  maxLabel="3 sec"
                  displayValue={onNoPunctuation.toFixed(1)}
                />
              </Field>

              <Field
                icon={<Clock className="h-4 w-4" />}
                title="On Number Seconds"
                description="Minimum seconds to wait after transcription ending with a number."
              >
                <Slider
                  ariaLabel="On Number Seconds"
                  value={onNumber}
                  min={0}
                  max={3}
                  step={0.1}
                  onChange={(v) => setOnNumber(Number(v.toFixed(1)))}
                  minLabel="0 sec"
                  maxLabel="3 sec"
                  displayValue={onNumber.toFixed(1)}
                />
              </Field>
            </>
          ) : null}

          {smartEndpointing === "LiveKit" ? (
            <Field
              icon={<Hourglass className="h-4 w-4" />}
              title="Wait Function"
              description="Expression that determines wait time based on the probability that the user is still speaking (only used with LiveKit)."
              trailing={
                <button
                  type="button"
                  onClick={() => {
                    // Entering advanced mode seeds the editor with the preset
                    // currently selected, so the switch is non-destructive.
                    if (!waitFunctionAdvanced) setWaitExpression(WAIT_FUNCTIONS[waitFunction]);
                    setWaitFunctionAdvanced((v) => !v);
                  }}
                  className="shrink-0 cursor-pointer text-sm font-medium text-white transition-colors hover:text-teal-400"
                >
                  {waitFunctionAdvanced ? "Use Simple Mode" : "Use Advanced Mode"}
                </button>
              }
            >
              {waitFunctionAdvanced ? (
                <input
                  value={waitExpression}
                  onChange={(e) => setWaitExpression(e.target.value)}
                  placeholder="2000 / (1 + exp(-10 * (x - 0.5)))"
                  aria-label="Wait function expression"
                  className="w-full rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                />
              ) : (
                <>
                  <Dropdown
                    ariaLabel="Wait function preset"
                    value={waitFunction}
                    options={Object.keys(WAIT_FUNCTIONS).map((k) => ({ value: k, label: k }))}
                    onChange={setWaitFunction}
                  />
                  <p className="mt-3 text-sm text-white">
                    <span className="font-semibold">Function: </span>
                    <span className="font-mono text-teal-400">{WAIT_FUNCTIONS[waitFunction]}</span>
                  </p>
                </>
              )}
            </Field>
          ) : null}
        </div>
      </SectionCard>

      <SectionCard
        title="Stop Speaking Plan"
        description="Plan for when the assistant should stop talking."
        open={isOpen("Stop Speaking Plan")}
        onToggle={() => toggleSection("Stop Speaking Plan")}
      >
        <div className="space-y-6">
          <Field
            icon={<IndentDecrease className="h-4 w-4" />}
            title="Number of Words"
            description="Number of words customer has to say before the assistant stops talking."
          >
            <Slider
              ariaLabel="Number of Words"
              value={numberOfWords}
              min={0}
              max={10}
              step={1}
              onChange={setNumberOfWords}
              minLabel="0"
              maxLabel="10"
              displayValue={String(numberOfWords)}
            />
          </Field>

          <Field
            icon={<Mic className="h-4 w-4" />}
            title="Voice Seconds"
            description="Seconds customer has to speak before the assistant stops talking."
          >
            <Slider
              ariaLabel="Voice Seconds"
              value={voiceSeconds}
              min={0}
              max={0.5}
              step={0.1}
              onChange={(v) => setVoiceSeconds(Number(v.toFixed(1)))}
              minLabel="0 sec"
              maxLabel="0.5 sec"
              displayValue={voiceSeconds.toFixed(1)}
            />
          </Field>

          <Field
            icon={<RefreshCw className="h-4 w-4" />}
            title="Back Off Seconds"
            description="Seconds to wait before the assistant starts talking again after being interrupted."
          >
            <Slider
              ariaLabel="Back Off Seconds"
              value={backOffSeconds}
              min={0}
              max={10}
              step={0.1}
              onChange={(v) => setBackOffSeconds(Number(v.toFixed(1)))}
              minLabel="0 sec"
              maxLabel="10 sec"
              displayValue={String(backOffSeconds)}
            />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Voicemail Detection"
        description="Configure how the assistant detects and handles voicemail."
        open={isOpen("Voicemail Detection")}
        onToggle={() => toggleSection("Voicemail Detection")}
      >
        <VoicemailDetectionSettings advanced={advanced} onUpdateAdvanced={onUpdateAdvanced} />
      </SectionCard>

      <SectionCard
        title="Call Timeout Settings"
        description="Configure when the assistant should end a call based on silence or duration."
        open={isOpen("Call Timeout Settings")}
        onToggle={() => toggleSection("Call Timeout Settings")}
      >
        <div className="space-y-6">
          <Field
            icon={<PhoneOff className="h-4 w-4" />}
            title="Silence Timeout"
            description="How long to wait before a call is automatically ended due to inactivity."
          >
            <Slider
              ariaLabel="Silence Timeout"
              value={silenceTimeout}
              min={5}
              max={3600}
              step={1}
              onChange={setSilenceTimeout}
              minLabel="5 sec"
              maxLabel="3600 sec"
              displayValue={String(silenceTimeout)}
            />
          </Field>

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="Maximum Duration"
            description="The maximum number of seconds a call will last."
          >
            <Slider
              ariaLabel="Maximum Duration"
              value={maximumDuration}
              min={10}
              max={43200}
              step={10}
              onChange={setMaximumDuration}
              minLabel="10 sec"
              maxLabel="43200 sec"
              displayValue={String(maximumDuration)}
            />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Keypad Input Settings"
        description="Configure whether a user can input digits via the keypad, and when to process the input."
        open={isOpen("Keypad Input Settings")}
        onToggle={() => toggleSection("Keypad Input Settings")}
      >
        <div className="space-y-6">
          <Field
            icon={<Grid3x3 className="h-4 w-4" />}
            title="Enable Keypad Input"
            description="Accept user input via the keypad"
            trailing={<Toggle on={keypadEnabled} onChange={setKeypadEnabled} label="Enable Keypad Input" />}
          />

          <Field
            icon={<Hourglass className="h-4 w-4" />}
            title="Timeout"
            description="The number of seconds to wait before processing the user's keypad input. Set to 0 to only wait for a delimiter."
          >
            <Slider
              ariaLabel="Keypad timeout"
              value={keypadTimeout}
              min={0}
              max={10}
              step={0.1}
              onChange={(v) => setKeypadTimeout(Number(v.toFixed(1)))}
              minLabel="0 sec"
              maxLabel="10 sec"
              displayValue={keypadTimeout.toFixed(1)}
            />
          </Field>

          <Field
            icon={<Hash className="h-4 w-4" />}
            title="Delimiter"
            description="A character that will be used to determine when to process the user's keypad input. If both delimiter and timeout are set, the first to be reached will cause the input to be processed."
          >
            <div className="flex justify-end gap-4">
              {KEYPAD_DELIMITERS.map((d) => {
                const on = delimiters.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() =>
                      setDelimiters((prev) => (on ? prev.filter((x) => x !== d) : [...prev, d]))
                    }
                    className="flex cursor-pointer items-center gap-2 text-sm font-medium text-white"
                  >
                    <span
                      className={cn(
                        "flex h-4 w-4 items-center justify-center rounded-[3px] border transition-colors",
                        on ? "border-teal-500 bg-teal-500" : "border-zinc-600",
                      )}
                    >
                      {on ? <span className="text-[10px] leading-none text-black">✓</span> : null}
                    </span>
                    {d}
                  </button>
                );
              })}
            </div>
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Recording & Artifacts"
        description="Call recording, transcript, and artifact storing."
        open={isOpen("Recording & Artifacts")}
        onToggle={() => toggleSection("Recording & Artifacts")}
      >
        <div className="space-y-6">
          <Field
            icon={<Mic className="h-4 w-4" />}
            title="Audio Recording"
            description="Record the conversation. Disable on this assistant to keep its portion of squad conversations private."
            trailing={<Toggle on={audioRecording} onChange={setAudioRecording} label="Audio Recording" />}
          />
          <Field
            icon={<FileText className="h-4 w-4" />}
            title="Logging"
            description="Enable or disable logging during a call. Disable on this assistant to keep its portion of squad conversations private."
            trailing={<Toggle on={logging} onChange={setLogging} label="Logging" />}
          />
          <Field
            icon={<Quote className="h-4 w-4" />}
            title="Transcript"
            description="Enable or disable transcription during a call. Disable on this assistant to keep its portion of squad conversations private."
            trailing={<Toggle on={transcript} onChange={setTranscript} label="Transcript" />}
          />
          <Field
            icon={<Music className="h-4 w-4" />}
            title="Audio Recording Format"
            description="Choose the format for call recordings."
          >
            <Dropdown
              ariaLabel="Audio Recording Format"
              value={recordingFormat}
              options={RECORDING_FORMATS.map((f) => ({ value: f, label: f }))}
              onChange={setRecordingFormat}
            />
          </Field>
          <Field
            icon={<Video className="h-4 w-4" />}
            title="Video Recording"
            description="Enable or disable video recording during a web call. This will record the video of your user."
            trailing={<Toggle on={videoRecording} onChange={setVideoRecording} label="Video Recording" />}
          />
        </div>
      </SectionCard>

      <SectionCard
        title="Messaging"
        description="Message configuration for messages that are sent to and from the assistant."
        open={isOpen("Messaging")}
        onToggle={() => toggleSection("Messaging")}
      >
        <div className="space-y-6">
          <Field
            icon={<MessageSquare className="h-4 w-4" />}
            title="Client Messages"
            description="These are the messages that will be sent to the Client SDKs."
          >
            <ChipMultiSelect
              ariaLabel="Client Messages"
              placeholder="Select client messages"
              options={CLIENT_MESSAGES}
              selected={clientMessages}
              onChange={setClientMessages}
            />
          </Field>

          <Field
            icon={<Cloud className="h-4 w-4" />}
            title="Server Messages"
            description="These are the messages that will be sent to the Server URL configured."
          >
            <ChipMultiSelect
              ariaLabel="Server Messages"
              placeholder="Select server messages"
              options={SERVER_MESSAGES}
              selected={serverMessages}
              onChange={setServerMessages}
            />
          </Field>

          <Field
            icon={<Voicemail className="h-4 w-4" />}
            title="Voicemail Message"
            description="Message the assistant will say if the call is forwarded to voicemail."
          >
            <textarea
              value={voicemailMessage}
              onChange={(e) => setVoicemailMessage(e.target.value)}
              rows={2}
              maxLength={1000}
              aria-label="Voicemail Message"
              className="w-full resize-y rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<PhoneOff className="h-4 w-4" />}
            title="End Call Message"
            description="Message the assistant will say if the call is ended."
          >
            <textarea
              value={endCallMessage}
              onChange={(e) => setEndCallMessage(e.target.value)}
              rows={2}
              maxLength={1000}
              aria-label="End Call Message"
              className="w-full resize-y rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<PhoneOff className="h-4 w-4" />}
            title="End Call Phrases"
            description={`Comma-separated phrases that hang up the call when matched as a substring of the bot's transcript. Prefer multi-word phrases (e.g. "have a good day") to avoid false positives on conversational filler, and avoid extra punctuation or whitespace inside phrases — separate with commas only. For richer multi-variant goodbyes, use the End Call Tool.`}
          >
            {/* A draft saved on blur: parsing each keystroke would swallow a comma being typed. */}
            <textarea
              key={endCallPhrases.join("\u0000")}
              defaultValue={endCallPhrases.join(", ")}
              onBlur={(e) => {
                const next = parseEndCallPhrases(e.currentTarget.value);
                if (next.join("\u0000") !== endCallPhrases.join("\u0000")) onUpdateAdvanced({ endCallPhrases: next });
              }}
              placeholder="goodbye, talk to you soon"
              rows={2}
              aria-label="End Call Phrases"
              className="w-full resize-y rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<Quote className="h-4 w-4" />}
            title="Idle Messages"
            description="Messages that the assistant will speak when the user hasn't responded."
          >
            <ChipMultiSelect
              ariaLabel="Idle Messages"
              placeholder="Select idle messages"
              options={idleMessages}
              selected={idleMessages}
              onChange={setIdleMessages}
            />
          </Field>

          <Field
            icon={<IndentDecrease className="h-4 w-4" />}
            title="Max Idle Messages"
            description="Maximum number of times idle messages can be spoken during the call."
          >
            <Slider
              ariaLabel="Max Idle Messages"
              value={maxIdleMessages}
              min={1}
              max={10}
              step={1}
              onChange={setMaxIdleMessages}
              minLabel="1"
              maxLabel="10"
              displayValue={String(maxIdleMessages)}
            />
          </Field>

          <Field
            icon={<Hourglass className="h-4 w-4" />}
            title="Idle Timeout"
            description="Timeout in seconds before an idle message is spoken."
          >
            <Slider
              ariaLabel="Idle Timeout"
              value={idleTimeout}
              min={5}
              max={60}
              step={0.5}
              onChange={(v) => setIdleTimeout(Number(v.toFixed(1)))}
              minLabel="5 sec"
              maxLabel="60 sec"
              displayValue={idleTimeout.toFixed(1)}
            />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title="Deprecated"
        description="Legacy settings kept for backward compatibility. Prefer the modern equivalents where available."
        open={isOpen("Deprecated")}
        onToggle={() => toggleSection("Deprecated")}
      >
        <div className="space-y-6">
          <Field
            icon={<Phone className="h-4 w-4" />}
            title="Enable End Call Function"
            description="This will allow the assistant to end the call from its side. (Best for gpt-4 and bigger models.)"
            trailing={<Toggle on={endCallFunction} onChange={setEndCallFunction} label="Enable End Call Function" />}
          />

          <Field
            icon={<Grid3x3 className="h-4 w-4" />}
            title="Dial Keypad"
            description="This sets whether the assistant can dial digits on the keypad."
            trailing={<Toggle on={dialKeypad} onChange={setDialKeypad} label="Dial Keypad" />}
          />

          <Field
            icon={<Phone className="h-4 w-4" />}
            title="Forwarding Phone Number"
            description="This phone number will be used to transfer calls from the assistant. Only applicable to phone calls (not web calls)."
          >
            <div className="flex h-[42px] items-stretch rounded-lg border border-zinc-800 bg-black">
              <CountrySelect value={forwardingCountry} onChange={setForwardingCountry} />
              <input
                value={forwardingNumber}
                onChange={(e) => setForwardingNumber(e.target.value)}
                placeholder="4257623355"
                aria-label="Forwarding phone number"
                className="min-w-0 flex-1 rounded-r-lg bg-transparent px-3 text-sm text-white outline-none placeholder:text-white/40"
              />
            </div>
          </Field>

          <Field
            icon={<span className="font-serif text-sm italic">f</span>}
            title="Custom Functions"
            description="Define custom functions to enhance your assistant with Pipedream, Make, or your own code."
          >
            <div className="space-y-3">
              <p className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs leading-[18px] text-amber-200/80">
                Note: Functions follow the older OpenAI spec syntax. Prefer Tools where available. Check our{" "}
                <a href="#" className="text-amber-300 underline underline-offset-2">
                  functions guide
                </a>{" "}
                for more details
              </p>

              <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-10">
                <NetworkIcon className="h-6 w-6 text-zinc-600" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-white">Functions are deprecated</p>
                <p className="mt-1 text-xs text-white/50">
                  Use Tools instead for new integrations. Existing functions will continue to work.
                </p>
                <p className="mt-2 text-xs text-amber-400">
                  ⚠ This feature will be removed in the future.
                </p>
              </div>
            </div>
          </Field>
        </div>
      </SectionCard>
    </div>
  );
}
