"use client";

import { useEffect, useState } from "react";
import {
  AudioLines,
  ChevronsUpDown,
  Check,
  Search,
  Globe,
  Rabbit,
  Music,
  BookOpen,
  Zap,
  RefreshCw,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { fetchModelCatalog, type ModelCatalogEntry } from "@/lib/api/catalog";
import type { VoiceProvider } from "@/types/acalys-assistant";
import {
  Collapsible,
  dropClasses,
  Dropdown,
  Field,
  InfoDot,
  PanelShell,
  pickDropDirection,
  SegmentedControl,
  Slider,
  Toggle,
  useDismiss,
} from "./panel-primitives";

/* ------------------------------------------------------------------ */
/* Catalogue                                                           */
/* ------------------------------------------------------------------ */

export type VoiceModel = {
  id: string;
  name: string;
  provider: string;
  latencyMs: number;
  costPerMin: string;
  /** Absent for dated snapshot builds, which Acalys leaves unscored. */
  humanness?: number;
};

/** Voice providers listed by the Advanced tab's local fallback editor. */
export const VOICE_PROVIDERS = [
  "Azure",
  "Cartesia",
  "Deepgram",
  "ElevenLabs",
  "Google",
  "Hume",
  // Additional supported providers.
  "Inworld",
  "LMNT",
  "MiniMax",
  "Neuphonic",
  "OpenAI",
  "Rime AI",
  "Smallest AI",
  "xAI",
] as const;

/** Static entries used only by the Advanced tab's local fallback editor. */
export const VOICE_MODELS: VoiceModel[] = [
  { id: "sonic-3.5", name: "Sonic 3.5", provider: "Cartesia", latencyMs: 270, costPerMin: "$0.022/min", humanness: 70 },
  { id: "sonic-3.5-2026-05-04", name: "Sonic 3.5 (2026-05-04)", provider: "Cartesia", latencyMs: 270, costPerMin: "$0.022/min" },
  { id: "sonic-3", name: "Sonic 3", provider: "Cartesia", latencyMs: 310, costPerMin: "$0.022/min", humanness: 65 },
  { id: "sonic-3-2026-01-12", name: "Sonic 3 (2026-01-12)", provider: "Cartesia", latencyMs: 290, costPerMin: "$0.022/min" },
  // Static fallback entries until provider-resource synchronization is connected.
  { id: "eleven-flash-v3", name: "Flash v3", provider: "ElevenLabs", latencyMs: 320, costPerMin: "$0.03/min", humanness: 84 },
  { id: "eleven-turbo-v3", name: "Turbo v3", provider: "ElevenLabs", latencyMs: 380, costPerMin: "$0.03/min", humanness: 88 },
  { id: "azure-neural", name: "Neural TTS", provider: "Azure", latencyMs: 520, costPerMin: "$0.016/min", humanness: 61 },
  { id: "deepgram-aura-2", name: "Aura 2", provider: "Deepgram", latencyMs: 250, costPerMin: "$0.015/min", humanness: 68 },
  { id: "google-chirp-hd", name: "Chirp 3 HD", provider: "Google", latencyMs: 480, costPerMin: "$0.018/min", humanness: 72 },
  { id: "hume-octave", name: "Octave", provider: "Hume", latencyMs: 560, costPerMin: "$0.025/min", humanness: 80 },
  { id: "inworld-tts-1", name: "TTS 1", provider: "Inworld", latencyMs: 340, costPerMin: "$0.02/min", humanness: 69 },
  { id: "lmnt-blizzard", name: "Blizzard", provider: "LMNT", latencyMs: 300, costPerMin: "$0.02/min", humanness: 66 },
  { id: "minimax-speech-2.5", name: "Speech 2.5", provider: "MiniMax", latencyMs: 410, costPerMin: "$0.021/min", humanness: 74 },
  { id: "neuphonic-neu-1", name: "Neu 1", provider: "Neuphonic", latencyMs: 280, costPerMin: "$0.019/min", humanness: 67 },
  { id: "openai-tts-1-hd", name: "TTS 1 HD", provider: "OpenAI", latencyMs: 620, costPerMin: "$0.03/min", humanness: 71 },
  { id: "rime-arcana", name: "Arcana", provider: "Rime AI", latencyMs: 290, costPerMin: "$0.02/min", humanness: 73 },
  { id: "smallest-lightning", name: "Lightning", provider: "Smallest AI", latencyMs: 220, costPerMin: "$0.014/min", humanness: 62 },
  { id: "grok-voice", name: "Grok Voice", provider: "xAI", latencyMs: 450, costPerMin: "$0.024/min", humanness: 77 },
];

/** Languages exposed by the current voice configuration UI. */
export const VOICE_LANGUAGES = [
  "Automatic", "English", "Arabic", "Arabic (Egypt)", "Arabic (Saudi Arabia)",
  "Arabic (United Arab Emirates)", "Bulgarian", "Bangla", "Czech", "Danish",
  "German", "Greek", "Spanish", "Finnish", "French", "Hindi", "Hungarian",
  "Indonesian", "Italian", "Japanese", "Korean", "Dutch", "Norwegian",
  "Polish", "Portuguese", "Romanian", "Russian", "Swedish", "Turkish",
  "Ukrainian", "Vietnamese", "Chinese",
];

/** The two providers offered under "Create dictionary". */
const DICTIONARY_PROVIDERS = ["Cartesia", "ElevenLabs"];

/* ------------------------------------------------------------------ */
/* Voice choice                                                        */
/* ------------------------------------------------------------------ */

/**
 * Voice providers the editor offers.
 *
 * Not `acalys`: its named voices were cosmetic -- the runtime speaks one managed voice whatever is
 * picked -- so offering them misled customers. Not `vapi` either, a superseded key kept only for
 * stored configuration.
 */
export type SelectableVoiceProvider = Exclude<VoiceProvider, "acalys" | "vapi">;

export const VOICE_PROVIDER_LABELS: Readonly<Record<SelectableVoiceProvider, string>> = {
  deepgram: "Deepgram",
  openai: "OpenAI",
  elevenlabs: "ElevenLabs",
  cartesia: "Cartesia",
  azure: "Azure",
  playht: "PlayHT",
  rime: "Rime",
  lmnt: "LMNT",
};

const isSelectableVoiceProvider = (key: string): key is SelectableVoiceProvider =>
  Object.prototype.hasOwnProperty.call(VOICE_PROVIDER_LABELS, key);

/** What the editor saves: a provider, that provider's own voice id, and optionally its model. */
export type VoiceChoice = { provider: SelectableVoiceProvider; voiceId: string; name: string; model?: string };

const titleCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/**
 * Picks a provider, then its model and voice, from the server catalogue.
 *
 * A voice id is chosen from a list only where the provider publishes one Acalys can vouch for
 * (Deepgram). Every other provider's voice lives in the customer's own voice library -- often a
 * clone -- so its id is typed. Nothing is saved until a voice is chosen, so switching provider
 * never stores half a configuration.
 */
function VoiceChoiceFields({
  current,
  onChange,
}: {
  current: { provider: string; voiceId: string; name: string; model?: string };
  onChange: (choice: VoiceChoice) => void;
}) {
  const [entries, setEntries] = useState<ModelCatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const currentProvider = isSelectableVoiceProvider(current.provider) ? current.provider : "";
  const [provider, setProvider] = useState<SelectableVoiceProvider | "">(currentProvider);
  const [model, setModel] = useState(currentProvider ? current.model ?? "" : "");
  const [voiceId, setVoiceId] = useState(currentProvider ? current.voiceId : "");
  const [typedVoiceId, setTypedVoiceId] = useState(currentProvider ? current.voiceId : "");

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    void fetchModelCatalog({ kind: "voice" }, controller.signal)
      .then((rows) => {
        if (!disposed) setEntries(rows.filter((row) => row.selectable && isSelectableVoiceProvider(row.provider)));
      })
      .catch((failure: unknown) => {
        if (disposed || controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Could not load the voice catalogue.");
      });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, []);

  const entry = entries?.find((row) => row.provider === provider);
  const listedVoices = entry?.voices && !entry.voices.acceptsUnlisted ? entry.voices.values : null;

  const save = (nextVoiceId: string, nextModel: string) => {
    if (!provider || !nextVoiceId) return;
    onChange({
      provider,
      voiceId: nextVoiceId,
      name: listedVoices ? titleCase(nextVoiceId) : nextVoiceId,
      ...(nextModel ? { model: nextModel } : {}),
    });
  };

  if (error) {
    return <p className="text-sm text-white/50">Could not load the voice catalogue. The current voice is unchanged.</p>;
  }
  if (entries === null) {
    return <p className="text-sm text-white/50">Loading voices…</p>;
  }

  return (
    <div className="space-y-4">
      {!currentProvider ? (
        <p className="text-xs text-white/50">
          Current voice: {current.name || current.voiceId}. Choose a provider to change it.
        </p>
      ) : null}

      <div>
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="text-sm font-medium text-white">Provider</span>
          <InfoDot hint="The text-to-speech provider that speaks for this assistant." />
        </div>
        <Dropdown
          ariaLabel="Voice provider"
          value={provider}
          placeholder="Choose a provider"
          options={entries.map((row) => ({
            value: row.provider,
            label: isSelectableVoiceProvider(row.provider) ? VOICE_PROVIDER_LABELS[row.provider] : row.provider,
            description: row.executable ? "Runs in this deployment" : "Not runnable in this deployment yet",
          }))}
          onChange={(next) => {
            if (!isSelectableVoiceProvider(next) || next === provider) return;
            setProvider(next);
            setModel("");
            setVoiceId("");
            setTypedVoiceId("");
          }}
        />
      </div>

      {entry?.models ? (
        <div>
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="text-sm font-medium text-white">Voice model</span>
            <InfoDot hint="The provider's text-to-speech model. Left unset, the provider's default is used." />
          </div>
          <Dropdown
            ariaLabel="Voice model"
            value={model}
            placeholder="Provider default"
            options={entry.models.values.map((value) => ({ value, label: value }))}
            onChange={(next) => {
              setModel(next);
              save(voiceId, next);
            }}
          />
        </div>
      ) : null}

      {entry ? (
        <div>
          <div className="mb-1.5 text-sm font-medium text-white">Voice</div>
          {listedVoices ? (
            <Dropdown
              ariaLabel="Voice"
              value={voiceId}
              placeholder="Choose a voice"
              options={listedVoices.map((value) => ({ value, label: titleCase(value) }))}
              onChange={(next) => {
                setVoiceId(next);
                save(next, model);
              }}
            />
          ) : (
            <div className="flex gap-2">
              <input
                value={typedVoiceId}
                onChange={(event) => setTypedVoiceId(event.target.value)}
                placeholder={`Voice id from your ${VOICE_PROVIDER_LABELS[entry.provider as SelectableVoiceProvider]} voice library`}
                aria-label="Voice id"
                className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
              />
              <button
                type="button"
                disabled={!typedVoiceId.trim() || typedVoiceId.trim() === voiceId}
                onClick={() => {
                  const next = typedVoiceId.trim();
                  setVoiceId(next);
                  save(next, model);
                }}
                className="shrink-0 cursor-pointer rounded-md bg-teal-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Use voice
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */

type Dictionary = { id: string; name: string; provider: string };

function DictionarySelector({
  dictionaries,
  selected,
  onToggle,
  onSelectAll,
  onCreate,
}: {
  dictionaries: Dictionary[];
  selected: string[];
  onToggle: (id: string) => void;
  onSelectAll: () => void;
  onCreate: (provider: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const ref = useDismiss(open, () => {
    setOpen(false);
    setCreateOpen(false);
  });

  const rows = dictionaries.filter((d) => d.name.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = rows.length > 0 && rows.every((d) => selected.includes(d.id));
  const label =
    selected.length === 0
      ? "Select dictionaries"
      : dictionaries
          .filter((d) => selected.includes(d.id))
          .map((d) => d.name)
          .join(", ");

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Pronunciation dictionaries"
        aria-expanded={open}
        onClick={() => {
          if (!open) setDirection(pickDropDirection(ref.current));
          setOpen((v) => !v);
        }}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-3 py-2 text-left transition-colors hover:border-zinc-600"
      >
        <span className={cn("truncate text-sm", selected.length ? "text-white" : "text-white/40")}>{label}</span>
        <ChevronsUpDown className="h-4 w-4 shrink-0 text-white/50" />
      </button>

      {open ? (
        <div className={cn("absolute left-0 right-0 z-[70] rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl", dropClasses(direction))}>
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search..."
              aria-label="Search dictionaries"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <div className="max-h-[200px] overflow-y-auto overscroll-contain py-1">
            <button
              type="button"
              onClick={onSelectAll}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
            >
              <span className={cn("flex h-4 w-4 items-center justify-center rounded border", allSelected ? "border-teal-500 bg-teal-500" : "border-zinc-600")}>
                {allSelected ? <Check className="h-3 w-3 text-black" /> : null}
              </span>
              (Select All)
            </button>
            {rows.map((d) => {
              const on = selected.includes(d.id);
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => onToggle(d.id)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <span className={cn("flex h-4 w-4 items-center justify-center rounded border", on ? "border-teal-500 bg-teal-500" : "border-zinc-600")}>
                    {on ? <Check className="h-3 w-3 text-black" /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{d.name}</span>
                  <span className="shrink-0 text-xs text-white/40">{d.provider}</span>
                </button>
              );
            })}
          </div>

          {/* Create dictionary — hovering reveals the provider submenu. */}
          <div
            className="relative border-t border-zinc-800"
            onMouseEnter={() => setCreateOpen(true)}
            onMouseLeave={() => setCreateOpen(false)}
          >
            <button
              type="button"
              onClick={() => setCreateOpen((v) => !v)}
              aria-expanded={createOpen}
              className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2.5 text-left text-sm text-teal-400 transition-colors hover:bg-zinc-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Create dictionary
            </button>
            {createOpen ? (
              <div className="absolute left-3 top-full z-[80] w-[140px] overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
                {DICTIONARY_PROVIDERS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => {
                      onCreate(p);
                      setCreateOpen(false);
                      setOpen(false);
                    }}
                    className="block w-full px-3 py-2 text-left text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
                  >
                    {p}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */

type Term = { id: string; word: string; soundsLike: string };

function CreateDictionaryModal({
  provider,
  onCancel,
  onCreate,
}: {
  provider: string;
  onCancel: () => void;
  onCreate: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [terms, setTerms] = useState<Term[]>([]);

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4" onClick={onCancel}>
      <div
        role="dialog"
        aria-label="Create pronunciation dictionary"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[510px] rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-white">Create pronunciation dictionary</h3>
            <p className="mt-1 text-sm text-white/50">Map a word or phrase to how it should be pronounced.</p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5">
          <label htmlFor="dict-name" className="mb-1.5 block text-sm font-medium text-white">
            Name
          </label>
          <input
            id="dict-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Brand names"
            className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
          />
        </div>

        <div className="mt-5">
          <div className="mb-1.5 text-sm font-medium text-white">Terms</div>
          <div className="space-y-2">
            {terms.map((t, i) => (
              <div key={t.id} className="flex items-center gap-2">
                <input
                  value={t.word}
                  aria-label={`Term ${i + 1} word`}
                  onChange={(e) =>
                    setTerms((prev) => prev.map((x) => (x.id === t.id ? { ...x, word: e.target.value } : x)))
                  }
                  placeholder="Word"
                  className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                />
                <span className="shrink-0 text-white/40">→</span>
                <input
                  value={t.soundsLike}
                  aria-label={`Term ${i + 1} pronunciation`}
                  onChange={(e) =>
                    setTerms((prev) => prev.map((x) => (x.id === t.id ? { ...x, soundsLike: e.target.value } : x)))
                  }
                  placeholder="Sounds like (e.g. VAH-pee)"
                  className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                />
                <button
                  type="button"
                  aria-label={`Delete term ${i + 1}`}
                  onClick={() => setTerms((prev) => prev.filter((x) => x.id !== t.id))}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                setTerms((prev) => [...prev, { id: crypto.randomUUID(), word: "", soundsLike: "" }])
              }
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-black py-2 text-sm text-white transition-colors hover:bg-zinc-900"
            >
              <Plus className="h-4 w-4" />
              Add term
            </button>
          </div>
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-md border border-zinc-700 px-4 py-2 text-sm text-white transition-colors hover:bg-zinc-900"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!name.trim()}
            onClick={() => onCreate(name.trim())}
            className="cursor-pointer rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Create
          </button>
        </div>
        <p className="sr-only">Provider: {provider}</p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

export function VoiceSettingsPanel({
  open,
  onClose,
  current,
  onVoiceChange,
}: {
  open: boolean;
  onClose: () => void;
  /** The Assistant's saved voice, so the editor shows what is actually configured. */
  current: { provider: string; voiceId: string; name: string; model?: string };
  /** Receives the provider, its voice id and optional model together; the parent saves them as one. */
  onVoiceChange?: (choice: VoiceChoice) => void;
}) {
  const [language, setLanguage] = useState("Automatic");
  const [speed, setSpeed] = useState(1.1);
  const [backgroundSound, setBackgroundSound] = useState("Default");
  const [backgroundUrl, setBackgroundUrl] = useState("");
  const [dictionaries, setDictionaries] = useState<Dictionary[]>([]);
  const [selectedDicts, setSelectedDicts] = useState<string[]>([]);
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [voiceCaching, setVoiceCaching] = useState(true);

  // The chooser loads the catalogue when it mounts, so a closed panel -- which renders nothing --
  // never fetches it.
  if (!open) return null;

  return (
    <>
      <PanelShell
        icon={<AudioLines className="h-4 w-4" />}
        title="Voice Settings"
        description="Configure the text-to-speech voice your assistant uses to speak."
        onClose={onClose}
      >
        <VoiceChoiceFields current={current} onChange={(choice) => onVoiceChange?.(choice)} />

        <Field
          icon={<Globe className="h-4 w-4" />}
          title="Primary language"
          description="Optimizes the voice for this language; it can still speak others."
        >
          <Dropdown
            ariaLabel="Primary language"
            value={language}
            options={VOICE_LANGUAGES.map((l) => ({ value: l, label: l }))}
            onChange={setLanguage}
          />
        </Field>

        <Field icon={<Rabbit className="h-4 w-4" />} title="Speed" description="The speed of the voice output.">
          <Slider
            ariaLabel="Speed"
            value={speed}
            min={0.5}
            max={2}
            step={0.05}
            onChange={(v) => setSpeed(Number(v.toFixed(2)))}
            minLabel="Slower"
            maxLabel="Faster"
            displayValue={speed.toFixed(2)}
          />
        </Field>

        <Field
          icon={<Music className="h-4 w-4" />}
          title="Background Sound"
          description="Background sound played in the call. Default for phone calls is 'office' and for web calls is 'off'."
        >
          <div className="space-y-3">
            <SegmentedControl
              ariaLabel="Background Sound"
              value={backgroundSound}
              options={["Off", "Office", "Default", "Custom"]}
              onChange={setBackgroundSound}
            />
            {backgroundSound === "Custom" ? (
              <div>
                <label htmlFor="bg-sound-url" className="mb-1.5 block text-sm text-white/70">
                  Background sound URL
                </label>
                <input
                  id="bg-sound-url"
                  value={backgroundUrl}
                  onChange={(e) => setBackgroundUrl(e.target.value)}
                  placeholder="https://www.soundjay.com/ambient/sounds/people-in-lounge-1.mp3"
                  className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
                />
              </div>
            ) : null}
          </div>
        </Field>

        <Field
          icon={<BookOpen className="h-4 w-4" />}
          title="Pronunciation dictionaries"
          description="Customize how the assistant pronounces specific words."
        >
          <DictionarySelector
            dictionaries={dictionaries}
            selected={selectedDicts}
            onToggle={(id) =>
              setSelectedDicts((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
            }
            onSelectAll={() =>
              setSelectedDicts((prev) =>
                prev.length === dictionaries.length ? [] : dictionaries.map((d) => d.id),
              )
            }
            onCreate={(p) => setCreatingFor(p)}
          />
        </Field>

        <Collapsible title="Advanced" open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)}>
          <div className="space-y-5">
            <Field
              icon={<Zap className="h-4 w-4" />}
              title="Voice Caching"
              description="Reuses audio for repeated phrases instead of re-synthesising them, which cuts latency and cost."
              trailing={<Toggle on={voiceCaching} onChange={setVoiceCaching} label="Voice Caching" />}
            />
            <Field
              icon={<RefreshCw className="h-4 w-4" />}
              title="Auto-fallbacks"
              description="Switches to a backup voice if yours fails mid-call."
              trailing={
                <span className="shrink-0 rounded bg-teal-500/15 px-1.5 py-0.5 text-[11px] font-medium text-teal-400">
                  Enabled
                </span>
              }
            />
          </div>
        </Collapsible>
      </PanelShell>

      {creatingFor ? (
        <CreateDictionaryModal
          provider={creatingFor}
          onCancel={() => setCreatingFor(null)}
          onCreate={(name) => {
            const dict = { id: crypto.randomUUID(), name, provider: creatingFor };
            setDictionaries((prev) => [...prev, dict]);
            setSelectedDicts((prev) => [...prev, dict.id]);
            setCreatingFor(null);
          }}
        />
      ) : null}
    </>
  );
}
