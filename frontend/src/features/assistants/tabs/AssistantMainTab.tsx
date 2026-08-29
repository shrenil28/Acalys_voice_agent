"use client";

import React, { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { ChevronDown, Maximize2, Minimize2 } from "lucide-react";
import { AcalysAssistant, ConfigCardSection } from "@/types/acalys-assistant";
import { cn } from "@/lib/utils";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";

type AssistantMainTabProps = {
  assistant: AcalysAssistant;
  onUpdateModel: (updates: Partial<AcalysAssistant["model"]>) => void;
  onSelectConfigSection: (section: ConfigCardSection) => void;
  onOpenComposer?: () => void;
  isComposerOpen?: boolean;
  onCloseComposer?: () => void;
  onAddFile: (file: { id: string; name: string; size: string }) => void;
};

const ICONS_BASE = "/assets/assistants/icons";

/* ------------------------------------------------------------------ */
/* Tooltip-bearing dotted label                                        */
/* ------------------------------------------------------------------ */

/**
 * Explanatory copy for every dotted-underline label — the dotted underline is
 * the dashboard's "there's an explanation here" affordance, so each must say what
 * it means. Copy is maintained here until metric metadata becomes server-owned.
 */
const INFO_TEXT: Record<string, string> = {
  "Cost info": "Estimated. Includes a ~$0.05 Acalys hosting fee. Model costs passed through.",
  "Latency info": "Estimated end-to-end response time — transcriber, model, and voice combined.",
  "Model Presets info":
    "Pre-tuned transcriber, model, and voice combinations. Changing any one of them switches this to Customized.",
  "Transcriber latency info": "Time for the transcriber to turn caller speech into text.",
  "Transcriber cost info": "Transcription cost per minute of audio.",
  "Accuracy info": "Word Error Rate — the percentage of words transcribed incorrectly. Lower is better.",
  "Model latency info": "Time for the model to generate a reply once it receives the transcript.",
  "Model cost info": "Model inference cost per minute, passed through at provider rates.",
  "Intelligence info": "Relative reasoning benchmark score for this model. Higher is better.",
  "Voice latency info": "Time to synthesize speech from the model's reply.",
  "Voice cost info": "Speech synthesis cost per minute of generated audio.",
  "Humanness info": "How natural the synthesized voice sounds in blind listener tests. Higher is better.",
};

/**
 * Reveals its explanation on hover AND keyboard focus, positioned next to the
 * label. Deliberately not the native `title` attribute: that drifts to the
 * pointer and is unreachable by keyboard.
 */
const TOOLTIP_WIDTH = 260;

function InfoLabel({
  children,
  ariaLabel,
  className,
  align = "left",
}: {
  children: React.ReactNode;
  ariaLabel: string;
  className?: string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [resolvedAlign, setResolvedAlign] = useState<"left" | "right">(align);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const text = INFO_TEXT[ariaLabel];
  const id = `info-${ariaLabel.replace(/\s+/g, "-").toLowerCase()}`;

  /**
   * Flip the tooltip to right-alignment when a left-aligned one would run past
   * the scrollable content area — otherwise labels on the last card (Humanness,
   * Accuracy) get clipped by whichever settings panel is open.
   */
  const show = () => {
    const el = triggerRef.current;
    if (el) {
      const container = el.closest(".overflow-y-auto");
      const boundary = container ? container.getBoundingClientRect().right : window.innerWidth;
      const rect = el.getBoundingClientRect();
      setResolvedAlign(rect.left + TOOLTIP_WIDTH > boundary - 8 ? "right" : align);
    }
    setOpen(true);
  };

  return (
    <span className="relative inline-flex w-fit">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-describedby={open && text ? id : undefined}
        onMouseEnter={show}
        onMouseLeave={() => setOpen(false)}
        onFocus={show}
        onBlur={() => setOpen(false)}
        className={cn(
          "block w-fit cursor-help bg-transparent p-0 text-center text-xs font-medium leading-4 text-white/50 underline decoration-dotted underline-offset-4 transition-colors hover:text-white/80",
          className,
        )}
      >
        {children}
      </button>

      {open && text ? (
        <span
          role="tooltip"
          id={id}
          className={cn(
            "pointer-events-none absolute top-full z-50 mt-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-left text-xs font-normal leading-[18px] text-white shadow-lg",
            resolvedAlign === "right" ? "right-0" : "left-0",
          )}
        >
          <span style={{ width: TOOLTIP_WIDTH }} className="block">
            {text}
          </span>
        </span>
      ) : null}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Stat bars                                                           */
/* ------------------------------------------------------------------ */

type BarSegment = { color: string; grow: string; rounded?: "l" | "r" };

function StatBar({ segments }: { segments: BarSegment[] }) {
  return (
    <div className="flex h-1.5 w-full grow overflow-hidden rounded-full bg-zinc-800">
      {segments.map((s, i) => (
        <span
          key={i}
          className={cn(
            "h-full min-w-1 basis-0",
            s.color,
            s.grow,
            s.rounded === "l" && "rounded-l-full",
            s.rounded === "r" && "rounded-r-full",
          )}
        />
      ))}
    </div>
  );
}

/* Cost has 4 segments, Latency 3 — deliberately different in the design. */
const COST_SEGMENTS: BarSegment[] = [
  { color: "bg-teal-500", grow: "grow-[0.5]", rounded: "l" },
  { color: "bg-orange-500", grow: "grow-[0.1]" },
  { color: "bg-blue-500", grow: "grow-[0.2]" },
  { color: "bg-fuchsia-600", grow: "grow-[0.2]", rounded: "r" },
];

const LATENCY_SEGMENTS: BarSegment[] = [
  { color: "bg-orange-500", grow: "grow-[0.22]", rounded: "l" },
  { color: "bg-blue-500", grow: "grow-[0.46]" },
  { color: "bg-fuchsia-600", grow: "grow-[0.32]", rounded: "r" },
];

function StatBlock({
  label,
  ariaLabel,
  value,
  unit,
  unitSpaced,
  segments,
}: {
  label: string;
  ariaLabel: string;
  value: string;
  unit: string;
  unitSpaced?: boolean;
  segments: BarSegment[];
}) {
  return (
    <div className="flex flex-col gap-1">
      <InfoLabel ariaLabel={ariaLabel}>{label}</InfoLabel>
      <div className="flex flex-col gap-y-2 [align-items:normal] md:flex-row md:items-center md:gap-x-3">
        <div className="whitespace-nowrap text-xl font-semibold leading-5 text-white">
          {value}
          <span className={cn("text-sm font-normal text-white/40", unitSpaced ? "ml-1" : "")}>
            {unitSpaced ? unit : ` ${unit}`}
          </span>
        </div>
        <StatBar segments={segments} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Provider config card                                                */
/* ------------------------------------------------------------------ */

type CardMetric = { label: string; ariaLabel: string; value: string };

function ConfigCard({
  dotColor,
  label,
  title,
  titleBadge,
  providerIcon,
  providerText,
  metrics,
  selected,
  onSelect,
  onEdit,
}: {
  dotColor: string;
  label: string;
  title: string;
  titleBadge?: string;
  providerIcon: string;
  providerText: string;
  metrics: CardMetric[];
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group relative flex cursor-pointer flex-col rounded-md bg-zinc-900 outline-none transition-colors hover:bg-teal-500/10",
        selected && "ring-1 ring-teal-500/50",
      )}
    >
      <div className="relative flex items-center justify-between gap-2 px-3 pt-3">
        <span className="flex items-center gap-1.5">
          <span className={cn("block h-2 w-2 shrink-0 rounded-full", dotColor)} />
          <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-medium leading-[11px] tracking-[0.275px] text-white/40">
            {label}
          </span>
        </span>
        <button
          type="button"
          aria-label={`Edit ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
          className="relative flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded border border-zinc-800 bg-zinc-900/90 p-0 text-center text-white/50 transition-colors hover:text-white"
        >
          <Image src={`${ICONS_BASE}/icon-50.svg`} alt="" aria-hidden width={12} height={12} className="h-3 w-3" />
        </button>
      </div>

      <div className="relative flex grow basis-[0%] flex-col gap-y-0.5 px-3 pb-3 pt-1">
        <div className="flex h-5 items-center gap-1.5">
          <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-sm font-semibold leading-5 text-white">
            {title}
          </span>
          {titleBadge ? (
            <span className="shrink-0 rounded bg-teal-500/10 px-1 text-[10px] font-medium leading-[14px] text-teal-400">
              {titleBadge}
            </span>
          ) : null}
        </div>

        <div className="flex h-4 items-center gap-1.5 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-4 text-white/50">
          <Image
            src={providerIcon}
            alt=""
            aria-hidden
            width={16}
            height={16}
            className="h-4 w-4 shrink-0 whitespace-nowrap"
          />
          <span className="block overflow-hidden text-ellipsis whitespace-nowrap">{providerText}</span>
        </div>

        <div className="flex flex-wrap items-start gap-x-2 gap-y-2.5 pt-2">
          {metrics.map((m) => (
            <div key={m.label} className="flex min-w-[72px] grow basis-[0%] flex-col gap-y-px">
              <InfoLabel
                ariaLabel={m.ariaLabel}
                className="whitespace-nowrap text-[12px] leading-[16.5px] tracking-[0.3px] text-white/40"
              >
                {m.label}
              </InfoLabel>
              <span className="block whitespace-nowrap text-sm leading-[17.5px] text-white">{m.value}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* System prompt editor (shared by inline + expanded modal)            */
/* ------------------------------------------------------------------ */

function SystemPromptHeader({
  expanded,
  onToggleExpand,
  onOpenComposer,
  searchOpen,
  searchQuery,
  onSearchQueryChange,
  onOpenSearch,
  onCloseSearch,
  generateOpen,
}: {
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenComposer: () => void;
  searchOpen: boolean;
  searchQuery: string;
  onSearchQueryChange: (v: string) => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  generateOpen: boolean;
}) {
  return (
    <div className="flex flex-row items-center gap-0">
      <div className="min-w-0 flex-1">
        <span className="shrink-0 pl-1 text-sm font-medium text-white">System Prompt</span>
      </div>
      <div className="flex shrink-0 flex-row items-center gap-x-1.5">
        {/* The search icon expands in place into a full input, rather than
            opening a separate popover. */}
        {searchOpen ? (
          <div className="flex h-7 items-center gap-1.5 rounded-md border border-teal-500/60 bg-black px-2">
            <Image src={`${ICONS_BASE}/icon-48.svg`} alt="" aria-hidden width={14} height={14} className="h-3.5 w-3.5 shrink-0 opacity-60" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") onCloseSearch();
              }}
              placeholder="Search prompt..."
              aria-label="Search prompt..."
              className="w-[150px] bg-transparent text-xs text-white outline-none placeholder:text-white/40"
            />
            <button
              type="button"
              aria-label="Clear prompt search"
              onClick={onCloseSearch}
              className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/20 text-[10px] leading-none text-white transition-colors hover:bg-white/30"
            >
              ✕
            </button>
          </div>
        ) : (
          <button
            type="button"
            aria-label="Search prompt..."
            onClick={onOpenSearch}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Image src={`${ICONS_BASE}/icon-48.svg`} alt="" aria-hidden width={14} height={14} className="h-3.5 w-3.5" />
          </button>
        )}

        <span className="flex items-center gap-1">
          <kbd className="inline-flex h-5 items-center justify-center rounded border border-zinc-700 px-1.5 text-[11px] font-medium text-white/60">
            Ctrl
          </kbd>
          <kbd className="inline-flex h-5 w-5 items-center justify-center rounded border border-zinc-700 text-[11px] font-medium text-white/60">
            I
          </kbd>
        </span>

        {/* Generate is replaced by its own edit bar while that bar is open. */}
        {!generateOpen && (
          <button
            type="button"
            onClick={onOpenComposer}
            className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-teal-500/40 bg-teal-500/10 px-2.5 text-xs font-medium text-teal-400 transition-colors hover:bg-teal-500/20"
          >
            <Image src={`${ICONS_BASE}/icon-55.svg`} alt="" aria-hidden width={12} height={12} className="h-3 w-3" />
            Generate
          </button>
        )}
        <span className="group/exp relative inline-flex">
          <button
            type="button"
            aria-label={expanded ? "Shrink system prompt" : "Expand system prompt"}
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
          >
            {/* Corners-out while collapsed, corners-in once expanded — the control
                has to read as "minimize" when it will minimize. */}
            {expanded ? <Minimize2 aria-hidden className="h-3.5 w-3.5" /> : <Maximize2 aria-hidden className="h-3.5 w-3.5" />}
          </button>
          <span className="pointer-events-none absolute right-0 top-full z-50 mt-1.5 hidden whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-lg group-hover/exp:block">
            {expanded ? "Shrink" : "Expand"}
          </span>
        </span>
      </div>
    </div>
  );
}

/**
 * Header + optional Generate edit-bar + textarea. Shared by the inline section
 * and the expanded modal so both get identical behaviour.
 */
function SystemPromptPanel({
  value,
  onChange,
  expanded,
  onToggleExpand,
  onOpenComposer,
  isComposerOpen,
  onCloseComposer,
  textareaClassName,
  editorContainerClassName,
}: {
  value: string;
  onChange: (v: string) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenComposer?: () => void;
  isComposerOpen?: boolean;
  onCloseComposer?: () => void;
  textareaClassName: string;
  /** Sizing for the editor's wrapper, which is what the surrounding layout actually sees. */
  editorContainerClassName?: string;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [prevIsComposerOpen, setPrevIsComposerOpen] = useState(isComposerOpen);
  const [generateOpen, setGenerateOpen] = useState(isComposerOpen ?? false);
  const [editInstruction, setEditInstruction] = useState("");

  if (isComposerOpen !== prevIsComposerOpen) {
    setPrevIsComposerOpen(isComposerOpen);
    if (isComposerOpen) {
      setGenerateOpen(true);
    }
  }

  // Ctrl+I opens the same search the magnifier does, per the header's own hint.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "i" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const closeGenerate = () => {
    setGenerateOpen(false);
    setEditInstruction("");
    onCloseComposer?.();
  };

  const submitEdit = () => {
    const instruction = editInstruction.trim();
    if (!instruction) return;
    const enhancedPrompt = `${value.trim()}\n\n## Custom Behavioral Rule\n- ${instruction}`;
    onChange(enhancedPrompt);
    closeGenerate();
  };

  return (
    <>
      <div className="mb-2">
        <SystemPromptHeader
          expanded={expanded}
          onToggleExpand={onToggleExpand}
          onOpenComposer={() => {
            setGenerateOpen(true);
            onOpenComposer?.();
          }}
          searchOpen={searchOpen}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onOpenSearch={() => setSearchOpen(true)}
          onCloseSearch={() => {
            setSearchOpen(false);
            setSearchQuery("");
          }}
          generateOpen={generateOpen}
        />
      </div>

      {generateOpen ? (
        <div className="mb-2 flex flex-col gap-2">
          <input
            autoFocus
            value={editInstruction}
            onChange={(e) => setEditInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitEdit();
              if (e.key === "Escape") closeGenerate();
            }}
            placeholder="Describe how you'd like to edit the prompt"
            aria-label="Describe how you'd like to edit the prompt"
            className="h-10 w-full rounded-md border border-teal-500/60 bg-black px-3 text-sm text-white outline-none placeholder:text-white/40"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={closeGenerate}
              className="h-10 flex-1 cursor-pointer rounded-md border border-zinc-800 bg-neutral-900 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={submitEdit}
              disabled={!editInstruction.trim()}
              className="h-10 flex-[2] cursor-pointer rounded-md bg-teal-800 text-sm font-medium text-white transition-colors hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Submit Edit
            </button>
          </div>
        </div>
      ) : null}

      <VariableTemplateEditor
        value={value}
        onChange={onChange}
        ariaLabel="System prompt"
        className={textareaClassName}
        containerClassName={editorContainerClassName}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Files selector (dropdown, matching the live control)                */
/* ------------------------------------------------------------------ */

function FilesSelector({
  files,
  onAddFile,
}: {
  files: AcalysAssistant["files"];
  onAddFile: (file: { id: string; name: string; size: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Close on outside click / Escape, like a real dropdown.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const visible = files.filter((f) => f.name.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = visible.length > 0 && visible.every((f) => selected.has(f.id));

  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) visible.forEach((f) => next.delete(f.id));
      else visible.forEach((f) => next.add(f.id));
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files;
    if (!picked || picked.length === 0) return;
    Array.from(picked).forEach((file) =>
      onAddFile({
        id: crypto.randomUUID(),
        name: file.name,
        size: `${(file.size / 1024).toFixed(1)} KB`,
      }),
    );
    e.target.value = "";
  };

  return (
    <div ref={rootRef} className="relative">
      {open ? (
        <div className="absolute bottom-full left-0 right-0 z-50 mb-1.5 max-h-[320px] overflow-y-auto rounded-md border border-zinc-800 bg-black shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Image src={`${ICONS_BASE}/icon-48.svg`} alt="" aria-hidden width={14} height={14} className="h-3.5 w-3.5 shrink-0 opacity-60" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search..."
              aria-label="Search files"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <button
            type="button"
            onClick={toggleAll}
            className="flex w-full items-center gap-2 bg-zinc-900/60 px-3 py-2.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
          >
            <span
              className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                allSelected ? "border-teal-500 bg-teal-500 text-black" : "border-zinc-600",
              )}
            >
              {allSelected ? "✓" : ""}
            </span>
            (Select All)
          </button>

          {visible.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => toggleOne(f.id)}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
            >
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                  selected.has(f.id) ? "border-teal-500 bg-teal-500 text-black" : "border-zinc-600",
                )}
              >
                {selected.has(f.id) ? "✓" : ""}
              </span>
              <span className="truncate">{f.name}</span>
              <span className="ml-auto shrink-0 font-mono text-[11px] text-white/40">{f.size}</span>
            </button>
          ))}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex w-full items-center gap-2 border-t border-zinc-800 px-3 py-2.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-teal-500 text-[11px] font-bold text-black">
              +
            </span>
            Add a New File
          </button>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="flex h-10 w-full cursor-pointer items-center justify-between rounded-md border border-input bg-background px-3 text-sm text-foreground transition-colors hover:border-ring"
      >
        <span className={selected.size > 0 ? "text-foreground" : "text-muted-foreground"}>
          {selected.size > 0 ? `${selected.size} selected` : "Select Files"}
        </span>
        <ChevronDown aria-hidden className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>

      <input ref={fileInputRef} type="file" multiple onChange={handleUpload} className="hidden" />
    </div>
  );
}

/* ------------------------------------------------------------------ */

const PRESETS = [
  { id: "balanced", label: "Balanced" },
  { id: "high-intelligence", label: "High Intelligence" },
  { id: "ultra-fast", label: "Ultra Fast" },
  { id: "cost-saver", label: "Cost Saver" },
] as const;

export function AssistantMainTab({
  assistant,
  onUpdateModel,
  onSelectConfigSection,
  onOpenComposer,
  isComposerOpen,
  onCloseComposer,
  onAddFile,
}: AssistantMainTabProps) {
  const [selectedPreset, setSelectedPreset] = useState<string | null>("balanced");
  const [isPromptExpanded, setIsPromptExpanded] = useState(false);
  const [selectedCard, setSelectedCard] = useState<ConfigCardSection | null>(null);

  // Close the expanded prompt modal on Escape.
  useEffect(() => {
    if (!isPromptExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsPromptExpanded(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isPromptExpanded]);

  const selectCard = (section: ConfigCardSection) => {
    setSelectedCard(section);
    onSelectConfigSection(section);
    // Touching an individual provider takes the assistant off a named preset.
    setSelectedPreset(null);
  };

  return (
    <div className="mx-auto w-full max-w-[1280px]">
      {/* ---- Headline stats + model presets ---- */}
      <div className="mb-4 rounded-lg bg-zinc-900/40">
        <div className="grid grid-cols-1 gap-4 px-4 pb-3 pt-4 md:grid-cols-2 md:gap-6">
          <StatBlock
            label="Cost"
            ariaLabel="Cost info"
            value="~$0.09"
            unit="/min"
            unitSpaced
            segments={COST_SEGMENTS}
          />
          <StatBlock
            label="Latency"
            ariaLabel="Latency info"
            value="~1,530"
            unit="ms"
            segments={LATENCY_SEGMENTS}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          <InfoLabel ariaLabel="Model Presets info">Model Presets</InfoLabel>
          <div className="flex flex-wrap items-center gap-1">
            {PRESETS.map((preset) => {
              const isSelected = selectedPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setSelectedPreset(preset.id)}
                  aria-pressed={isSelected}
                  className={cn(
                    "flex h-7 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border px-2 py-0 text-center text-xs font-medium leading-4 transition-colors",
                    isSelected
                      ? "border-teal-400 bg-teal-400 text-neutral-950"
                      : "border-zinc-800 bg-neutral-900 text-white hover:bg-zinc-800",
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
            {/* Only shown once the config deviates from a named preset. */}
            {selectedPreset === null ? (
              <span className="block pl-1 text-xs font-medium italic leading-[18px] text-white">
                Customized
              </span>
            ) : null}
          </div>
        </div>

        {/* ---- Provider cards (1-up, 3-up from md) ---- */}
        <div className="grid grid-cols-[repeat(1,minmax(0px,1fr))] gap-x-3 gap-y-3 px-4 pb-4 md:grid-cols-[repeat(3,minmax(0px,1fr))]">
          <ConfigCard
            dotColor="bg-orange-500"
            label="TRANSCRIBER"
            title={assistant.transcriber.model}
            providerIcon={`${ICONS_BASE}/icon-51.svg`}
            providerText={`${assistant.transcriber.provider} · ${assistant.transcriber.language}`}
            metrics={[
              { label: "Latency", ariaLabel: "Transcriber latency info", value: "410ms" },
              { label: "Cost", ariaLabel: "Transcriber cost info", value: "$0.004/min" },
              { label: "Accuracy", ariaLabel: "Accuracy info", value: "1.8% WER" },
            ]}
            selected={selectedCard === "transcriber"}
            onSelect={() => selectCard("transcriber")}
            onEdit={() => selectCard("transcriber")}
          />
          <ConfigCard
            dotColor="bg-blue-500"
            label="MODEL"
            title={assistant.model.model}
            providerIcon={`${ICONS_BASE}/icon-52.svg`}
            providerText={assistant.model.provider}
            metrics={[
              { label: "Latency", ariaLabel: "Model latency info", value: "690ms" },
              { label: "Cost", ariaLabel: "Model cost info", value: "$0.02/min" },
              { label: "Intelligence", ariaLabel: "Intelligence info", value: "20" },
            ]}
            selected={selectedCard === "model"}
            onSelect={() => selectCard("model")}
            onEdit={() => selectCard("model")}
          />
          <ConfigCard
            dotColor="bg-fuchsia-600"
            label="VOICE"
            title={assistant.voice.name}
            titleBadge="v2"
            providerIcon={`${ICONS_BASE}/icon-53.svg`}
            providerText={assistant.voice.provider}
            metrics={[
              { label: "Latency", ariaLabel: "Voice latency info", value: "430ms" },
              { label: "Cost", ariaLabel: "Voice cost info", value: "$0.02/min" },
              { label: "Humanness", ariaLabel: "Humanness info", value: "92" },
            ]}
            selected={selectedCard === "voice"}
            onSelect={() => selectCard("voice")}
            onEdit={() => selectCard("voice")}
          />
        </div>
      </div>

      {/* ---- First Message ---- */}
      <div className="mb-4 rounded-lg bg-zinc-900/40 px-4 py-4">
        <div className="mb-2 flex flex-row items-center gap-0">
          <div className="min-w-0 flex-1">
            <label className="shrink-0 pl-1 text-sm font-medium text-white">First Message</label>
          </div>
          <div className="relative shrink-0">
            <select
              aria-label="Selected option label"
              value={assistant.model.firstMessageMode}
              onChange={(e) =>
                onUpdateModel({
                  firstMessageMode: e.target.value as AcalysAssistant["model"]["firstMessageMode"],
                })
              }
              className="h-9 cursor-pointer appearance-none rounded-md border border-zinc-800 bg-black py-2 pl-3 pr-9 text-sm leading-5 text-white outline-none focus-visible:border-teal-500"
            >
              <option value="assistant-speaks-first">Assistant speaks first</option>
              <option value="user-speaks-first">User speaks first</option>
              <option value="assistant-speaks-first-with-model-generated-message">
                Model-generated first message
              </option>
            </select>
            <Image
              src={`${ICONS_BASE}/icon-33.svg`}
              alt=""
              aria-hidden
              width={12}
              height={12}
              className="pointer-events-none absolute right-3 top-1/2 h-3 w-3 translate-y-[-50.0%]"
            />
          </div>
        </div>

        <VariableTemplateEditor
          value={assistant.model.firstMessage}
          onChange={(firstMessage) => onUpdateModel({ firstMessage })}
          ariaLabel="First message"
          className="min-h-[72px] w-full resize-none rounded-md border border-zinc-800 bg-black px-3 py-2 text-sm leading-5 text-white outline-none focus-visible:border-teal-500"
        />
      </div>

      {/* ---- System Prompt (inline) ---- */}
      <div className="mb-4 rounded-lg bg-zinc-900/40 px-4 py-4">
        <SystemPromptPanel
          value={assistant.model.systemPrompt}
          onChange={(v) => onUpdateModel({ systemPrompt: v })}
          expanded={false}
          onToggleExpand={() => setIsPromptExpanded(true)}
          onOpenComposer={onOpenComposer}
          isComposerOpen={isComposerOpen}
          onCloseComposer={onCloseComposer}
          textareaClassName="h-[260px] w-full resize-none rounded-md border border-zinc-800 bg-black px-3 py-2 text-sm leading-5 text-white outline-none focus-visible:border-teal-500"
        />
      </div>

      {/* ---- Files ---- */}
      <div className="mb-4 rounded-lg bg-zinc-900/40 px-4 py-4">
        <div className="mb-2 flex flex-row items-center gap-0">
          <div className="min-w-0 flex-1">
            <label className="shrink-0 pl-1 text-sm font-medium text-white">Files</label>
          </div>
          <span className="shrink-0 text-xs text-white/40">{assistant.files.length} attached</span>
        </div>
        <FilesSelector files={assistant.files} onAddFile={onAddFile} />
      </div>

      {/* ---- Expanded System Prompt modal ---- */}
      {isPromptExpanded ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="System Prompt"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 px-6 py-8"
          onClick={() => setIsPromptExpanded(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-full max-h-[900px] w-full max-w-[1600px] flex-col rounded-lg border border-zinc-800 bg-neutral-950 px-5 py-4 shadow-2xl"
          >
            <SystemPromptPanel
              value={assistant.model.systemPrompt}
              onChange={(v) => onUpdateModel({ systemPrompt: v })}
              expanded
              onToggleExpand={() => setIsPromptExpanded(false)}
              // `min-h-0` so the wrapper may shrink inside the flex column instead of being
              // forced to its content height and pushing the dialog's own bounds.
              editorContainerClassName="flex min-h-0 flex-1"
              textareaClassName="h-full w-full resize-none rounded-md border border-teal-500/60 bg-black px-3 py-2 text-sm leading-5 text-white outline-none"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
