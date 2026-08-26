"use client";

import { ChevronDown, Plus, Shuffle, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import {
  HANDOFF_MESSAGE_LABELS,
  HANDOFF_MESSAGE_TYPES,
  newHandoffMessageVariant,
  type HandoffMessageSection,
  type HandoffMessageType,
  type HandoffMessageVariant,
  type SquadHandoffTool,
} from "@/types/acalys-squad";

const CONTENT_MODES: { value: HandoffMessageVariant["mode"]; label: string }[] = [
  { value: "default", label: "Default (server will use default message)" },
  { value: "none", label: "None (no message will be spoken)" },
  { value: "custom", label: "Custom" },
];

export function SquadHandoffToolInspector({
  tool,
  expanded,
  onToggleExpanded,
  onChange,
  onDelete,
  onClose,
}: {
  tool: SquadHandoffTool;
  expanded: boolean;
  onToggleExpanded: () => void;
  onChange: (updates: Partial<SquadHandoffTool>) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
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
      className="absolute bottom-0 right-0 top-0 z-20 flex w-[520px] flex-col border-l border-zinc-800 bg-neutral-950"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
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
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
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
              <textarea
                value={tool.defaultResultMessage}
                onChange={(e) => onChange({ defaultResultMessage: e.target.value })}
                placeholder="Local tool result when no runtime result override is returned"
                rows={3}
                aria-label="Default result message"
                className={cn(INPUT, "resize-y")}
              />
            </Labelled>
          </div>
        </section>

        <section className="rounded-xl border border-zinc-800 bg-zinc-900/30">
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
                      className="rounded-lg border border-zinc-800 bg-black/30 p-4"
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
                            <textarea
                              value={variant.content}
                              onChange={(e) =>
                                patchVariant(section.id, variant.id, { content: e.target.value })
                              }
                              placeholder="What the assistant says at this point"
                              rows={3}
                              aria-label="Custom message content"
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
  "w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-600 focus:border-teal-500/60";

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-sm font-medium text-white">{label}</p>
      {children}
    </div>
  );
}
