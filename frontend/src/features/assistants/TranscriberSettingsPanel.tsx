"use client";

import { useMemo, useState } from "react";
import {
  AlignLeft,
  ChevronDown,
  Check,
  Search,
  Globe,
  Repeat,
  Clock,
  List,
  Volume2,
  Timer,
  Languages as LanguagesIcon,
  FileText,
  RefreshCw,
  Plus,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Collapsible,
  dropClasses,
  Field,
  InfoDot,
  MiniSelect,
  PanelShell,
  pickDropDirection,
  PickerHeader,
  Slider,
  Toggle,
  useDismiss,
} from "./panel-primitives";

/* ------------------------------------------------------------------ */
/* Provider / model catalogue                                          */
/* ------------------------------------------------------------------ */

export type SttModel = {
  id: string;
  name: string;
  provider: string;
  latencyMs: number;
  wer: string;
  costPerMin: string;
};

/**
 * Static transcriber catalogue used by the current editor. Provider-resource
 * synchronization will replace it with server-owned capability metadata.
 */
export const STT_PROVIDERS = [
  "Deepgram",
  "ElevenLabs",
  "Gladia",
  "Google",
  "OpenAI",
  "Soniox",
  "Speechmatics",
  "Talkscriber",
  "xAI",
] as const;

export const STT_SORT_OPTIONS = ["Low latency", "Low error rate", "Low cost per minute"];

export const STT_MODELS: SttModel[] = [
  // Models currently exposed by this editor.
  { id: "stt-rt-v5", name: "STT RT v5", provider: "Soniox", latencyMs: 410, wer: "1.8% WER", costPerMin: "$0.004/min" },
  { id: "flux-general-english", name: "Flux General English", provider: "Deepgram", latencyMs: 390, wer: "2.3% WER", costPerMin: "$0.01/min" },
  { id: "flux-general-multilingual", name: "Flux General Multilingual", provider: "Deepgram", latencyMs: 440, wer: "2.3% WER", costPerMin: "$0.01/min" },
  { id: "nova-2", name: "Nova 2", provider: "Deepgram", latencyMs: 290, wer: "3.3% WER", costPerMin: "$0.01/min" },
  { id: "nova-3", name: "Nova 3", provider: "Deepgram", latencyMs: 330, wer: "2.7% WER", costPerMin: "$0.01/min" },
  { id: "nova-3-general", name: "Nova 3 General", provider: "Deepgram", latencyMs: 340, wer: "2.7% WER", costPerMin: "$0.01/min" },
  { id: "nova-2-voicemail", name: "Nova 2 Voicemail", provider: "Deepgram", latencyMs: 170, wer: "3.3% WER", costPerMin: "$0.01/min" },
  // Static fallback entries until provider-resource synchronization is connected.
  { id: "scribe-v1", name: "Scribe v1", provider: "ElevenLabs", latencyMs: 420, wer: "2.1% WER", costPerMin: "$0.01/min" },
  { id: "solaria-1", name: "Solaria 1", provider: "Gladia", latencyMs: 380, wer: "2.6% WER", costPerMin: "$0.01/min" },
  { id: "chirp-2", name: "Chirp 2", provider: "Google", latencyMs: 450, wer: "2.9% WER", costPerMin: "$0.02/min" },
  { id: "whisper-1", name: "Whisper 1", provider: "OpenAI", latencyMs: 520, wer: "2.4% WER", costPerMin: "$0.01/min" },
  { id: "gpt-4o-transcribe", name: "GPT-4o Transcribe", provider: "OpenAI", latencyMs: 480, wer: "2.0% WER", costPerMin: "$0.02/min" },
  { id: "ursa-2", name: "Ursa 2", provider: "Speechmatics", latencyMs: 400, wer: "2.5% WER", costPerMin: "$0.01/min" },
  { id: "talkscriber-v1", name: "Talkscriber v1", provider: "Talkscriber", latencyMs: 360, wer: "3.0% WER", costPerMin: "$0.01/min" },
  { id: "grok-stt", name: "Grok STT", provider: "xAI", latencyMs: 430, wer: "2.8% WER", costPerMin: "$0.01/min" },
];

export const STT_LANGUAGES = [
  "Automatic", "English", "Afrikaans", "Arabic", "Armenian", "Azerbaijani",
  "Belarusian", "Bosnian", "Bulgarian", "Catalan", "Chinese", "Croatian",
  "Czech", "Danish", "Dutch", "Estonian", "Finnish", "French", "German",
  "Greek", "Hebrew", "Hindi", "Hungarian", "Italian", "Japanese", "Korean",
  "Norwegian", "Polish", "Portuguese", "Romanian", "Russian", "Spanish",
  "Swedish", "Turkish", "Ukrainian", "Vietnamese",
];

/** "410ms · 1.8% WER · $0.004/min" */
function modelMeta(m: SttModel) {
  return `${m.latencyMs}ms · ${m.wer} · ${m.costPerMin}`;
}

function ProviderBadge({ provider, accent }: { provider: string; accent?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white",
        accent ? "bg-blue-600" : "bg-zinc-700",
      )}
    >
      {provider.charAt(0)}
    </span>
  );
}

/* ------------------------------------------------------------------ */

function ModelPicker({ value, onChange }: { value: SttModel; onChange: (m: SttModel) => void }) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("All");
  const [sort, setSort] = useState(STT_SORT_OPTIONS[0]);
  const ref = useDismiss(open, () => setOpen(false));

  const rows = useMemo(() => {
    const list = STT_MODELS.filter(
      (m) =>
        (provider === "All" || m.provider === provider) &&
        m.name.toLowerCase().includes(query.trim().toLowerCase()),
    );
    return [...list].sort((a, b) => {
      if (sort === "Low latency") return a.latencyMs - b.latencyMs;
      if (sort === "Low error rate") return parseFloat(a.wer) - parseFloat(b.wer);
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
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-blue-600 text-[10px] font-bold text-white">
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
            sortOptions={STT_SORT_OPTIONS}
            sortValue={sort}
            onSortChange={setSort}
            providers={STT_PROVIDERS}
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

function LanguagePicker({ selected, onChange }: { selected: string[]; onChange: (v: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const rows = STT_LANGUAGES.filter((l) => l.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = rows.length > 0 && rows.every((l) => selected.includes(l));

  const toggle = (lang: string) =>
    onChange(selected.includes(lang) ? selected.filter((l) => l !== lang) : [...selected, lang]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          if (!open) setDirection(pickDropDirection(ref.current));
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="flex min-h-[38px] w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-2 py-1.5 transition-colors hover:border-zinc-600"
      >
        <span className="flex flex-wrap gap-1">
          {selected.length === 0 ? (
            <span className="px-1 text-sm text-white/40">Select languages</span>
          ) : (
            selected.map((l) => (
              <span key={l} className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-xs text-white">
                {l}
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={`Remove ${l}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(l);
                  }}
                  className="cursor-pointer text-white/50 hover:text-white"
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
        <div className={cn("absolute left-0 right-0 z-50 rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl", dropClasses(direction))}>
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search languages"
              aria-label="Search languages"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[260px] overflow-y-auto py-1">
            <button
              type="button"
              onClick={() => onChange(allSelected ? [] : [...new Set([...selected, ...rows])])}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
            >
              <span className={cn("flex h-4 w-4 items-center justify-center rounded border", allSelected ? "border-teal-500 bg-teal-500" : "border-zinc-600")}>
                {allSelected ? <Check className="h-3 w-3 text-black" /> : null}
              </span>
              Select All
            </button>
            {rows.map((l) => {
              const on = selected.includes(l);
              return (
                <button
                  key={l}
                  type="button"
                  onClick={() => toggle(l)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <span className={cn("flex h-4 w-4 items-center justify-center rounded border", on ? "border-teal-500 bg-teal-500" : "border-zinc-600")}>
                    {on ? <Check className="h-3 w-3 text-black" /> : null}
                  </span>
                  {l}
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

type Fallback = { id: string; provider: string; language: string; modelId: string };

export function TranscriberSettingsPanel({
  open,
  onClose,
  onModelChange,
}: {
  open: boolean;
  onClose: () => void;
  /** Lets the parent mirror the picked model onto the TRANSCRIBER summary card. */
  onModelChange?: (m: SttModel) => void;
}) {
  const [model, setModel] = useState<SttModel>(STT_MODELS[0]);
  const [languages, setLanguages] = useState<string[]>(["English"]);
  const [turnTaking, setTurnTaking] = useState(false);
  const [endOfTurnWait, setEndOfTurnWait] = useState(1.5);
  const [keywords, setKeywords] = useState("");
  const [denoising, setDenoising] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [silenceTimeout, setSilenceTimeout] = useState(500);
  const [strictLanguage, setStrictLanguage] = useState(true);
  const [context, setContext] = useState("");
  const [autoFallback, setAutoFallback] = useState(true);
  const [fallbacks, setFallbacks] = useState<Fallback[]>([]);
  const [additionalOpen, setAdditionalOpen] = useState(false);

  if (!open) return null;

  const pickModel = (m: SttModel) => {
    setModel(m);
    onModelChange?.(m);
  };

  const addFallback = () =>
    setFallbacks((prev) => [
      ...prev,
      { id: crypto.randomUUID(), provider: "Deepgram", language: "English", modelId: "flux-general-english" },
    ]);

  const updateFallback = (id: string, patch: Partial<Fallback>) =>
    setFallbacks((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));

  return (
    <PanelShell
      icon={<AlignLeft className="h-4 w-4" />}
      title="Transcriber Settings"
      description="Configure the speech-to-text transcriber that converts caller speech into text for the LLM."
      onClose={onClose}
    >
      <div>
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="text-sm font-medium text-white">Model</span>
          <InfoDot hint="The speech-to-text model used for this assistant." />
        </div>
        <ModelPicker value={model} onChange={pickModel} />
      </div>

      <Field
        icon={<Globe className="h-4 w-4" />}
        title="Languages"
        description="Automatic detects the spoken language from the audio."
      >
        <LanguagePicker selected={languages} onChange={setLanguages} />
      </Field>

      <Field
        icon={<Repeat className="h-4 w-4" />}
        title="Intelligent Turn-Taking"
        description={
          turnTaking
            ? "On: the assistant decides when the caller has finished speaking."
            : "Off: the assistant waits a fixed silence delay instead."
        }
        trailing={<Toggle on={turnTaking} onChange={setTurnTaking} label="Intelligent Turn-Taking" />}
      />

      <Field
        icon={<Clock className="h-4 w-4" />}
        title="End-of-Turn Wait"
        description="How long to wait after the user stops speaking before the assistant responds."
      >
        <Slider
          ariaLabel="End-of-Turn Wait"
          value={endOfTurnWait}
          min={0}
          max={3}
          step={0.1}
          onChange={(v) => setEndOfTurnWait(Number(v.toFixed(1)))}
          minLabel="0 sec"
          maxLabel="3 sec"
          displayValue={endOfTurnWait.toFixed(1)}
        />
      </Field>

      <Field
        icon={<List className="h-4 w-4" />}
        title="Keywords"
        description="Boost recognition of names, jargon, and product terms."
      >
        <input
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
          placeholder="Enter terms"
          aria-label="Keywords"
          className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
      </Field>

      <Field
        icon={<Volume2 className="h-4 w-4" />}
        title="Background Denoising"
        description="Filter background noise while the user is talking."
        trailing={<Toggle on={denoising} onChange={setDenoising} label="Background Denoising" />}
      />

      <Collapsible title="Advanced" open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)}>
        <div className="space-y-5">
          <Field
            icon={<Timer className="h-4 w-4" />}
            title="Silence Timeout"
            description="How much silence this transcriber needs before it closes a segment of speech. Lower values mean faster turn-taking but may cut off speakers who pause mid-sentence."
          >
            <Slider
              ariaLabel="Silence Timeout"
              value={silenceTimeout}
              min={500}
              max={3000}
              step={10}
              onChange={setSilenceTimeout}
              minLabel="500ms"
              maxLabel="3000ms"
              displayValue={String(silenceTimeout)}
            />
          </Field>

          <Field
            icon={<LanguagesIcon className="h-4 w-4" />}
            title="Strict Language"
            description="Strongly prefers transcription in the selected language. When disabled, the model can detect and transcribe any of 60+ supported languages."
            trailing={<Toggle on={strictLanguage} onChange={setStrictLanguage} label="Strict Language" />}
          />

          <Field
            icon={<FileText className="h-4 w-4" />}
            title="Context"
            description={`Key-value pairs that guide the AI model during transcription. Helps adapt to the correct domain and improve accuracy. One entry per line, "key: value" format. Recommended: 10 or fewer entries.`}
          >
            <textarea
              value={context}
              onChange={(e) => setContext(e.target.value)}
              rows={3}
              aria-label="Context"
              placeholder={"domain: Healthcare\ntopic: Diabetes consultation"}
              className="w-full resize-y rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
            />
          </Field>

          <Field
            icon={<RefreshCw className="h-4 w-4" />}
            title="Transcriber Fallback"
            description="Protect your calls from STT failures. Auto fallback is recommended for most users. If you also add manual fallbacks, those are tried first before auto fallback kicks in."
          >
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-medium text-white">Auto fallback</div>
                  <p className="mt-0.5 text-xs text-white/50">Let Acalys automatically pick a backup STT provider.</p>
                </div>
                <Toggle on={autoFallback} onChange={setAutoFallback} label="Auto fallback" />
              </div>

              <button
                type="button"
                onClick={addFallback}
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-black py-2 text-sm text-white transition-colors hover:bg-zinc-900"
              >
                <Plus className="h-4 w-4 text-teal-400" />
                Add
              </button>

              {fallbacks.map((f, i) => {
                const providerModels = STT_MODELS.filter((m) => m.provider === f.provider);
                const chosen = STT_MODELS.find((m) => m.id === f.modelId) ?? providerModels[0];
                return (
                  <div key={f.id} className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-white">
                        Fallback {i + 1} • {f.provider}
                      </span>
                      <button
                        type="button"
                        aria-label={`Delete fallback ${i + 1}`}
                        onClick={() => setFallbacks((prev) => prev.filter((x) => x.id !== f.id))}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>

                    <MiniSelect
                      label="Provider"
                      value={f.provider}
                      options={STT_PROVIDERS.map((p) => ({
                        value: p,
                        label: p,
                        icon: <ProviderBadge provider={p} />,
                      }))}
                      onChange={(p) => {
                        const first = STT_MODELS.find((m) => m.provider === p);
                        updateFallback(f.id, { provider: p, modelId: first ? first.id : "" });
                      }}
                    />
                    <MiniSelect
                      label="Language"
                      value={f.language}
                      options={STT_LANGUAGES.map((l) => ({ value: l, label: l }))}
                      onChange={(l) => updateFallback(f.id, { language: l })}
                    />
                    <MiniSelect
                      label="Model"
                      value={chosen ? chosen.id : ""}
                      options={providerModels.map((m) => ({
                        value: m.id,
                        label: m.name,
                        description: modelMeta(m),
                      }))}
                      onChange={(id) => updateFallback(f.id, { modelId: id })}
                    />
                  </div>
                );
              })}

              <Collapsible
                title="Additional Configuration"
                description="Configure additional settings for the transcriber of your assistant."
                open={additionalOpen}
                onToggle={() => setAdditionalOpen((v) => !v)}
              >
                <p className="text-xs text-white/50">No additional settings for this provider yet.</p>
              </Collapsible>
            </div>
          </Field>
        </div>
      </Collapsible>
    </PanelShell>
  );
}
