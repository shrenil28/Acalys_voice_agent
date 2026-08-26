"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import { Braces, ChevronDown, Copy, Check, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown, InfoDot, Slider } from "../assistants/panel-primitives";
import type { AcalysAssistant } from "@/types/acalys-assistant";
import type { SquadOverrides, SquadVariable, AcalysSquad } from "@/types/acalys-squad";

const ICONS_BASE = "/assets/assistants/icons";

/* ------------------------------------------------------------------ */
/* Add Assistant — left drawer                                         */
/* ------------------------------------------------------------------ */

export function AddAssistantPanel({
  assistants,
  onAdd,
  onClose,
}: {
  assistants: AcalysAssistant[];
  onAdd: (assistantId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const matches = q ? assistants.filter((a) => a.name.toLowerCase().includes(q)) : assistants;

  return (
    <aside
      aria-label="Add Assistant"
      className="absolute bottom-0 left-0 top-0 z-20 flex w-[390px] flex-col border-r border-zinc-800 bg-neutral-950"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
        <h2 className="text-base font-semibold text-white">Add Assistant</h2>
        <button
          type="button"
          aria-label="Close add assistant"
          onClick={onClose}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-5 py-4">
        <div className="flex h-9 items-center gap-2 rounded-md border border-zinc-800 bg-black/40 px-3">
          <Search className="h-4 w-4 shrink-0 text-white/40" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search assistants..."
            aria-label="Search assistants"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto px-5 pb-5">
        {matches.length === 0 ? (
          <p className="flex h-full items-center justify-center text-center text-sm text-white/50">
            {assistants.length === 0
              ? "All assistants are already in this squad"
              : "No assistants match your search"}
          </p>
        ) : (
          <ul className="divide-y divide-zinc-800/70">
            {matches.map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  onClick={() => onAdd(a.id)}
                  className="flex w-full cursor-pointer items-center gap-3 px-1 py-3 text-left transition-colors hover:bg-white/[0.03]"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-white">{a.name}</span>
                    {/* The voice is what tells two similarly-named assistants apart
                        when you are picking one to drop onto the canvas. */}
                    <span className="block truncate text-xs text-white/50">
                      {a.voice.name || a.voice.voiceId || "No voice set"}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <ProviderBadge src={`${ICONS_BASE}/icon-51.svg`} title={`Transcriber: ${a.transcriber.provider}`} />
                    <ProviderBadge src={`${ICONS_BASE}/icon-52.svg`} title={`Model: ${a.model.provider}`} />
                    <ProviderBadge src={`${ICONS_BASE}/icon-53.svg`} title={`Voice: ${a.voice.provider}`} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

function ProviderBadge({ src, title }: { src: string; title: string }) {
  return (
    <Image src={src} alt={title} title={title} width={16} height={16} className="h-4 w-4 opacity-70" />
  );
}

/* ------------------------------------------------------------------ */
/* Variables — left drawer                                             */
/* ------------------------------------------------------------------ */

export function CanvasVariablesPanel({
  squad,
  onClose,
}: {
  squad: AcalysSquad;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(true);

  /**
   * Variables are read out of the handoff tools rather than authored here.
   *
   * What counts is a `{{placeholder}}` appearing anywhere a handoff tool speaks
   * or decides -- its result message, its phase messages, and its routing
   * conditions -- because those are the values that travel to the destination
   * assistant. Listing the destinations themselves, as an earlier version did,
   * showed one row per edge and never showed a variable at all.
   */
  const extracted = useMemo(() => {
    const found = new Map<string, string[]>();
    const scan = (text: string, usedBy: string) => {
      for (const match of text.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
        const name = match[1];
        const sites = found.get(name) ?? [];
        if (!sites.includes(usedBy)) sites.push(usedBy);
        found.set(name, sites);
      }
    };

    for (const member of squad.members) {
      for (const tool of member.handoffTools) {
        scan(tool.defaultResultMessage, tool.name);
        for (const section of tool.messages) {
          for (const variant of section.variants) scan(variant.content, tool.name);
        }
        for (const destination of tool.destinations) {
          scan(destination.condition, tool.name);
          scan(destination.message, tool.name);
        }
      }
    }

    return [...found.entries()].map(([name, usedBy]) => ({ name, usedBy }));
  }, [squad]);

  const q = query.trim().toLowerCase();
  const visible = q ? extracted.filter((v) => v.name.toLowerCase().includes(q)) : extracted;

  return (
    <aside
      aria-label="Variables"
      className="absolute bottom-0 left-0 top-0 z-20 flex w-[500px] flex-col border-r border-zinc-800 bg-neutral-950"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
        <h2 className="flex items-center gap-2.5 text-base font-semibold text-white">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/15 text-amber-400">
            <Braces className="h-4 w-4" />
          </span>
          Variables
        </h2>
        <button
          type="button"
          aria-label="Close variables"
          onClick={onClose}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-6 py-4">
        <div className="flex h-9 items-center gap-2 rounded-md border border-zinc-800 bg-black/40 px-3">
          <Search className="h-4 w-4 shrink-0 text-white/40" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search variables"
            aria-label="Search variables"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto px-6 pb-6">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full cursor-pointer items-center gap-2 text-left"
        >
          <ChevronDown
            className={cn("h-4 w-4 text-white/60 transition-transform", !expanded && "-rotate-90")}
          />
          <span className="text-xs font-semibold tracking-wide text-purple-400">EXTRACTED</span>
          <span className="text-xs font-semibold tracking-wide text-white/70">VARIABLES</span>
          <span className="ml-auto flex items-center gap-2">
            <InfoDot hint="Variables extracted from handoff tools that will be passed to destination assistants" />
            <span className="rounded-md bg-white/10 px-2 py-0.5 text-xs text-white/70">
              {extracted.length}
            </span>
          </span>
        </button>

        {expanded ? (
          visible.length === 0 ? (
            <p className="mt-4 text-sm text-white/50">
              {extracted.length === 0
                ? "No variables defined in handoff tools"
                : "No variables match your search"}
            </p>
          ) : (
            <ul className="mt-4 space-y-2">
              {visible.map((v) => (
                <li
                  key={v.name}
                  className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-2.5"
                >
                  <code className="font-mono text-sm text-teal-400">
                    {"{{"}
                    {v.name}
                    {"}}"}
                  </code>
                  <p className="mt-1 truncate text-xs text-white/50">
                    Used by {v.usedBy.join(", ")}
                  </p>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>
    </aside>
  );
}

/* ------------------------------------------------------------------ */
/* Squad Overrides — right drawer                                      */
/* ------------------------------------------------------------------ */

const OVERRIDE_TABS = ["model", "voice", "transcriber"] as const;
type OverrideTab = (typeof OVERRIDE_TABS)[number];

const MODEL_PROVIDERS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "groq", label: "Groq" },
];
const MODELS = [
  { value: "gpt-4o", label: "gpt-4o" },
  { value: "gpt-4.1", label: "gpt-4.1" },
  { value: "claude-sonnet-4", label: "claude-sonnet-4" },
];
const VOICE_PROVIDERS = [
  { value: "acalys", label: "Acalys" },
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "playht", label: "PlayHT" },
];
const VOICES = [
  { value: "elliot", label: "Elliot" },
  { value: "rachel", label: "Rachel" },
  { value: "harry", label: "Harry" },
];
const TRANSCRIBER_PROVIDERS = [
  { value: "deepgram", label: "Deepgram" },
  { value: "assembly-ai", label: "Assembly AI" },
  { value: "gladia", label: "Gladia" },
];
const TRANSCRIBER_MODELS = [
  { value: "nova-3", label: "Nova 3" },
  { value: "nova-2", label: "Nova 2" },
];
const LANGUAGES = [
  { value: "en-US", label: "en-US" },
  { value: "en-GB", label: "en-GB" },
  { value: "es-ES", label: "es-ES" },
];

export function SquadOverridesPanel({
  overrides,
  onChange,
  onClose,
}: {
  overrides: SquadOverrides;
  onChange: (updates: Partial<SquadOverrides>) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<OverrideTab>("model");

  return (
    <aside
      aria-label="Squad Overrides"
      className="absolute bottom-0 right-0 top-0 z-20 flex w-[620px] flex-col border-l border-zinc-800 bg-neutral-950"
    >
      <div className="flex items-start justify-between border-b border-zinc-800 px-6 py-4">
        <div>
          <h2 className="text-base font-semibold text-white">Squad Overrides</h2>
          <p className="mt-1 text-xs text-white/50">
            Override all assistants in the squad with the same configuration
          </p>
        </div>
        <button
          type="button"
          aria-label="Close squad overrides"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex gap-6 border-b border-zinc-800 px-6">
        {OVERRIDE_TABS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 py-3 text-sm font-medium capitalize transition-colors",
              tab === t
                ? "border-teal-500 text-teal-400"
                : "border-transparent text-white/60 hover:text-white",
            )}
          >
            {t}
          </button>
        ))}
      </div>

      <div className="hide-scrollbar flex-1 space-y-6 overflow-y-auto px-6 py-6">
        {tab === "model" ? (
          <>
            <div className="grid grid-cols-2 gap-4">
              <Labelled label="Provider">
                <Dropdown
                  value={overrides.model.provider}
                  options={MODEL_PROVIDERS}
                  onChange={(v) => onChange({ model: { ...overrides.model, provider: v } })}
                  ariaLabel="Model provider"
                />
              </Labelled>
              <Labelled label="Model">
                <Dropdown
                  value={overrides.model.model}
                  options={MODELS}
                  onChange={(v) => onChange({ model: { ...overrides.model, model: v } })}
                  ariaLabel="Model"
                  placeholder="Select Model"
                />
              </Labelled>
            </div>

            <div>
              <p className="mb-1 text-sm font-medium text-white">Temperature</p>
              <Slider
                value={overrides.model.temperature}
                min={0}
                max={2}
                step={0.1}
                onChange={(v) => onChange({ model: { ...overrides.model, temperature: v } })}
                minLabel="0"
                maxLabel="2"
                displayValue={String(Math.round(overrides.model.temperature * 10) / 10)}
                ariaLabel="Temperature"
              />
            </div>

            <Labelled label="Max Tokens">
              <input
                value={overrides.model.maxTokens}
                onChange={(e) => onChange({ model: { ...overrides.model, maxTokens: e.target.value } })}
                placeholder="Auto"
                aria-label="Max tokens"
                className="w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-600 focus:border-teal-500/60"
              />
            </Labelled>
          </>
        ) : null}

        {tab === "voice" ? (
          <div className="grid grid-cols-2 gap-4">
            <Labelled label="Provider">
              <Dropdown
                value={overrides.voice.provider}
                options={VOICE_PROVIDERS}
                onChange={(v) => onChange({ voice: { ...overrides.voice, provider: v } })}
                ariaLabel="Voice provider"
              />
            </Labelled>
            <Labelled label="Voice">
              <Dropdown
                value={overrides.voice.voiceId}
                options={VOICES}
                onChange={(v) => onChange({ voice: { ...overrides.voice, voiceId: v } })}
                ariaLabel="Voice"
                placeholder="Select Voice"
              />
            </Labelled>
          </div>
        ) : null}

        {tab === "transcriber" ? (
          <>
            <div className="grid grid-cols-2 gap-4">
              <Labelled label="Provider">
                <Dropdown
                  value={overrides.transcriber.provider}
                  options={TRANSCRIBER_PROVIDERS}
                  onChange={(v) =>
                    onChange({ transcriber: { ...overrides.transcriber, provider: v } })
                  }
                  ariaLabel="Transcriber provider"
                />
              </Labelled>
              <Labelled label="Model">
                <Dropdown
                  value={overrides.transcriber.model}
                  options={TRANSCRIBER_MODELS}
                  onChange={(v) => onChange({ transcriber: { ...overrides.transcriber, model: v } })}
                  ariaLabel="Transcriber model"
                  placeholder="Select Model"
                />
              </Labelled>
            </div>
            <Labelled label="Language">
              <Dropdown
                value={overrides.transcriber.language}
                options={LANGUAGES}
                onChange={(v) => onChange({ transcriber: { ...overrides.transcriber, language: v } })}
                ariaLabel="Language"
              />
            </Labelled>
          </>
        ) : null}
      </div>
    </aside>
  );
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-sm font-medium text-white">{label}</p>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Squad Configuration — right drawer                                  */
/* ------------------------------------------------------------------ */

export function SquadConfigPanel({ squad, onClose }: { squad: AcalysSquad; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const json = useMemo(() => JSON.stringify(squad, null, 2), [squad]);
  const lines = json.split("\n");

  const copy = () => {
    navigator.clipboard?.writeText(json);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <aside
      aria-label="Squad Configuration"
      className="absolute bottom-0 right-0 top-0 z-20 flex w-[620px] flex-col border-l border-zinc-800 bg-neutral-950"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
        <h2 className="text-base font-semibold text-white">Squad Configuration</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={copy}
            className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 px-2.5 py-1.5 text-xs font-medium text-white/80 transition-colors hover:bg-white/5 hover:text-white"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-teal-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            aria-label="Close squad configuration"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="px-4 pt-4">
        <div className="flex items-center justify-between rounded-t-md border border-zinc-800 bg-zinc-900/40 px-3 py-2">
          <span className="flex items-center gap-2 text-xs font-medium text-white/70">
            <span className="font-mono text-white/50">{"</>"}</span>
            JSON Format
          </span>
          <span className="text-xs text-white/50">{lines.length} lines</span>
        </div>
      </div>

      <div className="hide-scrollbar mx-4 mb-4 flex-1 overflow-auto rounded-b-md border border-t-0 border-zinc-800 bg-black/40">
        <pre className="min-w-max py-2 font-mono text-xs leading-5">
          {lines.map((line, i) => (
            <div key={i} className="flex hover:bg-white/5">
              <span className="w-12 shrink-0 select-none pr-3 text-right text-white/30">{i + 1}</span>
              <span className="whitespace-pre pr-4 text-teal-100/90">{line}</span>
            </div>
          ))}
        </pre>
      </div>
    </aside>
  );
}

/* ------------------------------------------------------------------ */
/* Talk ▾ variables popover                                            */
/* ------------------------------------------------------------------ */

export function TalkVariablesPopover({
  variables,
  onChange,
}: {
  variables: SquadVariable[];
  onChange: (next: SquadVariable[]) => void;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");

  const add = () => {
    if (!name.trim()) return;
    onChange([...variables, { id: crypto.randomUUID(), name: name.trim(), value }]);
    setName("");
    setValue("");
  };

  return (
    <div className="absolute right-0 top-full z-[80] mt-2 w-[360px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
      <div className="border-b border-zinc-800 px-4 py-3">
        <p className="text-sm font-semibold text-white">Variables</p>
        <p className="mt-1 text-xs leading-[18px] text-white/50">
          Values substituted into <code className="font-mono text-white/70">{"{{name}}"}</code>{" "}
          placeholders in your prompts when this call starts.
        </p>
      </div>
      <div className="flex items-center gap-2 px-4 py-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="name"
          aria-label="Variable name"
          className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-black/40 px-2.5 py-1.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="value"
          aria-label="Variable value"
          className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-black/40 px-2.5 py-1.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
        <button
          type="button"
          aria-label="Add variable"
          onClick={add}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-white/5 hover:text-white"
        >
          +
        </button>
      </div>
      {variables.length === 0 ? (
        <p className="px-4 pb-4 text-center text-xs text-white/50">No variables added yet.</p>
      ) : (
        <ul className="space-y-1 px-4 pb-4">
          {variables.map((v) => (
            <li key={v.id} className="flex items-center gap-2 text-xs text-white/80">
              <code className="font-mono text-teal-400">{v.name}</code>
              <span className="truncate text-white/50">{v.value}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
