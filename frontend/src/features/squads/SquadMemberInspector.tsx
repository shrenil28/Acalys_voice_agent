"use client";

import { useState } from "react";
import Image from "next/image";
import { Check, Copy, ExternalLink, ListStart, MoreVertical, Play, Trash2, Wrench, X, Shuffle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown, InfoDot, Slider, Toggle, useDismiss } from "../assistants/panel-primitives";
import { useResizablePanel } from "./resizable-panel";
import type { AcalysAssistant } from "@/types/acalys-assistant";
import type {
  SquadMember,
  SquadMemberModelOverride,
  SquadMemberOverrides,
  SquadMemberTranscriberOverride,
  SquadMemberVoiceOverride,
} from "@/types/acalys-squad";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import type { VariableSuggestion } from "@/features/variables/variable-catalog";

const ICONS_BASE = "/assets/assistants/icons";

const TABS = ["model", "voice", "transcriber", "tools"] as const;
type Tab = (typeof TABS)[number];

const TAB_ICONS: Record<Tab, string> = {
  model: `${ICONS_BASE}/icon-52.svg`,
  voice: `${ICONS_BASE}/icon-53.svg`,
  transcriber: `${ICONS_BASE}/icon-51.svg`,
  tools: `${ICONS_BASE}/icon-43.svg`,
};

const MODEL_PROVIDERS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "groq", label: "Groq" },
  { value: "together", label: "Together" },
  { value: "anyscale", label: "Anyscale" },
  { value: "custom-llm", label: "Custom LLM" },
];

const MODELS_BY_PROVIDER: Record<string, { value: string; label: string }[]> = {
  openai: [
    { value: "gpt-4o", label: "GPT-4o" },
    { value: "gpt-4o-mini", label: "GPT-4o mini" },
    { value: "gpt-4.1", label: "GPT-4.1" },
  ],
  anthropic: [
    { value: "claude-opus-4", label: "Claude Opus 4" },
    { value: "claude-sonnet-4", label: "Claude Sonnet 4" },
    { value: "claude-3-5-sonnet", label: "Claude 3.5 Sonnet" },
  ],
  groq: [{ value: "llama-3.3-70b", label: "Llama 3.3 70B" }],
  together: [{ value: "llama-3.1-70b", label: "Llama 3.1 70B" }],
  anyscale: [{ value: "mixtral-8x7b", label: "Mixtral 8x7B" }],
  "custom-llm": [],
};

const VOICE_PROVIDERS = [
  { value: "acalys", label: "Acalys" },
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "playht", label: "PlayHT" },
  { value: "azure", label: "Azure" },
  { value: "cartesia", label: "Cartesia" },
  { value: "deepgram", label: "Deepgram" },
  { value: "openai", label: "OpenAI" },
  { value: "rime", label: "Rime" },
  { value: "lmnt", label: "LMNT" },
];

/**
 * Voice model generations, with the trade-off they carry.
 *
 * The description is the whole point of surfacing versions: latency, price and
 * naturalness move together, and picking a version without seeing them is
 * guesswork.
 */
const VOICE_VERSIONS = [
  { value: "v1", label: "Version 1", description: "810ms · $0.036/min · 76 Humanness" },
  { value: "v2", label: "Version 2", description: "620ms · $0.048/min · 84 Humanness" },
  { value: "v3", label: "Version 3", description: "450ms · $0.062/min · 91 Humanness" },
];

const VOICES = [
  { value: "elliot", label: "Elliot" },
  { value: "rachel", label: "Rachel" },
  { value: "harry", label: "Harry" },
  { value: "sonic-male", label: "Sonic Male" },
];

const TRANSCRIBER_PROVIDERS = [
  { value: "deepgram", label: "Deepgram" },
  { value: "assembly-ai", label: "Assembly AI" },
  { value: "whisper", label: "Whisper" },
  { value: "gladia", label: "Gladia" },
  { value: "speechmatics", label: "Speechmatics" },
];

const TRANSCRIBER_MODELS = [
  { value: "Nova 3", label: "Nova 3" },
  { value: "Nova 2", label: "Nova 2" },
  { value: "Best", label: "Best" },
];

const LANGUAGES = [
  { value: "multi", label: "multi" },
  { value: "en-US", label: "en-US" },
  { value: "en-GB", label: "en-GB" },
  { value: "es-ES", label: "es-ES" },
  { value: "fr-FR", label: "fr-FR" },
  { value: "de-DE", label: "de-DE" },
];

export function SquadMemberInspector({
  member,
  assistant,
  isEntry,
  onChange,
  onEditAssistant,
  onSetAsEntry,
  onRemove,
  onClose,
  variableSuggestions,
}: {
  member: SquadMember;
  /** The saved Assistant this member points at; null if it has since been deleted. */
  assistant: AcalysAssistant | null;
  /** Whether calls already start here, so the action that would change nothing is not offered. */
  isEntry: boolean;
  onChange: (overrides: SquadMemberOverrides) => void;
  onEditAssistant: () => void;
  onSetAsEntry: () => void;
  onRemove: () => void;
  onClose: () => void;
  variableSuggestions?: readonly VariableSuggestion[];
}) {
  const [tab, setTab] = useState<Tab>("model");
  const [copied, setCopied] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));
  const { width, handle } = useResizablePanel({
    storageKey: "member-inspector",
    defaultWidth: 600,
    minWidth: 460,
    maxWidth: 1000,
    edge: "left",
  });

  const o = member.overrides;

  /**
   * Overrides are merged one section at a time so that setting, say, the voice
   * speed does not drop the model overrides sitting beside it.
   */
  const setModel = (patch: SquadMemberModelOverride) =>
    onChange({ ...o, model: { ...o.model, ...patch } });
  const setVoice = (patch: SquadMemberVoiceOverride) =>
    onChange({ ...o, voice: { ...o.voice, ...patch } });
  const setTranscriber = (patch: SquadMemberTranscriberOverride) =>
    onChange({ ...o, transcriber: { ...o.transcriber, ...patch } });

  /**
   * An override wins, otherwise the Assistant's own value shows through.
   *
   * `??` rather than `||` throughout: a temperature of 0, a speed of 0 and an
   * empty custom prompt are all legitimate overrides that `||` would silently
   * discard in favour of the inherited value.
   */
  const modelProvider = o.model?.provider ?? assistant?.model.provider ?? "openai";
  const modelId = o.model?.model ?? assistant?.model.model ?? "";
  const firstMessage = o.model?.firstMessage ?? assistant?.model.firstMessage ?? "";
  const prompt = o.model?.prompt ?? assistant?.model.systemPrompt ?? "";
  const temperature = o.model?.temperature ?? assistant?.model.temperature ?? 1;
  const maxTokens = o.model?.maxTokens ?? (assistant?.model.maxTokens?.toString() || "");
  const thinkingBudget = o.model?.thinkingTokenBudget ?? "";

  const voiceProvider = o.voice?.provider ?? assistant?.voice.provider ?? "acalys";
  const voiceVersion = o.voice?.version ?? "v1";
  const voiceId = o.voice?.voiceId ?? assistant?.voice.voiceId ?? "";
  const voiceSpeed = o.voice?.speed ?? assistant?.voice.speed ?? 1;

  const transcriberProvider = o.transcriber?.provider ?? assistant?.transcriber.provider ?? "deepgram";
  const transcriberLanguage = o.transcriber?.language ?? assistant?.transcriber.language ?? "en-US";
  const transcriberModel = o.transcriber?.model ?? assistant?.transcriber.model ?? "";
  const confidence = o.transcriber?.confidenceThreshold ?? 0.4;
  const useNumerals = o.transcriber?.useNumerals ?? false;
  const keyterms = o.transcriber?.keyterms ?? "";

  const copyId = () => {
    navigator.clipboard?.writeText(member.assistantId);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <aside
      aria-label={`${member.assistantName} member settings`}
      style={{ width }}
      className="absolute bottom-0 right-0 top-0 z-20 flex flex-col border-l border-[#242427] bg-[#0F0F11]"
    >
      {handle}
      <div className="flex items-start justify-between gap-3 border-b border-[#242427] px-6 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-white">
            {o.name?.trim() || member.assistantName}
          </h2>
          <button
            type="button"
            onClick={copyId}
            title="Copy assistant id"
            className="mt-0.5 flex max-w-full cursor-pointer items-center gap-1.5 font-mono text-[11px] text-white/45 transition-colors hover:text-white/70"
          >
            <span className="truncate">{member.assistantId}</span>
            {copied ? (
              <Check className="h-3 w-3 shrink-0 text-teal-400" />
            ) : (
              <Copy className="h-3 w-3 shrink-0" />
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onEditAssistant}
            className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-white/80 transition-colors hover:bg-white/5 hover:text-white"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Edit Assistant
          </button>

          <div ref={menuRef} className="relative">
            <button
              type="button"
              aria-label="Member actions"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
            >
              <MoreVertical className="h-4 w-4" />
            </button>
            {menuOpen ? (
              <div className="absolute right-0 top-8 z-[80] w-56 rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
                {/* Hidden rather than disabled when this member already starts the call:
                    an action that would change nothing is not a choice worth offering. */}
                {isEntry ? null : (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onSetAsEntry();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                  >
                    <ListStart className="h-4 w-4" />
                    Set as first member
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onChange({});
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <Shuffle className="h-4 w-4" />
                  Reset overrides
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onRemove();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-red-400 transition-colors hover:bg-zinc-800"
                >
                  <Trash2 className="h-4 w-4" />
                  Remove from squad
                </button>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            aria-label="Close member settings"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto">
        <div className="space-y-4 px-6 py-5">
          <Labelled label="Name Override">
            <input
              value={o.name ?? ""}
              onChange={(e) => onChange({ ...o, name: e.target.value })}
              placeholder="Override assistant name (optional)"
              aria-label="Name override"
              className={INPUT}
            />
          </Labelled>

          <Labelled label="Description Override">
            <textarea
              value={o.description ?? ""}
              onChange={(e) => onChange({ ...o, description: e.target.value })}
              placeholder="Override assistant description (optional)"
              aria-label="Description override"
              rows={3}
              className={cn(INPUT, "resize-y")}
            />
          </Labelled>
        </div>

        <div className="flex gap-6 border-b border-zinc-800 px-6">
          {TABS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={cn(
                "-mb-px flex cursor-pointer items-center gap-1.5 border-b-2 py-3 text-sm font-medium capitalize transition-colors",
                tab === t
                  ? "border-teal-500 text-teal-400"
                  : "border-transparent text-white/60 hover:text-white",
              )}
            >
              <Image src={TAB_ICONS[t]} alt="" aria-hidden width={14} height={14} className="h-3.5 w-3.5" />
              {t}
            </button>
          ))}
        </div>

        <div className="space-y-5 px-6 py-5">
          {tab === "model" ? (
            <>
              <div className="grid grid-cols-2 gap-4">
                <Labelled label="Provider">
                  <Dropdown
                    value={modelProvider}
                    options={MODEL_PROVIDERS}
                    onChange={(v) => setModel({ provider: v, model: "" })}
                    ariaLabel="Model provider"
                  />
                </Labelled>
                <Labelled label="Model">
                  <Dropdown
                    value={modelId}
                    options={MODELS_BY_PROVIDER[modelProvider] ?? []}
                    onChange={(v) => setModel({ model: v })}
                    ariaLabel="Model"
                    placeholder="Select Model"
                  />
                </Labelled>
              </div>

              <Labelled label="First Message">
                <VariableTemplateEditor
                  value={firstMessage}
                  onChange={(value) => setModel({ firstMessage: value })}
                  rows={3}
                  ariaLabel="First message"
                  suggestions={variableSuggestions}
                  className={cn(INPUT, "resize-y")}
                />
              </Labelled>

              <Labelled label="Prompt">
                <VariableTemplateEditor
                  value={prompt}
                  onChange={(value) => setModel({ prompt: value })}
                  rows={9}
                  ariaLabel="Prompt"
                  suggestions={variableSuggestions}
                  className={cn(INPUT, "resize-y font-mono text-xs leading-5")}
                />
              </Labelled>

              <Labelled label="Temperature">
                <Slider
                  value={temperature}
                  min={0}
                  max={2}
                  step={0.1}
                  onChange={(v) => setModel({ temperature: v })}
                  minLabel="0"
                  maxLabel="2"
                  displayValue={String(Math.round(temperature * 10) / 10)}
                  ariaLabel="Temperature"
                />
              </Labelled>

              <Labelled label="Max Tokens">
                <input
                  value={maxTokens}
                  onChange={(e) => setModel({ maxTokens: e.target.value })}
                  placeholder="Auto"
                  inputMode="numeric"
                  aria-label="Max tokens"
                  className={INPUT}
                />
              </Labelled>

              <Labelled label="Thinking Token Budget" hint="Must be between 1024 and 100000">
                <input
                  value={thinkingBudget}
                  onChange={(e) => setModel({ thinkingTokenBudget: e.target.value })}
                  placeholder="Auto"
                  inputMode="numeric"
                  aria-label="Thinking token budget"
                  className={INPUT}
                />
              </Labelled>
            </>
          ) : null}

          {tab === "voice" ? (
            <>
              <div className="grid grid-cols-2 gap-4">
                <Labelled label="Provider">
                  <Dropdown
                    value={voiceProvider}
                    options={VOICE_PROVIDERS}
                    onChange={(v) => setVoice({ provider: v })}
                    ariaLabel="Voice provider"
                  />
                </Labelled>
                <Labelled label="Version">
                  <Dropdown
                    value={voiceVersion}
                    options={VOICE_VERSIONS}
                    onChange={(v) => setVoice({ version: v })}
                    ariaLabel="Voice version"
                  />
                </Labelled>
              </div>

              <Labelled label="Voice">
                <Dropdown
                  value={voiceId}
                  options={VOICES.map((v) => ({
                    ...v,
                    icon: <Play className="h-3 w-3 fill-current text-teal-400" />,
                  }))}
                  onChange={(v) => setVoice({ voiceId: v })}
                  ariaLabel="Voice"
                  placeholder="Select Voice"
                />
              </Labelled>

              <Labelled label="Speed">
                <Slider
                  value={voiceSpeed}
                  min={0.7}
                  max={1.2}
                  step={0.05}
                  onChange={(v) => setVoice({ speed: v })}
                  minLabel="0.7x"
                  maxLabel="1.2x"
                  displayValue={String(Math.round(voiceSpeed * 100) / 100)}
                  ariaLabel="Speed"
                />
              </Labelled>
            </>
          ) : null}

          {tab === "transcriber" ? (
            <>
              <div className="grid grid-cols-2 gap-4">
                <Labelled label="Provider">
                  <Dropdown
                    value={transcriberProvider}
                    options={TRANSCRIBER_PROVIDERS}
                    onChange={(v) => setTranscriber({ provider: v })}
                    ariaLabel="Transcriber provider"
                  />
                </Labelled>
                <Labelled label="Language">
                  <Dropdown
                    value={transcriberLanguage}
                    options={LANGUAGES}
                    onChange={(v) => setTranscriber({ language: v })}
                    ariaLabel="Language"
                  />
                </Labelled>
              </div>

              <Labelled label="Model">
                <Dropdown
                  value={transcriberModel}
                  options={TRANSCRIBER_MODELS}
                  onChange={(v) => setTranscriber({ model: v })}
                  ariaLabel="Transcriber model"
                  placeholder="Select Model"
                />
              </Labelled>

              <Labelled label="Confidence Threshold">
                <Slider
                  value={confidence}
                  min={0}
                  max={1}
                  step={0.05}
                  onChange={(v) => setTranscriber({ confidenceThreshold: v })}
                  minLabel="0"
                  maxLabel="1.0"
                  displayValue={String(Math.round(confidence * 100) / 100)}
                  ariaLabel="Confidence threshold"
                />
              </Labelled>

              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-white">Use Numerals</p>
                  <p className="mt-0.5 text-xs text-white/50">
                    Convert numbers from words to digits
                  </p>
                </div>
                <Toggle
                  on={useNumerals}
                  onChange={(v) => setTranscriber({ useNumerals: v })}
                  label="Use numerals"
                />
              </div>

              <Labelled label="Keyterms" hint="Comma-separated keywords for transcription">
                <textarea
                  value={keyterms}
                  onChange={(e) => setTranscriber({ keyterms: e.target.value })}
                  placeholder="keyword1, keyword2, keyword3"
                  rows={3}
                  aria-label="Keyterms"
                  className={cn(INPUT, "resize-y")}
                />
              </Labelled>
            </>
          ) : null}

          {tab === "tools" ? (
            <div>
              <p className="mb-3 text-sm font-medium text-white">Tools</p>
              <ul className="space-y-2">
                {(assistant?.tools ?? []).map((tool) => (
                  <li
                    key={tool.id}
                    className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-400">
                      <Wrench className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-white">
                        {tool.name}
                      </span>
                      <span className="block text-xs text-white/50">{tool.type}</span>
                    </span>
                    <button
                      type="button"
                      aria-label={`Open ${tool.name}`}
                      onClick={onEditAssistant}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}

                {member.handoffTools.map((tool) => (
                  <li
                    key={tool.id}
                    className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-400">
                      <Shuffle className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-white">
                        {tool.name}
                      </span>
                      <span className="block text-xs text-white/50">Squad Handoff</span>
                    </span>
                  </li>
                ))}

                {(assistant?.tools.length ?? 0) === 0 && member.handoffTools.length === 0 ? (
                  <li className="rounded-lg border border-dashed border-zinc-800 px-3 py-6 text-center text-sm text-white/50">
                    This assistant has no tools configured.
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
    </aside>
  );
}

const INPUT =
  "w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-600 focus:border-teal-500/60";

function Labelled({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <p className="mb-1 flex items-center gap-1.5 text-sm font-medium text-white">
        {label}
        {hint ? <InfoDot hint={hint} /> : null}
      </p>
      {children}
      {hint ? <p className="mt-1 text-xs text-white/45">{hint}</p> : null}
    </div>
  );
}
