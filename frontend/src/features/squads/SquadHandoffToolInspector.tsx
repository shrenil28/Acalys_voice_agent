"use client";

import { useMemo } from "react";
import { ChevronDown, Plus, Shuffle, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import { HandoffDestinationsSection } from "./HandoffDestinationsSection";
import { useResizablePanel } from "./resizable-panel";
import {
  HANDOFF_MESSAGE_LABELS,
  HANDOFF_MESSAGE_TYPES,
  newHandoffMessageVariant,
  type HandoffMessageSection,
  type HandoffMessageType,
  type HandoffMessageVariant,
  type SquadDestination,
  type SquadHandoffTool,
} from "@/types/acalys-squad";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import type { VariableSuggestion } from "@/features/variables/variable-catalog";
import { SchemaBuilder } from "@/features/tools/SchemaBuilder";
import { aliasIssue, validateHandoffTool } from "./handoff-validation";
import type { SchemaBlock, SchemaPropertyType } from "@/types/acalys-tool";

const CONTENT_MODES: { value: HandoffMessageVariant["mode"]; label: string }[] = [
  { value: "default", label: "Default (server will use default message)" },
  { value: "none", label: "None (no message will be spoken)" },
  { value: "custom", label: "Custom" },
];

export function SquadHandoffToolInspector({
  tool,
  fromMemberName,
  expanded,
  onToggleExpanded,
  onChange,
  onDelete,
  onClose,
  variableSuggestions,
}: {
  tool: SquadHandoffTool;
  /** The member that owns this tool, so a destination card can name both ends of the transfer. */
  fromMemberName: string;
  expanded: boolean;
  onToggleExpanded: () => void;
  onChange: (updates: Partial<SquadHandoffTool>) => void;
  onDelete: () => void;
  onClose: () => void;
  variableSuggestions?: readonly VariableSuggestion[];
}) {
  // Reported at the field, because the control plane reports it against a JSON path in a
  // rejected save of the whole graph -- which the user cannot act on.
  const issues = useMemo(() => validateHandoffTool(tool), [tool]);
  const used = new Set(tool.messages.map((m) => m.type));
  const messageCount = tool.messages.reduce((count, section) => count + section.variants.length, 0);
  /**
   * The add button names the next phase that has no section yet.
   *
   * A tool speaks at most once per phase, so offering "Request Start" again once
   * one exists would create a second section whose messages could never both
   * apply. When every phase is covered the button disappears rather than
   * creating an unreachable duplicate.
   */
  const nextType: HandoffMessageType | null =
    HANDOFF_MESSAGE_TYPES.find((t) => !used.has(t)) ?? null;

  const { width, handle } = useResizablePanel({
    storageKey: "handoff-tool",
    // Sized from the widest thing this panel holds: the extraction table needs ~250px of fixed
    // columns before the variable name gets anything at all. A narrower floor let the panel be
    // dragged to a width where its own primary field could not show its placeholder.
    defaultWidth: 620,
    minWidth: 500,
    maxWidth: 900,
    edge: "left",
  });

  const setSections = (messages: HandoffMessageSection[]) => onChange({ messages });

  const addSection = () => {
    if (!nextType) return;
    setSections([
      ...tool.messages,
      { id: crypto.randomUUID(), type: nextType, variants: [newHandoffMessageVariant()] },
    ]);
  };

  const patchSection = (sectionId: string, patch: Partial<HandoffMessageSection>) =>
    setSections(tool.messages.map((s) => (s.id === sectionId ? { ...s, ...patch } : s)));

  const patchVariant = (
    sectionId: string,
    variantId: string,
    patch: Partial<HandoffMessageVariant>,
  ) =>
    setSections(
      tool.messages.map((s) =>
        s.id === sectionId
          ? {
              ...s,
              variants: s.variants.map((v) => (v.id === variantId ? { ...v, ...patch } : v)),
            }
          : s,
      ),
    );

  const moveVariantToType = (
    section: HandoffMessageSection,
    variant: HandoffMessageVariant,
    type: HandoffMessageType,
  ) => {
    if (type === section.type) return;

    const withoutVariant = tool.messages.flatMap((candidate) => {
      if (candidate.id !== section.id) return [candidate];
      const variants = candidate.variants.filter((item) => item.id !== variant.id);
      return variants.length > 0 ? [{ ...candidate, variants }] : [];
    });
    const target = withoutVariant.find((candidate) => candidate.type === type);

    setSections(
      target
        ? withoutVariant.map((candidate) =>
            candidate.id === target.id
              ? { ...candidate, variants: [...candidate.variants, variant] }
              : candidate,
          )
        : [
            ...withoutVariant,
            { id: crypto.randomUUID(), type, variants: [variant] },
          ],
    );
  };

  return (
    <aside
      aria-label="Handoff Tool"
      style={{ width }}
      className="absolute bottom-0 right-0 top-0 z-20 flex flex-col border-l border-[#242427] bg-[#0F0F11]"
    >
      {handle}
      <div className="flex items-center justify-between border-b border-[#242427] px-6 py-4">
        <h2 className="flex items-center gap-2.5 text-base font-semibold text-white">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/15 text-amber-400">
            <Shuffle className="h-4 w-4" />
          </span>
          Handoff Tool
        </h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Delete handoff tool"
            onClick={onDelete}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-red-500/10 hover:text-red-400"
          >
            <Trash2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="Close handoff tool"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="hide-scrollbar flex-1 space-y-4 overflow-y-auto px-5 py-5">
        <section className="rounded-xl border border-[#242427] bg-[#141416] p-4">
          <h3 className="mb-4 text-sm font-semibold text-white">Tool Information</h3>

          <div className="space-y-4">
            <Labelled label="Name">
              <input
                value={tool.name}
                onChange={(e) => onChange({ name: e.target.value })}
                aria-label="Tool name"
                className={cn(INPUT, "font-mono")}
              />
            </Labelled>

            <Labelled label="Type">
              {/* Fixed by construction: this panel only ever edits handoff tools, so
                  the field is shown for orientation rather than offered as a choice. */}
              <input
                value="handoff"
                readOnly
                disabled
                aria-label="Tool type"
                className={cn(INPUT, "cursor-not-allowed font-mono text-white/50")}
              />
            </Labelled>

            <Labelled label="Default Result Message">
              <VariableTemplateEditor
                value={tool.defaultResultMessage}
                onChange={(defaultResultMessage) => onChange({ defaultResultMessage })}
                placeholder="Local tool result when no runtime result override is returned"
                rows={3}
                ariaLabel="Default result message"
                suggestions={variableSuggestions}
                className={cn(INPUT, "resize-y")}
              />
            </Labelled>
          </div>
        </section>

        <HandoffDestinationsSection
          tool={tool}
          fromMemberName={fromMemberName}
          variableSuggestions={variableSuggestions}
          onChange={(destinations: SquadDestination[]) => onChange({ destinations })}
          issues={issues}
        />

        <section className="rounded-xl border border-[#242427] bg-[#141416] p-4">
          <h3 className="text-sm font-semibold text-white">Function parameters</h3>
          <p className="mb-3 mt-1 text-xs leading-4 text-white/45">
            Model-supplied handoff arguments. The routing destination is reserved; other arguments become downstream call variables.
          </p>
          <SchemaBuilder
            block={schemaBlockOf(tool.parameters)}
            onChange={(block) => onChange({ parameters: jsonSchemaOf(block, tool.parameters) })}
          />
        </section>

        <section className="rounded-xl border border-[#242427] bg-[#141416]">
          <div className="flex items-center justify-between gap-3 border-b border-[#242427] px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Variable aliases</h3>
              <p className="mt-0.5 text-xs text-white/45">Applied after extraction and shared with later members.</p>
            </div>
            <button
              type="button"
              onClick={() => onChange({ variableAliases: [...tool.variableAliases, { name: "", expression: "" }] })}
              className="flex h-8 cursor-pointer items-center gap-1 rounded-md border border-zinc-700 px-2.5 text-xs text-white/75 hover:bg-white/5"
            >
              <Plus className="h-3.5 w-3.5" /> Add alias
            </button>
          </div>
          <div className="space-y-3 p-4">
            {tool.variableAliases.length === 0 ? (
              <p className="text-xs text-white/40">No aliases configured.</p>
            ) : tool.variableAliases.map((alias, index) => {
              const nameIssue = aliasIssue(issues, index, "name");
              const expressionIssue = aliasIssue(issues, index, "expression");
              return (
                // Keyed by position alone: including the name remounted the row on every
                // keystroke, so the input lost focus after one character.
                <div key={index}>
                  <div className="grid grid-cols-[180px_1fr_32px] items-start gap-2">
                    <input
                      value={alias.name}
                      onChange={(event) => onChange({ variableAliases: tool.variableAliases.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item) })}
                      maxLength={40}
                      aria-label="Alias name"
                      aria-invalid={nameIssue ? true : undefined}
                      aria-describedby={nameIssue ? `alias-${index}-name-error` : undefined}
                      placeholder="patientId"
                      className={cn(INPUT, "font-mono text-xs", nameIssue && "border-red-500/60")}
                    />
                    <VariableTemplateEditor
                      value={alias.expression}
                      onChange={(expression) => onChange({ variableAliases: tool.variableAliases.map((item, itemIndex) => itemIndex === index ? { ...item, expression } : item) })}
                      suggestions={variableSuggestions}
                      ariaLabel="Alias expression"
                      placeholder="{{ extraction.patient_id }}"
                      rows={1}
                      className={cn(INPUT, "min-h-10 resize-y font-mono text-xs", expressionIssue && "border-red-500/60")}
                    />
                    <button
                      type="button"
                      aria-label="Delete alias"
                      onClick={() => onChange({ variableAliases: tool.variableAliases.filter((_, itemIndex) => itemIndex !== index) })}
                      className="flex h-9 w-8 cursor-pointer items-center justify-center rounded text-white/45 hover:bg-red-500/10 hover:text-red-300"
                    ><Trash2 className="h-3.5 w-3.5" /></button>
                  </div>
                  {nameIssue || expressionIssue ? (
                    <p id={`alias-${index}-name-error`} role="alert" className="mt-1 text-xs text-red-300">
                      {(nameIssue ?? expressionIssue)!.message}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-[#242427] bg-[#141416]">
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <button
              type="button"
              onClick={onToggleExpanded}
              aria-expanded={expanded}
              className="flex cursor-pointer items-center gap-1.5 text-sm font-semibold text-white"
            >
              Tool Messages ({messageCount})
              <ChevronDown
                className={cn(
                  "h-4 w-4 text-white/50 transition-transform",
                  !expanded && "-rotate-90",
                )}
              />
            </button>

            {nextType ? (
              <button
                type="button"
                onClick={addSection}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-white/75 transition-colors hover:bg-teal-500/10 hover:text-teal-400"
              >
                <Plus className="h-3.5 w-3.5" />
                Add {HANDOFF_MESSAGE_LABELS[nextType]}
              </button>
            ) : null}
          </div>

          {expanded ? (
            <div className="space-y-3 px-4 pb-4">
              {tool.messages.length === 0 ? (
                <p className="rounded-lg border border-dashed border-zinc-800 px-4 py-8 text-center text-sm leading-5 text-white/50">
                  No messages configured. Click the add button above to add the first message
                  section.
                </p>
              ) : (
                tool.messages.flatMap((section) =>
                  section.variants.map((variant, index) => (
                    <div
                      key={variant.id}
                      className="rounded-lg border border-[#242427] bg-[#191919] p-4"
                    >
                      <div className="mb-4 flex items-start justify-between gap-3">
                        <div>
                          <h4 className="text-sm font-medium text-white">
                            {HANDOFF_MESSAGE_LABELS[section.type]}
                          </h4>
                          {section.variants.length > 1 ? (
                            <p className="mt-1 text-xs text-white/40">
                              {HANDOFF_MESSAGE_LABELS[section.type]} {index + 1} of {section.variants.length}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {index === section.variants.length - 1 ? (
                            <button
                              type="button"
                              onClick={() =>
                                patchSection(section.id, {
                                  variants: [...section.variants, newHandoffMessageVariant()],
                                })
                              }
                              className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-white/70 transition-colors hover:bg-teal-500/10 hover:text-teal-400"
                            >
                              <Plus className="h-3 w-3" />
                              Add variant
                            </button>
                          ) : null}
                          <button
                            type="button"
                            aria-label={`Delete ${HANDOFF_MESSAGE_LABELS[section.type]} variant ${index + 1}`}
                            onClick={() => {
                              const variants = section.variants.filter((item) => item.id !== variant.id);
                              setSections(
                                variants.length > 0
                                  ? tool.messages.map((item) =>
                                      item.id === section.id ? { ...item, variants } : item,
                                    )
                                  : tool.messages.filter((item) => item.id !== section.id),
                              );
                            }}
                            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <Labelled label="Type">
                        <Dropdown
                          value={section.type}
                          options={HANDOFF_MESSAGE_TYPES.map((type) => ({
                            value: type,
                            label: HANDOFF_MESSAGE_LABELS[type],
                          }))}
                          onChange={(value) =>
                            moveVariantToType(section, variant, value as HandoffMessageType)
                          }
                          ariaLabel={`Message type ${index + 1}`}
                        />
                      </Labelled>

                      <div className="mt-4">
                          <div className="mb-2 flex items-center justify-between">
                            <p className="text-sm font-medium text-white">Content</p>
                          </div>

                          <div className="space-y-2">
                            {CONTENT_MODES.map((mode) => (
                              <label
                                key={mode.value}
                                className="flex cursor-pointer items-center gap-2.5 text-sm text-white/85"
                              >
                                <input
                                  type="radio"
                                  name={`content-${variant.id}`}
                                  checked={variant.mode === mode.value}
                                  onChange={() =>
                                    patchVariant(section.id, variant.id, { mode: mode.value })
                                  }
                                  className="h-4 w-4 shrink-0 cursor-pointer accent-teal-500"
                                />
                                {mode.label}
                              </label>
                            ))}
                          </div>

                          {variant.mode === "custom" ? (
                            <VariableTemplateEditor
                              value={variant.content}
                              onChange={(content) => patchVariant(section.id, variant.id, { content })}
                              placeholder="What the assistant says at this point"
                              rows={3}
                              ariaLabel="Custom message content"
                              suggestions={variableSuggestions}
                              className={cn(INPUT, "mt-2.5 resize-y")}
                            />
                          ) : null}

                          {/* Only the start phase has anything left to hold back. */}
                          {section.type === "request-start" ? (
                            <label className="mt-3 flex cursor-pointer items-start gap-2.5 border-t border-zinc-800 pt-3 text-sm leading-5 text-white/85">
                              <input
                                type="checkbox"
                                checked={variant.blocking}
                                onChange={(e) =>
                                  patchVariant(section.id, variant.id, {
                                    blocking: e.target.checked,
                                  })
                                }
                                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-teal-500"
                              />
                              Wait for message to be spoken before triggering tool call
                            </label>
                          ) : null}
                      </div>
                    </div>
                  )),
                )
              )}
            </div>
          ) : null}
        </section>
      </div>
    </aside>
  );
}

const INPUT =
  "w-full rounded-md border border-[#2A2A2E] bg-[#111113] px-3 py-2 text-[13px] text-zinc-100 outline-none transition-colors placeholder:text-zinc-600 hover:border-[#35353B] focus:border-teal-500/60";

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-sm font-medium text-white">{label}</p>
      {children}
    </div>
  );
}

const SCHEMA_TYPES = new Set<SchemaPropertyType>(["string", "integer", "number", "boolean", "object", "array"]);

function schemaBlockOf(schema: Record<string, unknown>): SchemaBlock {
  const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, Record<string, unknown>>
    : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : []);
  return {
    locked: schema.additionalProperties === false,
    properties: Object.entries(properties).map(([name, property]) => ({
      id: `handoff-parameter:${name}`,
      name,
      type: SCHEMA_TYPES.has(property.type as SchemaPropertyType) ? property.type as SchemaPropertyType : "string",
      defaultValue: property.default === undefined ? "" : String(property.default),
      description: typeof property.description === "string" ? property.description : "",
      enumValues: Array.isArray(property.enum) ? property.enum.filter((item): item is string => typeof item === "string") : [],
      required: required.has(name),
    })),
  };
}

function jsonSchemaOf(block: SchemaBlock, previous: Record<string, unknown>): Record<string, unknown> {
  const previousProperties = previous.properties && typeof previous.properties === "object" && !Array.isArray(previous.properties)
    ? previous.properties as Record<string, Record<string, unknown>>
    : {};
  return {
    ...previous,
    type: "object",
    additionalProperties: !block.locked,
    properties: Object.fromEntries(block.properties.filter((item) => item.name.trim()).map((item) => {
      const oldName = item.id.startsWith("handoff-parameter:") ? item.id.slice("handoff-parameter:".length) : "";
      return [item.name.trim(), {
        ...(previousProperties[oldName] ?? {}),
        type: item.type,
        ...(item.description ? { description: item.description } : {}),
        ...(item.enumValues.length ? { enum: item.enumValues } : {}),
      }];
    })),
    required: block.properties.filter((item) => item.required && item.name.trim()).map((item) => item.name.trim()),
  };
}
