"use client";

import { useState } from "react";
import { ChevronDown, Database, PhoneForwarded, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import { MultiSelect } from "@/components/dashboard/MultiSelect";
import { useSelectableFiles } from "@/features/files/use-selectable-files";
import { INITIAL_ASSISTANTS } from "@/features/assistants/use-assistants";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { ParametersCard } from "./ToolExecutionSections";
import { TextArea, TextInput } from "./tool-form";
import {
  CONTEXT_PLANS,
  HANDOFF_DESTINATION_TYPES,
  KNOWLEDGE_BASE_MODELS,
  createHandoffDestination,
  createKnowledgeBase,
  type AcalysTool,
  type ContextPlan,
  type HandoffDestination,
  type HandoffDestinationType,
  type KnowledgeBase,
} from "@/types/acalys-tool";

const DESCRIPTION_LIMIT = 999;

export function HandoffSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const destinations = tool.handoff.destinations;
  const setDestinations = (next: HandoffDestination[]) => onChange({ handoff: { destinations: next } });
  // Keyed so a row survives the server replacing a new destination's id on autosave.
  const destinationKeys = useStableRowKeys(destinations);

  return (
    <>
      <ParametersCard tool={tool} onChange={onChange} />

      <ToolCard
        title="Handoff Destinations"
        description="Configure assistant destinations for handoffs"
        count={destinations.length}
        action={
          <button
            type="button"
            onClick={() => setDestinations([...destinations, createHandoffDestination()])}
            className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Destination
          </button>
        }
      >
        {destinations.length === 0 ? (
          <div className="rounded-lg border border-zinc-800 py-10 text-center">
            <PhoneForwarded className="mx-auto h-7 w-7 text-white/25" />
            <p className="mt-3 text-sm font-semibold text-white">No destinations configured</p>
            <p className="mt-1 text-xs text-white/40">
              Click &quot;Add Destination&quot; to add a transfer destination.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {destinations.map((destination, index) => (
              <HandoffDestinationEditor
                key={destinationKeys[index]}
                destination={destination}
                onChange={(updates) =>
                  setDestinations(
                    destinations.map((d) =>
                      d.id === destination.id ? { ...d, ...updates } : d,
                    ),
                  )
                }
                onDelete={() => setDestinations(destinations.filter((d) => d.id !== destination.id))}
              />
            ))}
          </div>
        )}
      </ToolCard>
    </>
  );
}

function HandoffDestinationEditor({
  destination,
  onChange,
  onDelete,
}: {
  destination: HandoffDestination;
  onChange: (updates: Partial<HandoffDestination>) => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(true);
  const title = HANDOFF_DESTINATION_TYPES.find((t) => t.value === destination.type)?.label ?? "";

  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900">
      <div className="flex items-center justify-between px-4 py-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex cursor-pointer items-center gap-2 text-sm font-medium text-white"
        >
          <ChevronDown
            className={cn("h-4 w-4 text-white/50 transition-transform", !open && "-rotate-90")}
          />
          {title}
        </button>
        <button
          type="button"
          aria-label={`Delete ${title} destination`}
          onClick={onDelete}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {open ? (
        <div className="space-y-4 px-4 pb-4">
          <div>
            <p className="mb-1.5 text-sm font-medium text-white">Destination Type</p>
            <div className="max-w-md">
              <Dropdown
                value={destination.type}
                options={HANDOFF_DESTINATION_TYPES}
                onChange={(v) => onChange({ type: v as HandoffDestinationType })}
                ariaLabel="Destination type"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <p className="mb-1.5 text-sm font-medium text-white">
                Assistant Name (for squad members)
              </p>
              <TextInput
                value={destination.assistantName}
                onChange={(v) => onChange({ assistantName: v })}
                placeholder="Enter name for squad assistant"
                ariaLabel="Assistant name"
              />
            </div>
            <div>
              <p className="mb-1.5 text-sm font-medium text-white">
                Assistant (from saved assistants)
              </p>
              <Dropdown
                value={destination.assistantId}
                options={INITIAL_ASSISTANTS.map((a) => ({ value: a.id, label: a.name }))}
                onChange={(v) => onChange({ assistantId: v })}
                ariaLabel="Assistant"
                placeholder="Select an assistant"
              />
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-sm font-medium text-white">Context Engineering Plan</p>
            <div className="max-w-md">
              <Dropdown
                value={destination.contextPlan}
                options={CONTEXT_PLANS}
                onChange={(v) => onChange({ contextPlan: v as ContextPlan })}
                ariaLabel="Context engineering plan"
              />
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-sm font-medium text-white">Description</p>
            <TextArea
              value={destination.description}
              onChange={(v) => onChange({ description: v })}
              placeholder="Enter details to help AI decide when to handoff to this assistant"
              ariaLabel="Handoff description"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function QuerySections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const bases = tool.query.knowledgeBases;
  const setBases = (next: KnowledgeBase[]) => onChange({ query: { knowledgeBases: next } });
  // Keyed so an open file picker survives the server replacing a new knowledge base's id on autosave.
  const baseKeys = useStableRowKeys(bases);

  return (
    <ToolCard
      title="Knowledge Bases"
      description="Configure knowledge bases for your query tool"
      count={bases.length}
    >
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => setBases([...bases, createKnowledgeBase()])}
          className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-4 w-4" />
          Add Knowledge Base
        </button>

        {bases.length === 0 ? (
          <div className="rounded-lg border border-zinc-800 py-12 text-center">
            <Database className="mx-auto h-8 w-8 text-white/20" />
            <p className="mt-3 text-sm font-semibold text-white">No knowledge bases configured</p>
            <p className="mt-1 text-xs text-white/40">
              Click &quot;Add Knowledge Base&quot; to add one.
            </p>
          </div>
        ) : (
          bases.map((base, index) => (
            <KnowledgeBaseEditor
              key={baseKeys[index]}
              base={base}
              index={index}
              onChange={(updates) =>
                setBases(bases.map((b) => (b.id === base.id ? { ...b, ...updates } : b)))
              }
              onDelete={() => setBases(bases.filter((b) => b.id !== base.id))}
            />
          ))
        )}
      </div>
    </ToolCard>
  );
}

function KnowledgeBaseEditor({
  base,
  index,
  onChange,
  onDelete,
}: {
  base: KnowledgeBase;
  index: number;
  onChange: (updates: Partial<KnowledgeBase>) => void;
  onDelete: () => void;
}) {
  // Both fields are required, and the dashboard flags them straight away.
  const descriptionMissing = base.description.trim() === "";
  const filesMissing = base.fileIds.length === 0;

  return (
    <div className="space-y-4 rounded-lg border border-zinc-800 bg-neutral-900 p-4">
      <div className="flex items-start justify-between">
        <h3 className="text-sm font-semibold text-white">Knowledge Base #{index + 1}</h3>
        <button
          type="button"
          aria-label={`Delete knowledge base ${index + 1}`}
          onClick={onDelete}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      <div>
        <p className="text-sm font-medium text-white">Name</p>
        <p className="mb-2 mt-1 text-xs text-white/40">
          Must start with a letter and contain only letters, numbers, and underscores.
        </p>
        <TextInput
          value={base.name}
          onChange={(v) => onChange({ name: v })}
          placeholder="new_knowledge_base"
          ariaLabel="Knowledge base name"
        />
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <p className="text-sm font-medium text-white">Description</p>
          <span className="font-mono text-[11px] text-white/30">
            {base.description.length}/{DESCRIPTION_LIMIT}
          </span>
        </div>
        <textarea
          rows={3}
          maxLength={DESCRIPTION_LIMIT}
          value={base.description}
          onChange={(e) => onChange({ description: e.target.value })}
          placeholder="Describe when this knowledge base should be used"
          aria-label="Knowledge base description"
          aria-invalid={descriptionMissing}
          className={cn(
            "w-full resize-y rounded-md border bg-zinc-900 px-3 py-2 text-sm leading-6 text-white outline-none transition-colors placeholder:text-white/40",
            descriptionMissing ? "border-red-500/70" : "border-zinc-800 focus:border-teal-500/60",
          )}
        />
        {descriptionMissing ? <FieldError>Description is required</FieldError> : null}
      </div>

      <div>
        <p className="text-sm font-medium text-white">Model</p>
        <p className="mb-2 mt-1 text-xs text-white/40">
          The Google Gemini model used for this knowledge base.
        </p>
        <Dropdown
          value={base.model}
          options={KNOWLEDGE_BASE_MODELS.map((m) => ({ value: m, label: m }))}
          onChange={(v) => onChange({ model: v })}
          ariaLabel="Knowledge base model"
        />
      </div>

      <div>
        <p className="text-sm font-medium text-white">Files</p>
        <p className="mb-2 mt-1 text-xs text-white/40">
          Select one or more files from your uploaded documents
        </p>
        <KnowledgeBaseFilesPicker
          value={base.fileIds}
          onChange={(fileIds) => onChange({ fileIds })}
        />
        {filesMissing ? <FieldError>At least one file ID is required</FieldError> : null}
      </div>
    </div>
  );
}

/**
 * The files that make up one Knowledge Base.
 *
 * This control was previously a single-select `Dropdown` with `options={[]}` hardcoded, so
 * it read "No uploaded documents yet" no matter how many files existed and could never
 * actually attach one. It is a multi-select over the organization's real Files now, which
 * is what the copy above it has always promised.
 *
 * Files that are not `ready` are listed but not selectable. Hiding them would be worse: a
 * document uploaded moments ago is exactly what someone is looking for here, and its
 * absence reads as a lost upload rather than as "still processing".
 */
function KnowledgeBaseFilesPicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (fileIds: string[]) => void;
}) {
  const { options, selectableIds, loading, error, reload } = useSelectableFiles();

  /**
   * Ids already saved on this Knowledge Base that the file list does not contain -- a file
   * deleted since, or one belonging to a Tool copied between organizations. They are kept
   * in `value` rather than dropped, because silently rewriting saved configuration on
   * render would discard it the moment someone opened the editor.
   */
  const unknown = value.filter((id) => !options.some((option) => option.id === id));

  const selectionOptions = [
    ...options,
    ...unknown.map((id) => ({ id, label: id, description: "Unavailable" })),
  ];

  if (error) {
    return (
      <div className="rounded-md border border-red-500/40 bg-red-500/5 px-3 py-2.5">
        <p className="text-xs text-red-300">{error}</p>
        <button
          type="button"
          onClick={reload}
          className="mt-1.5 cursor-pointer text-xs font-medium text-white underline underline-offset-2"
        >
          Try again
        </button>
      </div>
    );
  }

  return (
    <>
      <MultiSelect
        value={value}
        options={selectionOptions}
        // A non-ready file stays visible in the list but cannot be added, so a Knowledge
        // Base can never reference a document that has nothing indexed behind it.
        onChange={(next) => onChange(next.filter((id) => selectableIds.has(id) || value.includes(id)))}
        placeholder={loading ? "Loading files..." : "Select files..."}
        ariaLabel="Knowledge base files"
      />
      {!loading && options.length === 0 ? (
        <p className="mt-1.5 text-xs text-white/40">
          No uploaded documents yet. Upload one under Resources &rarr; Files.
        </p>
      ) : null}
      {unknown.length > 0 ? (
        <p className="mt-1.5 text-xs text-amber-300/80">
          {unknown.length} referenced file(s) are no longer available and will not be searched.
        </p>
      ) : null}
    </>
  );
}

function FieldError({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-1.5 flex items-center gap-1.5 text-xs text-red-400">
      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-red-500 text-[9px] font-bold text-neutral-950">
        !
      </span>
      {children}
    </p>
  );
}
