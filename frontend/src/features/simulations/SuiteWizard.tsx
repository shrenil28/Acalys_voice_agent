"use client";

/**
 * The simulation-suite wizard, used by `/simulations/suites/new` and
 * `/simulations/suites/<id>`:
 *
 *   1. name the suite and pick the assistants or squads it runs against
 *   2. build its simulations — a scenario and a tester personality each, edited
 *      in the panel on the right
 *   3. review each simulation's success criteria, variables and tool mocks, then
 *      Save (it appears on the suites page) or Save & run (it also appears on the
 *      runs page)
 */

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronDown,
  ChevronUp,
  CirclePlus,
  Flag,
  Info,
  PanelLeft,
  Plus,
  Search,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown, useDismiss } from "../assistants/panel-primitives";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { LOG_SQUADS } from "../logs/logs-data";
import { useSimulationSuites } from "@/features/simulations/use-simulation-suites";
import { useStructuredOutputs } from "@/features/structured-outputs/use-structured-outputs";
import { CreateStructuredOutputDrawer } from "../assistants/tabs/AssistantAnalysisTab";
import {
  MOCKABLE_TOOLS,
  MODELS_BY_PROVIDER,
  MODEL_PROVIDERS,
  PERSONALITY_PRESETS,
  TRANSCRIBER_LANGUAGES,
  TRANSCRIBER_MODELS,
  TRANSCRIBER_PROVIDERS,
  VOICE_IDS,
  VOICE_PROVIDERS,
  createSimulation,
} from "./simulation-catalogue";
import {
  isSimulationComplete,
  type Simulation,
  type SimulationSuite,
  type StartsFirst,
  type SuiteMember,
} from "@/types/acalys-simulation";

const INPUT_CLASS =
  "h-10 w-full rounded-md border border-zinc-800 bg-black px-3 text-sm text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500";

const TEXTAREA_CLASS =
  "w-full rounded-md border border-zinc-800 bg-black px-3 py-2 text-sm leading-5 text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500";

const PANEL_MIN_WIDTH = 360;
const PANEL_MAX_WIDTH = 780;

function Field({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-sm font-medium text-white">{label}</div>
      {help ? <p className="mt-0.5 text-xs text-white/45">{help}</p> : null}
      <div className="mt-1.5">{children}</div>
    </div>
  );
}

function Toggle({ on, onChange, ariaLabel }: { on: boolean; onChange: (on: boolean) => void; ariaLabel: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={ariaLabel}
      onClick={() => onChange(!on)}
      className={cn(
        "relative h-5 w-9 shrink-0 cursor-pointer rounded-full border transition-colors",
        on ? "border-teal-500/60 bg-teal-500" : "border-zinc-700 bg-zinc-800",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all",
          on ? "left-[18px]" : "left-0.5",
        )}
      />
    </button>
  );
}

/** Two-option segmented control, used for "Who starts first?". */
function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: T[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="grid grid-cols-2 overflow-hidden rounded-md border border-zinc-800">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          onClick={() => onChange(option)}
          className={cn(
            "h-10 cursor-pointer text-sm transition-colors",
            option === value ? "bg-teal-500/15 font-medium text-teal-200" : "text-white/70 hover:bg-white/5",
          )}
        >
          {option}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Step 1 — name and targets                                          */

function memberOptions(): SuiteMember[] {
  return [
    ...METRICS_ASSISTANTS.map((a) => ({ id: a.id, name: a.name, kind: "assistant" as const })),
    ...LOG_SQUADS.map((s) => ({ id: s.id, name: s.name, kind: "squad" as const })),
  ];
}

function SuiteBasicsModal({
  name,
  members,
  onName,
  onToggleMember,
  onCancel,
  onNext,
}: {
  name: string;
  members: SuiteMember[];
  onName: (name: string) => void;
  onToggleMember: (member: SuiteMember) => void;
  onCancel: () => void;
  onNext: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const options = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return memberOptions().filter((option) => option.name.toLowerCase().includes(needle));
  }, [query]);

  return (
    <>
      <div aria-hidden onClick={onCancel} className="scrim-fade-in fixed inset-0 z-[80] bg-black/70" />
      <div
        role="dialog"
        aria-label="Create a new simulation suite"
        className="fixed left-1/2 top-1/2 z-[90] w-[520px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-zinc-800 bg-neutral-900 p-6 shadow-[0_32px_80px_-16px_rgba(0,0,0,0.9)]"
      >
        <h2 className="text-lg font-semibold">Create a new simulation suite</h2>

        <div className="mt-5 space-y-4">
          <Field label="Name">
            <input
              autoFocus
              value={name}
              onChange={(e) => onName(e.target.value)}
              placeholder="i.e. testing suite"
              aria-label="Name"
              className={INPUT_CLASS}
            />
          </Field>

          <div>
            <div className="text-sm font-medium text-white">Assistants or squads</div>
            {members.length > 0 ? (
              <div className="mb-2 mt-1.5 flex flex-wrap gap-2">
                {members.map((member) => (
                  <span
                    key={member.id}
                    className="flex items-center gap-1.5 rounded-md bg-teal-500/10 px-2 py-1 text-xs text-teal-200"
                  >
                    {member.name}
                    <button
                      type="button"
                      aria-label={`Remove ${member.name}`}
                      onClick={() => onToggleMember(member)}
                      className="cursor-pointer text-teal-200/70 transition-colors hover:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}

            <div ref={ref} className="relative mt-1.5">
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={open}
                onClick={() => setOpen((v) => !v)}
                className="flex h-10 w-full cursor-pointer items-center justify-between rounded-md border border-zinc-800 bg-black px-3 text-sm text-white/80 transition-colors hover:border-zinc-700"
              >
                Add assistants or squads
                <ChevronDown className={cn("h-4 w-4 text-white/50 transition-transform", open && "rotate-180")} />
              </button>

              {open ? (
                <div className="absolute left-0 right-0 top-full z-10 mt-1 overflow-hidden rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
                  <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
                    <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
                    <input
                      autoFocus
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search assistants or squads"
                      aria-label="Search assistants or squads"
                      className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
                    />
                  </div>
                  <div className="max-h-[280px] overflow-y-auto overscroll-contain py-1">
                    {options.length === 0 ? (
                      <p className="px-3 py-6 text-center text-sm text-white/50">No matches.</p>
                    ) : (
                      options.map((option) => {
                        const selected = members.some((m) => m.id === option.id);
                        const Icon = option.kind === "squad" ? Users : User;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => onToggleMember(option)}
                            className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                          >
                            <Icon className={cn("h-4 w-4 shrink-0", selected ? "text-teal-400" : "text-white/40")} />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium text-white">{option.name}</span>
                              <span className="block text-xs capitalize text-white/45">{option.kind}</span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="flex h-9 cursor-pointer items-center rounded-md border border-zinc-800 bg-neutral-900 px-4 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={name.trim() === "" || members.length === 0}
            className="flex h-9 cursor-pointer items-center rounded-md bg-teal-500 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-400 disabled:cursor-not-allowed disabled:bg-teal-700/50 disabled:text-white/50"
          >
            Next
          </button>
        </div>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Shared chrome                                                       */

function StepDots({ step }: { step: 2 | 3 }) {
  return (
    <span className="flex items-center gap-2 text-xs text-white/40">
      {([2, 3] as const).map((value) => (
        <span key={value} className="flex items-center gap-2">
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full transition-colors",
              value === step ? "bg-teal-400" : "bg-white/20",
            )}
          />
          <span className={value === step ? "text-white/70" : undefined}>
            {value === 2 ? "Simulations" : "Review"}
          </span>
        </span>
      ))}
    </span>
  );
}

function WizardHeader({
  name,
  members,
  step,
  onClose,
  onToggleRail,
}: {
  name: string;
  members: SuiteMember[];
  step: 2 | 3;
  onClose: () => void;
  onToggleRail?: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-4 border-b border-zinc-800/80 bg-neutral-900/60 px-5 py-3 backdrop-blur">
      <div className="flex min-w-0 items-start gap-3">
        {onToggleRail ? (
          <button
            type="button"
            aria-label="Toggle simulations rail"
            onClick={onToggleRail}
            className="mt-0.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-zinc-800 text-white/70 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
        ) : null}
        <div className="min-w-0">
          <h1 className="truncate font-semibold">{name || "Untitled suite"}</h1>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-white/45">
            <User className="h-3 w-3 shrink-0" />
            {members.map((member) => member.name).join(", ")}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-4">
        <StepDots step={step} />
        <button
          type="button"
          aria-label="Close wizard"
          onClick={onClose}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

/** One row in the simulation list. */
function SimulationCard({
  simulation,
  index,
  selected,
  showStatus,
  onSelect,
  onRemove,
}: {
  simulation: Simulation;
  index: number;
  selected: boolean;
  /** Step 3 flags simulations that can't run yet. */
  showStatus?: boolean;
  onSelect: () => void;
  onRemove?: () => void;
}) {
  const incomplete = !isSimulationComplete(simulation);

  return (
    <div
      onClick={onSelect}
      className={cn(
        "group relative cursor-pointer rounded-xl border px-4 py-3.5 transition-all",
        selected
          ? "border-teal-500/50 bg-teal-500/[0.06] shadow-[0_0_0_1px_rgba(20,184,166,0.15)]"
          : "border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900/70",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold",
              selected ? "bg-teal-500/20 text-teal-200" : "bg-white/5 text-white/50",
            )}
          >
            {index + 1}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-white">
              {simulation.scenarioName || "Untitled scenario"}
            </p>
            <p className="mt-1 truncate text-xs text-white/45">
              {simulation.personality.name}
              {simulation.intent ? <span className="mx-2 text-white/25">·</span> : null}
              {simulation.intent ? <span className="text-white/40">{simulation.intent}</span> : null}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {showStatus && incomplete ? (
            <span
              title="This simulation still needs a scenario name and intent"
              className="h-2 w-2 rounded-full bg-rose-500"
            />
          ) : null}
          {onRemove ? (
            <button
              type="button"
              aria-label={`Remove simulation ${index + 1}`}
              onClick={(event) => {
                event.stopPropagation();
                onRemove();
              }}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Right-hand editor panel shell, resizable from its left edge. */
function SidePanel({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const [width, setWidth] = useState(520);
  const [dragging, setDragging] = useState(false);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(true);
    const onMove = (moveEvent: PointerEvent) =>
      setWidth(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, window.innerWidth - moveEvent.clientX)));
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div
      style={{ width }}
      className={cn(
        "relative flex shrink-0 flex-col overflow-hidden border-l border-zinc-800 bg-neutral-900",
        dragging && "select-none",
      )}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        onPointerDown={startResize}
        className="absolute left-0 top-0 z-20 h-full w-2 cursor-col-resize"
      >
        <div
          className={cn(
            "absolute left-0 top-1/2 h-16 w-1 -translate-y-1/2 rounded-r-md transition-colors",
            dragging ? "bg-white/35" : "bg-zinc-800",
          )}
        />
      </div>

      <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/80 px-5 py-3">
        <h2 className="text-sm font-semibold tracking-wide text-white/90">{title}</h2>
        <button
          type="button"
          aria-label="Close panel"
          onClick={onClose}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-auto p-5">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Step 2 — scenario + personality                                     */

function ScenarioTab({
  simulation,
  onChange,
}: {
  simulation: Simulation;
  onChange: (change: Partial<Simulation>) => void;
}) {
  return (
    <div className="space-y-4">
      <Field label="Scenario name">
        <input
          value={simulation.scenarioName}
          onChange={(e) => onChange({ scenarioName: e.target.value })}
          placeholder="Add scenario name"
          aria-label="Scenario name"
          className={INPUT_CLASS}
        />
      </Field>

      <Field label="Intent" help="Tell the AI tester what to accomplish in this scenario.">
        <textarea
          value={simulation.intent}
          onChange={(e) => onChange({ intent: e.target.value })}
          rows={9}
          placeholder="Describe the AI tester's goals in this scenario"
          aria-label="Intent"
          className={cn(TEXTAREA_CLASS, "resize-y")}
        />
      </Field>
    </div>
  );
}

function PersonalityTab({
  simulation,
  onChange,
}: {
  simulation: Simulation;
  onChange: (change: Partial<Simulation>) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const personality = simulation.personality;
  const editPersonality = (change: Partial<Simulation["personality"]>) =>
    onChange({ personality: { ...personality, ...change } });

  return (
    <div className="space-y-4">
      <Field label="Personality name">
        <Dropdown
          ariaLabel="Personality name"
          value={personality.name}
          options={PERSONALITY_PRESETS.map((preset) => ({ value: preset.name, label: preset.name }))}
          onChange={(name) => {
            const preset = PERSONALITY_PRESETS.find((p) => p.name === name);
            editPersonality({ name, behavior: preset?.behavior ?? personality.behavior });
          }}
        />
      </Field>

      <Field label="Behavior" help="Describe how the AI tester behaves.">
        <textarea
          value={personality.behavior}
          onChange={(e) => editPersonality({ behavior: e.target.value })}
          rows={10}
          aria-label="Behavior"
          className={cn(TEXTAREA_CLASS, "resize-y")}
        />
        <p className="mt-1.5 flex items-start gap-1.5 text-xs text-white/40">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          Changes made to this personality will impact any simulation using it.
        </p>
      </Field>

      <Field label="Who starts first?">
        <Segmented<StartsFirst>
          value={personality.startsFirst}
          options={["AI tester", "Assistant or squad"]}
          onChange={(startsFirst) => editPersonality({ startsFirst })}
        />
      </Field>

      <div className="border-t border-zinc-800 pt-4">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full cursor-pointer items-center justify-between text-left"
        >
          <span className="font-semibold">Advanced settings</span>
          {advancedOpen ? (
            <ChevronUp className="h-4 w-4 text-white/60" />
          ) : (
            <ChevronDown className="h-4 w-4 text-white/60" />
          )}
        </button>

        {advancedOpen ? (
          <div className="mt-4 space-y-5">
            <section>
              <h3 className="text-sm font-semibold text-white">Model</h3>
              <p className="mt-0.5 text-xs text-white/45">
                Controls how the AI tester reasons. Use any provider and model you have access to.
              </p>
              <div className="mt-2 space-y-3">
                <Field label="Provider">
                  <Dropdown
                    ariaLabel="Model provider"
                    value={personality.modelProvider}
                    options={MODEL_PROVIDERS.map((p) => ({ value: p, label: p }))}
                    onChange={(modelProvider) =>
                      editPersonality({
                        modelProvider,
                        model: (MODELS_BY_PROVIDER[modelProvider] ?? MODELS_BY_PROVIDER.OpenAI)[0],
                      })
                    }
                  />
                </Field>
                <Field label="Model">
                  <Dropdown
                    ariaLabel="Model"
                    value={personality.model}
                    options={(MODELS_BY_PROVIDER[personality.modelProvider] ?? []).map((m) => ({
                      value: m,
                      label: m,
                    }))}
                    onChange={(model) => editPersonality({ model })}
                  />
                </Field>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-white">Transcriber</h3>
              <p className="mt-0.5 text-xs text-white/45">
                Optional. Override the default speech-to-text provider for the AI tester.
              </p>
              <div className="mt-2 space-y-3">
                <Field label="Provider">
                  <Dropdown
                    ariaLabel="Transcriber provider"
                    value={personality.transcriberProvider}
                    options={TRANSCRIBER_PROVIDERS.map((p) => ({ value: p, label: p }))}
                    onChange={(transcriberProvider) =>
                      editPersonality({
                        transcriberProvider,
                        // The assistant's own transcriber has no options to set.
                        transcriberLanguage:
                          transcriberProvider === "Use assistant default" ? "" : personality.transcriberLanguage,
                        transcriberModel:
                          transcriberProvider === "Use assistant default" ? "" : personality.transcriberModel,
                      })
                    }
                  />
                </Field>
                <Field label="Language">
                  <Dropdown
                    ariaLabel="Transcriber language"
                    value={personality.transcriberLanguage}
                    placeholder="Select language"
                    options={TRANSCRIBER_LANGUAGES.map((l) => ({ value: l, label: l }))}
                    onChange={(transcriberLanguage) => editPersonality({ transcriberLanguage })}
                    emptyText="Choose a provider first."
                  />
                </Field>
                <Field label="Model">
                  <Dropdown
                    ariaLabel="Transcriber model"
                    value={personality.transcriberModel}
                    placeholder="Select model"
                    options={TRANSCRIBER_MODELS.map((m) => ({ value: m, label: m }))}
                    onChange={(transcriberModel) => editPersonality({ transcriberModel })}
                    emptyText="Choose a provider first."
                  />
                </Field>
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-white">Voice</h3>
              <p className="mt-0.5 text-xs text-white/45">
                Determines how the AI tester sounds. Pick from your configured voice provider or paste a custom
                voice ID.
              </p>
              <div className="mt-2 space-y-3">
                <Field label="Provider">
                  <Dropdown
                    ariaLabel="Voice provider"
                    value={personality.voiceProvider}
                    options={VOICE_PROVIDERS.map((p) => ({ value: p, label: p }))}
                    onChange={(voiceProvider) =>
                      editPersonality({ voiceProvider, voiceId: (VOICE_IDS[voiceProvider] ?? [""])[0] })
                    }
                  />
                </Field>
                <Field label="Voice ID">
                  <Dropdown
                    ariaLabel="Voice ID"
                    value={personality.voiceId}
                    options={(VOICE_IDS[personality.voiceProvider] ?? []).map((v) => ({ value: v, label: v }))}
                    onChange={(voiceId) => editPersonality({ voiceId })}
                  />
                </Field>
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Step 3 — review                                                     */

type ReviewTab = "Success criteria" | "Variables" | "Tool mocks & webhooks";

function ReviewPanes({
  simulation,
  index,
  onChange,
}: {
  simulation: Simulation;
  index: number;
  onChange: (change: Partial<Simulation>) => void;
}) {
  const [tab, setTab] = useState<ReviewTab>("Success criteria");
  const [variableName, setVariableName] = useState("");
  const [variableValue, setVariableValue] = useState("");
  /** The structured-output drawer opens over this pane rather than navigating. */
  const [creatingOutput, setCreatingOutput] = useState(false);
  const { outputs, createOutput } = useStructuredOutputs();

  /* Only outputs that resolve to a single comparable value — or an object of
   * them — can be asserted on, which is what the live copy means by
   * "a primitive type or object fields". */
  const evaluable = outputs.filter((output) => output.schema.type !== "array");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-zinc-800/80 px-8 pt-7">
        <div className="mx-auto max-w-3xl">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/5 text-xs font-semibold text-white/70">
              {index + 1}
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-lg font-semibold">
                {simulation.scenarioName || "Untitled scenario"}
              </h2>
              <p className="mt-0.5 truncate text-sm text-white/45">
                {simulation.personality.name}
                <span className="mx-2 text-white/25">·</span>
                {simulation.personality.startsFirst} starts
              </p>
            </div>
          </div>

          <div className="mt-5 flex gap-6">
            {(["Success criteria", "Variables", "Tool mocks & webhooks"] as ReviewTab[]).map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => setTab(name)}
                className={cn(
                  "-mb-px cursor-pointer border-b-2 pb-3 text-sm transition-colors",
                  tab === name
                    ? "border-teal-400 font-medium text-white"
                    : "border-transparent text-white/55 hover:text-white",
                )}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-8 py-7">
        <div className="mx-auto max-w-3xl">
        {tab === "Success criteria" ? (
          <>
            <div className="flex items-start justify-between gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-5">
              <div>
                <h3 className="font-semibold">Success criteria</h3>
                <p className="mt-1 max-w-md text-sm leading-6 text-white/45">
                  Define the structured outputs and expected values that determine whether this simulation
                  succeeds.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreatingOutput(true)}
                className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 text-sm text-white/85 transition-colors hover:border-zinc-700 hover:bg-zinc-800 hover:text-white"
              >
                <Plus className="h-4 w-4" />
                Create structured output
              </button>
            </div>

            {/* The pane stays as the live page has it: the criteria box only lists
                outputs once an evaluable structured output exists. */}
            <div className="mt-4 flex flex-col items-center rounded-xl border border-dashed border-zinc-800/80 px-6 py-12 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/5">
                <Flag className="h-5 w-5 text-white/40" />
              </span>
              <p className="mt-4 text-sm font-medium text-white/80">
                {evaluable.length === 0
                  ? "No evaluable structured outputs available."
                  : `${evaluable.length} structured output${evaluable.length === 1 ? "" : "s"} available.`}
              </p>
              <p className="mt-1 max-w-sm text-sm leading-6 text-white/40">
                {evaluable.length === 0
                  ? "Create a structured output with a primitive type or object fields first."
                  : "Attach one to this simulation from the Structured Outputs page."}
              </p>
            </div>
          </>
        ) : null}

        {tab === "Variables" ? (
          <>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-5">
            <h3 className="font-semibold">Variables</h3>
            <p className="mt-1 text-sm text-white/45">Add variables to your simulation.</p>
            <div className="mt-3 flex items-center gap-2">
              <input
                value={variableName}
                onChange={(e) => setVariableName(e.target.value)}
                placeholder="Name"
                aria-label="Variable name"
                className={INPUT_CLASS}
              />
              <input
                value={variableValue}
                onChange={(e) => setVariableValue(e.target.value)}
                placeholder="Value"
                aria-label="Variable value"
                className={INPUT_CLASS}
              />
              <button
                type="button"
                aria-label="Add variable"
                disabled={variableName.trim() === ""}
                onClick={() => {
                  onChange({
                    variables: [
                      ...simulation.variables,
                      { id: crypto.randomUUID(), name: variableName.trim(), value: variableValue },
                    ],
                  });
                  setVariableName("");
                  setVariableValue("");
                }}
                className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md bg-teal-500/20 text-teal-300 transition-colors hover:bg-teal-500/30 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            {simulation.variables.length > 0 ? (
              <ul className="mt-4 space-y-2">
                {simulation.variables.map((variable) => (
                  <li
                    key={variable.id}
                    className="flex items-center gap-3 rounded-md border border-zinc-800 bg-black/30 px-3 py-2"
                  >
                    <span className="font-mono text-xs text-teal-300">{`{{${variable.name}}}`}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-white/70">
                      {variable.value || "—"}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${variable.name}`}
                      onClick={() =>
                        onChange({ variables: simulation.variables.filter((v) => v.id !== variable.id) })
                      }
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            </div>
          </>
        ) : null}

        {tab === "Success criteria" && creatingOutput ? (
          <CreateStructuredOutputDrawer
            assistants={METRICS_ASSISTANTS}
            onSave={(draft) => createOutput(draft)}
            onClose={() => setCreatingOutput(false)}
          />
        ) : null}

        {tab === "Tool mocks & webhooks" ? (
          <>
            <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-5">
              <h3 className="font-semibold">Tool mocks</h3>
              <p className="mt-1 text-sm leading-6 text-white/45">
                Define deterministic tool outputs for this scenario. Mocks apply only to the assistant or squad
                being tested during simulations.
              </p>

              <div className="mt-3 space-y-3">
                {simulation.toolMocks.map((mock) => (
                  <div key={mock.id}>
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <Dropdown
                          ariaLabel="Select tool mock"
                          value={mock.tool}
                          placeholder="Select tool mock"
                          options={MOCKABLE_TOOLS.map((tool) => ({ value: tool, label: tool }))}
                          onChange={(tool) =>
                            onChange({
                              toolMocks: simulation.toolMocks.map((m) =>
                                m.id === mock.id ? { ...m, tool } : m,
                              ),
                            })
                          }
                        />
                      </div>
                      <span className="flex shrink-0 items-center gap-2">
                        <Toggle
                          ariaLabel={`Enable ${mock.tool || "tool mock"}`}
                          on={mock.enabled}
                          onChange={(enabled) =>
                            onChange({
                              toolMocks: simulation.toolMocks.map((m) =>
                                m.id === mock.id ? { ...m, enabled } : m,
                              ),
                            })
                          }
                        />
                        <span className="text-sm text-white/70">{mock.enabled ? "Enabled" : "Disabled"}</span>
                        <button
                          type="button"
                          aria-label="Remove tool mock"
                          onClick={() =>
                            onChange({ toolMocks: simulation.toolMocks.filter((m) => m.id !== mock.id) })
                          }
                          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </div>
                    <textarea
                      value={mock.result}
                      onChange={(e) =>
                        onChange({
                          toolMocks: simulation.toolMocks.map((m) =>
                            m.id === mock.id ? { ...m, result: e.target.value } : m,
                          ),
                        })
                      }
                      rows={3}
                      placeholder="Mock result string returned to the assistant"
                      aria-label="Mock result"
                      className={cn(TEXTAREA_CLASS, "mt-2 resize-y font-mono", !mock.enabled && "opacity-50")}
                    />
                  </div>
                ))}

                <button
                  type="button"
                  onClick={() =>
                    onChange({
                      toolMocks: [
                        ...simulation.toolMocks,
                        { id: crypto.randomUUID(), tool: "", result: "", enabled: true },
                      ],
                    })
                  }
                  className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
                >
                  <CirclePlus className="h-4 w-4" />
                  Add
                </button>
              </div>
            </section>

            <section className="mt-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-5">
              <h3 className="font-semibold">Webhooks</h3>
              <p className="mt-1 text-sm text-white/45">Turn start and end notifications on or off.</p>

              <div className="mt-4 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm font-medium text-white">Simulation start</p>
                    <p className="mt-0.5 text-xs text-white/45">Send a webhook when the simulation run item starts.</p>
                  </div>
                  <Toggle
                    ariaLabel="Webhook on simulation start"
                    on={simulation.webhookOnStart}
                    onChange={(webhookOnStart) => onChange({ webhookOnStart })}
                  />
                </div>
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm font-medium text-white">Simulation end</p>
                    <p className="mt-0.5 text-xs text-white/45">Send a webhook when the simulation run item ends.</p>
                  </div>
                  <Toggle
                    ariaLabel="Webhook on simulation end"
                    on={simulation.webhookOnEnd}
                    onChange={(webhookOnEnd) => onChange({ webhookOnEnd })}
                  />
                </div>
              </div>
            </section>
          </>
        ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

export function SuiteWizard({ suite }: { suite?: SimulationSuite }) {
  const router = useRouter();
  const { saveSuite, runSuite } = useSimulationSuites();

  /* An existing suite opens on the simulations step; a new one starts with the
   * name/targets modal. */
  const [step, setStep] = useState<1 | 2 | 3>(suite ? 2 : 1);
  const [name, setName] = useState(suite?.name ?? "");
  const [members, setMembers] = useState<SuiteMember[]>(suite?.members ?? []);
  const [simulations, setSimulations] = useState<Simulation[]>(
    suite?.simulations.length ? suite.simulations : [createSimulation()],
  );
  const [selectedId, setSelectedId] = useState<string>(
    (suite?.simulations[0] ?? simulations[0]).id,
  );
  const [panelOpen, setPanelOpen] = useState(true);
  const [railOpen, setRailOpen] = useState(true);
  const [panelTab, setPanelTab] = useState<"Scenario" | "Personality">("Scenario");

  const selected = simulations.find((simulation) => simulation.id === selectedId) ?? simulations[0];
  const selectedIndex = simulations.findIndex((simulation) => simulation.id === selected?.id);
  const runnable = simulations.length > 0 && simulations.every(isSimulationComplete);

  const editSimulation = (id: string, change: Partial<Simulation>) =>
    setSimulations((prev) =>
      prev.map((simulation) => (simulation.id === id ? { ...simulation, ...change } : simulation)),
    );

  const close = () => router.push("/simulations/suites");

  const save = (andRun: boolean) => {
    if (!runnable) return;
    const saved = saveSuite({ id: suite?.id, name, members, simulations });
    if (andRun) {
      runSuite(saved);
      router.push("/simulations/runs");
      return;
    }
    router.push(`/simulations/suites?suite=${saved.id}`);
  };

  if (step === 1) {
    return (
      <div className="h-full w-full bg-neutral-900">
        <SuiteBasicsModal
          name={name}
          members={members}
          onName={setName}
          onToggleMember={(member) =>
            setMembers((prev) =>
              prev.some((m) => m.id === member.id) ? prev.filter((m) => m.id !== member.id) : [...prev, member],
            )
          }
          onCancel={close}
          onNext={() => setStep(2)}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <WizardHeader
        name={name}
        members={members}
        step={step === 3 ? 3 : 2}
        onClose={close}
        onToggleRail={step === 3 ? () => setRailOpen((v) => !v) : undefined}
      />

      <div className="flex min-h-0 flex-1">
        {step === 2 ? (
          <>
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-4 px-6 pb-3 pt-6">
                <div>
                  <h2 className="text-base font-semibold">Simulations</h2>
                  <p className="mt-0.5 text-sm text-white/45">
                    Modify or add new simulations to this suite.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const simulation = createSimulation();
                    setSimulations((prev) => [...prev, simulation]);
                    setSelectedId(simulation.id);
                    setPanelOpen(true);
                    setPanelTab("Scenario");
                  }}
                  className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 text-sm font-medium text-white transition-colors hover:border-zinc-700 hover:bg-zinc-800"
                >
                  <Plus className="h-4 w-4" />
                  Add simulation
                </button>
              </div>

              <div className="mx-auto w-full max-w-3xl flex-1 space-y-2.5 overflow-auto px-6 pb-8">
                {simulations.map((simulation, index) => (
                  <SimulationCard
                    key={simulation.id}
                    simulation={simulation}
                    index={index}
                    selected={simulation.id === selected?.id}
                    onSelect={() => {
                      setSelectedId(simulation.id);
                      setPanelOpen(true);
                    }}
                    onRemove={
                      simulations.length > 1
                        ? () => {
                            setSimulations((prev) => prev.filter((s) => s.id !== simulation.id));
                            if (simulation.id === selectedId) {
                              const next = simulations.find((s) => s.id !== simulation.id);
                              if (next) setSelectedId(next.id);
                            }
                          }
                        : undefined
                    }
                  />
                ))}
              </div>
            </div>

            {panelOpen && selected ? (
              <SidePanel title={`Edit simulation ${selectedIndex + 1}`} onClose={() => setPanelOpen(false)}>
                <div className="mb-4 flex gap-6 border-b border-zinc-800">
                  {(["Scenario", "Personality"] as const).map((name) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => setPanelTab(name)}
                      className={cn(
                        "-mb-px cursor-pointer border-b-2 pb-2.5 text-sm transition-colors",
                        panelTab === name
                          ? "border-teal-400 font-medium text-white"
                          : "border-transparent text-white/60 hover:text-white",
                      )}
                    >
                      {name}
                    </button>
                  ))}
                </div>

                {panelTab === "Scenario" ? (
                  <ScenarioTab
                    simulation={selected}
                    onChange={(change) => editSimulation(selected.id, change)}
                  />
                ) : (
                  <PersonalityTab
                    simulation={selected}
                    onChange={(change) => editSimulation(selected.id, change)}
                  />
                )}
              </SidePanel>
            ) : null}
          </>
        ) : (
          <>
            {railOpen ? (
              <div className="flex w-[340px] shrink-0 flex-col overflow-hidden border-r border-zinc-800/80 bg-neutral-900/40">
                {/* A quiet section label, so the cards below carry the emphasis. */}
                <div className="shrink-0 px-4 pb-3 pt-5">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[11px] font-medium uppercase tracking-[0.08em] text-white/40">
                      Simulations
                    </h2>
                    <span className="rounded bg-white/5 px-1.5 text-[11px] font-medium text-white/50">
                      {simulations.length}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-white/35">
                    Review success criteria, tool mocks, variables, and webhooks.
                  </p>
                </div>
                <div className="flex-1 space-y-1 overflow-auto px-2 pb-4">
                  {simulations.map((simulation, index) => (
                    <div
                      key={simulation.id}
                      onClick={() => setSelectedId(simulation.id)}
                      className={cn(
                        "relative cursor-pointer rounded-lg py-2.5 pl-4 pr-3 transition-colors",
                        simulation.id === selected?.id ? "bg-white/[0.05]" : "hover:bg-white/[0.03]",
                      )}
                    >
                      {/* A thin accent bar marks the open simulation. */}
                      {simulation.id === selected?.id ? (
                        <span className="absolute left-0 top-2.5 h-[calc(100%-20px)] w-[2px] rounded-full bg-teal-400" />
                      ) : null}
                      <div className="flex items-start justify-between gap-2">
                        <p
                          className={cn(
                            "min-w-0 truncate text-sm",
                            simulation.id === selected?.id ? "font-medium text-white" : "text-white/85",
                          )}
                        >
                          {simulation.scenarioName || "Untitled scenario"}
                        </p>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-white/35">
                        {index + 1} · {simulation.personality.name}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {selected ? (
              <ReviewPanes
                simulation={selected}
                index={selectedIndex}
                onChange={(change) => editSimulation(selected.id, change)}
              />
            ) : null}
          </>
        )}
      </div>

      {/* Wizard footer */}
      <div className="flex shrink-0 items-center justify-between border-t border-zinc-800/80 bg-neutral-900/60 px-5 py-3 backdrop-blur">
        <button
          type="button"
          onClick={() => (step === 3 ? setStep(2) : setStep(1))}
          className="flex h-9 cursor-pointer items-center rounded-lg px-3 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white"
        >
          Back
        </button>

        {step === 2 ? (
          <button
            type="button"
            onClick={() => setStep(3)}
            className="flex h-9 cursor-pointer items-center rounded-lg bg-teal-500 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-400"
          >
            Next
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => save(false)}
              disabled={!runnable}
              title={runnable ? undefined : "Every simulation needs a scenario name and intent"}
              className="flex h-9 cursor-pointer items-center rounded-lg border border-zinc-800 px-4 text-sm text-white transition-colors hover:border-zinc-700 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => save(true)}
              disabled={!runnable}
              title={runnable ? undefined : "Every simulation needs a scenario name and intent"}
              className="flex h-9 cursor-pointer items-center rounded-lg bg-teal-500 px-5 text-sm font-medium text-white shadow-[0_8px_24px_-12px_rgba(20,184,166,0.9)] transition-colors hover:bg-teal-400 disabled:cursor-not-allowed disabled:bg-teal-700/50 disabled:text-white/50 disabled:shadow-none"
            >
              Save &amp; run
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
