"use client";

import { useMemo, useState } from "react";
import {
  AudioLines,
  ChevronDown,
  ChevronsUpDown,
  Check,
  Search,
  Globe,
  Rabbit,
  Music,
  BookOpen,
  Zap,
  RefreshCw,
  Play,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Collapsible,
  dropClasses,
  Dropdown,
  Field,
  InfoDot,
  PanelShell,
  pickDropDirection,
  PickerHeader,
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

/** Voice providers currently exposed by the editor. */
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
  "Acalys",
  "xAI",
] as const;

export const VOICE_SORT_OPTIONS = ["Low latency", "High humanness", "Low cost per minute"];

export const VOICE_MODELS: VoiceModel[] = [
  // First-party and commonly used models.
  { id: "acalys-v2", name: "Acalys Voices - Version 2", provider: "Acalys", latencyMs: 430, costPerMin: "$0.02/min", humanness: 92 },
  { id: "acalys-v1", name: "Acalys Voices - Version 1", provider: "Acalys", latencyMs: 810, costPerMin: "$0.036/min", humanness: 76 },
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

export type Voice = { id: string; name: string; tags: string[]; gradient: string };

/** First-party voice catalogue used until provider synchronization is connected. */
export const ACALYS_VOICES: Voice[] = [
  { id: "clara", name: "Clara", tags: ["Natural", "Female", "Adult", "American", "Professional"], gradient: "from-fuchsia-500 via-violet-500 to-cyan-400" },
  { id: "godfrey", name: "Godfrey", tags: ["Natural", "Male", "Young", "American", "Professional"], gradient: "from-cyan-400 via-blue-500 to-fuchsia-500" },
  { id: "elliot", name: "Elliot", tags: ["Natural", "Male", "Young", "American", "Calm"], gradient: "from-violet-500 via-fuchsia-500 to-cyan-400" },
  { id: "savannah", name: "Savannah", tags: ["Natural", "Female", "Young", "American", "Friendly"], gradient: "from-pink-500 via-purple-500 to-sky-400" },
  { id: "nico", name: "Nico", tags: ["Natural", "Male", "Young", "American", "Friendly"], gradient: "from-sky-400 via-indigo-500 to-pink-500" },
  { id: "kai", name: "Kai", tags: ["Natural", "Male", "Young", "American", "Calm"], gradient: "from-indigo-500 via-fuchsia-500 to-teal-400" },
  { id: "emma", name: "Emma", tags: ["Natural", "Female", "Young", "American", "Friendly"], gradient: "from-rose-500 via-fuchsia-500 to-violet-500" },
  { id: "sagar", name: "Sagar", tags: ["Natural", "Male", "Young", "Indian American", "Friendly"], gradient: "from-teal-400 via-sky-500 to-purple-500" },
  { id: "neil", name: "Neil", tags: ["Natural", "Male", "Young", "American", "Friendly"], gradient: "from-blue-500 via-violet-500 to-fuchsia-500" },
  { id: "layla", name: "Layla", tags: ["Natural", "Female", "Young", "American", "Friendly"], gradient: "from-fuchsia-500 via-pink-500 to-amber-400" },
  { id: "sid", name: "Sid", tags: ["Natural", "Male", "Young", "American", "Calm"], gradient: "from-purple-500 via-indigo-500 to-cyan-400" },
  { id: "naina", name: "Naina", tags: ["Natural", "Female", "Young", "Indian American", "Friendly"], gradient: "from-amber-400 via-rose-500 to-violet-500" },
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

/** "430ms · $0.02/min · 92 Humanness" — humanness is dropped when unscored. */
function modelMeta(m: VoiceModel) {
  const parts = [`${m.latencyMs}ms`, m.costPerMin];
  if (m.humanness !== undefined) parts.push(`${m.humanness} Humanness`);
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ */
/* Bits                                                                */
/* ------------------------------------------------------------------ */

function Tag({ children }: { children: string }) {
  return (
    <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] leading-4 text-white/70">{children}</span>
  );
}

/** Gradient orb that reveals a play button on hover, as in the voice list. */
function VoiceAvatar({ gradient, size = 32 }: { gradient: string; size?: number }) {
  return (
    <span
      style={{ width: size, height: size }}
      className={cn(
        "group/avatar relative flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br",
        gradient,
      )}
    >
      <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 opacity-0 transition-opacity group-hover/avatar:opacity-100">
        <Play className="h-3 w-3 fill-white text-white" />
      </span>
    </span>
  );
}

function ProviderBadge({ provider }: { provider: string }) {
  const isCartesia = provider === "Cartesia";
  return (
    <span
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white",
        isCartesia ? "bg-emerald-500" : "bg-zinc-700",
      )}
    >
      {provider.charAt(0)}
    </span>
  );
}

/* ------------------------------------------------------------------ */

function VoiceModelPicker({ value, onChange }: { value: VoiceModel; onChange: (m: VoiceModel) => void }) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("All");
  const [sort, setSort] = useState(VOICE_SORT_OPTIONS[0]);
  const ref = useDismiss(open, () => setOpen(false));

  const rows = useMemo(() => {
    const list = VOICE_MODELS.filter(
      (m) =>
        (provider === "All" || m.provider === provider) &&
        m.name.toLowerCase().includes(query.trim().toLowerCase()),
    );
    return [...list].sort((a, b) => {
      if (sort === "Low latency") return a.latencyMs - b.latencyMs;
      if (sort === "High humanness") return (b.humanness ?? -1) - (a.humanness ?? -1);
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
          <ProviderBadge provider={value.provider} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{value.name}</span>
            <span className="block truncate text-xs text-white/50">{modelMeta(value)}</span>
          </span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {/* No overflow-hidden — the provider/sort popovers overlay this list. */}
      {open ? (
        <div className={cn("absolute left-0 right-0 z-50 rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl", dropClasses(direction))}>
          <PickerHeader
            query={query}
            onQueryChange={setQuery}
            placeholder="Search provider models"
            sortOptions={VOICE_SORT_OPTIONS}
            sortValue={sort}
            onSortChange={setSort}
            providers={VOICE_PROVIDERS}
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
                  <ProviderBadge provider={m.provider} />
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

function VoicePicker({ value, onChange }: { value: Voice; onChange: (v: Voice) => void }) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const q = query.trim().toLowerCase();
  const rows = ACALYS_VOICES.filter(
    (v) => v.name.toLowerCase().includes(q) || v.tags.some((t) => t.toLowerCase().includes(q)),
  );

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          if (!open) setDirection(pickDropDirection(ref.current));
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-3 py-2.5 text-left transition-colors hover:border-zinc-600"
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <VoiceAvatar gradient={value.gradient} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{value.name}</span>
            <span className="mt-0.5 flex flex-wrap gap-1">
              {value.tags.map((t) => (
                <Tag key={t}>{t}</Tag>
              ))}
            </span>
          </span>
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
              placeholder="Search voice..."
              aria-label="Search voice"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>
          <div className="max-h-[320px] overflow-y-auto overscroll-contain rounded-b-md">
            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-white/40">No voices match.</p>
            ) : (
              <>
                <p className="px-3 pt-2 pb-1 text-xs text-white/40">Acalys voices</p>
                {rows.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => {
                      onChange(v);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-zinc-800",
                      v.id === value.id && "bg-zinc-800/60",
                    )}
                  >
                    <VoiceAvatar gradient={v.gradient} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-white">{v.name}</span>
                      <span className="mt-0.5 flex flex-wrap gap-1">
                        {v.tags.map((t) => (
                          <Tag key={t}>{t}</Tag>
                        ))}
                      </span>
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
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
  onVoiceChange,
}: {
  open: boolean;
  onClose: () => void;
  /** Lets the parent mirror the picked voice onto the VOICE summary card. */
  onVoiceChange?: (v: Voice) => void;
}) {
  const [voiceModel, setVoiceModel] = useState<VoiceModel>(VOICE_MODELS[0]);
  const [voice, setVoice] = useState<Voice>(ACALYS_VOICES[2]); // Elliot
  const [language, setLanguage] = useState("Automatic");
  const [speed, setSpeed] = useState(1.1);
  const [backgroundSound, setBackgroundSound] = useState("Default");
  const [backgroundUrl, setBackgroundUrl] = useState("");
  const [dictionaries, setDictionaries] = useState<Dictionary[]>([]);
  const [selectedDicts, setSelectedDicts] = useState<string[]>([]);
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [voiceCaching, setVoiceCaching] = useState(true);

  if (!open) return null;

  const pickVoice = (v: Voice) => {
    setVoice(v);
    onVoiceChange?.(v);
  };

  return (
    <>
      <PanelShell
        icon={<AudioLines className="h-4 w-4" />}
        title="Voice Settings"
        description="Configure the text-to-speech voice your assistant uses to speak."
        onClose={onClose}
      >
        <div>
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="text-sm font-medium text-white">Voice model</span>
            <InfoDot hint="The text-to-speech model used to synthesise this assistant's speech." />
          </div>
          <VoiceModelPicker value={voiceModel} onChange={setVoiceModel} />
        </div>

        <div>
          <div className="mb-1.5 text-sm font-medium text-white">Voice</div>
          <VoicePicker value={voice} onChange={pickVoice} />
        </div>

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
              description="Switches to a backup voice if yours fails mid-call. Always on for Acalys-managed voices."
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
