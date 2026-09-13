"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Dropdown, useDismiss } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { Checkbox, Radio, TextArea, TextInput } from "./tool-form";
import {
  CONDITION_OPERATORS,
  MESSAGE_TRIGGER_LABELS,
  createMessage,
  type AcalysTool,
  type ConditionOperator,
  type MessageCondition,
  type MessageTrigger,
  type ToolMessage,
} from "@/types/acalys-tool";

const MESSAGE_OPTIONS: { value: ToolMessage["option"]; label: string }[] = [
  { value: "default", label: "Default (server will use default message)" },
  { value: "none", label: "None (no message will be spoken)" },
  { value: "custom", label: "Custom" },
];

export function MessagesCard({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));
  // Keyed so a message being edited survives the server replacing a new message's id on autosave.
  const messageKeys = useStableRowKeys(tool.messages);

  const setMessage = (id: string, updates: Partial<ToolMessage>) =>
    onChange({ messages: tool.messages.map((m) => (m.id === id ? { ...m, ...updates } : m)) });

  const requestStart = tool.messages.find((m) => m.trigger === "request-start");
  const has = (trigger: MessageTrigger) => tool.messages.some((m) => m.trigger === trigger);

  /**
   * Complete and Failed are one-per-tool, so they drop out of the menu once
   * added. Delayed can repeat — different timings are separate messages — and
   * the variant entry always stays.
   */
  const menuEntries: { key: string; label: string; onPick: () => void }[] = [
    {
      key: "request-start",
      // Only offers the start message itself while there isn't one; once it
      // exists the entry can only be adding a variant to it.
      label: requestStart ? "Request Start Variant" : "Request Start",
      onPick: () => {
        if (!requestStart) {
          onChange({ messages: [...tool.messages, createMessage("request-start")] });
          return;
        }
        // Switching to variants carries the custom text across as Variant 1.
        setMessage(requestStart.id, {
          variantMode: true,
          variants: requestStart.variantMode
            ? [...requestStart.variants, requestStart.variants[0] ?? ""]
            : [requestStart.content, requestStart.content],
        });
      },
    },
    ...(has("request-complete")
      ? []
      : [
          {
            key: "request-complete",
            label: "Request Complete",
            onPick: () =>
              onChange({ messages: [...tool.messages, createMessage("request-complete")] }),
          },
        ]),
    ...(has("request-failed")
      ? []
      : [
          {
            key: "request-failed",
            label: "Request Failed",
            onPick: () =>
              onChange({ messages: [...tool.messages, createMessage("request-failed")] }),
          },
        ]),
    {
      key: "request-response-delayed",
      label: "Request Response Delayed",
      onPick: () =>
        onChange({ messages: [...tool.messages, createMessage("request-response-delayed")] }),
    },
  ];

  return (
    <ToolCard
      title="Messages"
      description="Configure messages to be spoken during different stages of tool execution"
      action={
        <div ref={menuRef} className="relative">
          <button
            type="button"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
            className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Message
          </button>

          {menuOpen ? (
            <div className="absolute right-0 top-9 z-50 w-56 rounded-lg border border-zinc-700 bg-zinc-800 py-1 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]">
              {menuEntries.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    entry.onPick();
                  }}
                  className="w-full cursor-pointer px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-700"
                >
                  {entry.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      }
    >
      {tool.messages.length === 0 ? (
        <p className="text-sm text-white/40">No messages configured</p>
      ) : (
        <div className="space-y-3">
          {tool.messages.map((message, index) => (
            <MessageBlock
              key={messageKeys[index]}
              message={message}
              onChange={(updates) => setMessage(message.id, updates)}
              onDelete={() =>
                onChange({ messages: tool.messages.filter((m) => m.id !== message.id) })
              }
            />
          ))}
        </div>
      )}
    </ToolCard>
  );
}

function MessageBlock({
  message,
  onChange,
  onDelete,
}: {
  message: ToolMessage;
  onChange: (updates: Partial<ToolMessage>) => void;
  onDelete: () => void;
}) {
  const label = MESSAGE_TRIGGER_LABELS[message.trigger];
  const delayed = message.trigger === "request-response-delayed";

  return (
    <div className="space-y-4 rounded-lg border border-zinc-800 bg-neutral-900 p-4">
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-sm font-semibold text-white">{label}</h3>
          {delayed ? (
            <p className="mt-1 text-xs text-white/40">
              Different timings create separate delayed messages.
            </p>
          ) : null}
        </div>
        <button
          type="button"
          aria-label={`Delete ${label} message`}
          onClick={onDelete}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {message.trigger === "request-start" ? (
        <RequestStartBody message={message} onChange={onChange} />
      ) : null}

      {message.trigger === "request-complete" || message.trigger === "request-failed" ? (
        <ContentBody message={message} onChange={onChange} />
      ) : null}

      {delayed ? <DelayedBody message={message} onChange={onChange} /> : null}

      <ConditionsBlock message={message} onChange={onChange} />
    </div>
  );
}

function RequestStartBody({
  message,
  onChange,
}: {
  message: ToolMessage;
  onChange: (updates: Partial<ToolMessage>) => void;
}) {
  return (
    <>
      {message.variantMode ? (
        <VariantList
          variants={message.variants}
          hint="One variant is picked each time this tool starts."
          placeholder="Enter variant content"
          onChange={(variants) => onChange({ variants })}
        />
      ) : (
        <div>
          <p className="mb-2 text-sm font-medium text-white">Message Option</p>
          <div className="space-y-2" role="radiogroup" aria-label="Message option">
            {MESSAGE_OPTIONS.map((option) => (
              <Radio
                key={option.value}
                checked={message.option === option.value}
                onChange={() => onChange({ option: option.value })}
                label={option.label}
              />
            ))}
          </div>

          {message.option === "custom" ? (
            <div className="mt-3">
              <TextArea
                value={message.content}
                onChange={(v) => onChange({ content: v })}
                placeholder="Enter message content"
                ariaLabel="Custom message"
              />
            </div>
          ) : null}

          <button
            type="button"
            onClick={() =>
              onChange({
                variantMode: true,
                variants: [message.content, message.content],
              })
            }
            className="mt-3 flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Variant
          </button>
        </div>
      )}

      {/* "None" speaks nothing, so there is no message to wait on. */}
      {message.option !== "none" || message.variantMode ? (
        <div className="border-t border-zinc-800 pt-4">
          <Checkbox
            checked={message.waitForSpoken}
            onChange={(v) => onChange({ waitForSpoken: v })}
            label="Wait for selected message to be spoken before triggering tool call"
          />
        </div>
      ) : null}
    </>
  );
}

function ContentBody({
  message,
  onChange,
}: {
  message: ToolMessage;
  onChange: (updates: Partial<ToolMessage>) => void;
}) {
  return (
    <div className="space-y-3">
      <div>
        <p className="mb-1.5 text-sm font-medium text-white">Content</p>
        <TextArea
          value={message.content}
          onChange={(v) => onChange({ content: v })}
          placeholder={
            message.aiGenerated
              ? "Confirm the request was completed and summarize the result..."
              : "Enter message content"
          }
          ariaLabel="Message content"
        />
      </div>

      <Checkbox
        checked={message.aiGenerated}
        onChange={(v) => onChange({ aiGenerated: v })}
        label="AI-generated message (content is used as a prompt for the model)"
      />

      {/* An AI-generated message keeps talking, so ending the call isn't offered. */}
      {!message.aiGenerated ? (
        <Checkbox
          checked={message.endCallAfterSpoken}
          onChange={(v) => onChange({ endCallAfterSpoken: v })}
          label="End the call after message is spoken"
        />
      ) : null}
    </div>
  );
}

function DelayedBody({
  message,
  onChange,
}: {
  message: ToolMessage;
  onChange: (updates: Partial<ToolMessage>) => void;
}) {
  return (
    <>
      <VariantList
        variants={message.variants}
        hint="One variant is picked when this delay fires."
        placeholder="Enter variant content"
        onChange={(variants) => onChange({ variants })}
      />

      <div>
        <p className="text-sm font-medium text-white">Timing (milliseconds)</p>
        <p className="mt-1 text-xs text-white/40">
          When this delayed message can be spoken (100-120000)
        </p>
        <input
          type="number"
          min={100}
          max={120000}
          value={message.timingMs}
          onChange={(e) => onChange({ timingMs: Number(e.target.value) })}
          aria-label="Timing in milliseconds"
          className="mt-2 w-32 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-white outline-none transition-colors hover:border-zinc-700 focus:border-teal-500/60"
        />
      </div>
    </>
  );
}

/** Numbered "Variant 1, Variant 2, …" textareas with per-row delete. */
function VariantList({
  variants,
  hint,
  placeholder,
  onChange,
}: {
  variants: string[];
  hint: string;
  placeholder: string;
  onChange: (variants: string[]) => void;
}) {
  return (
    <div>
      <p className="text-sm font-medium text-white">Content variants</p>
      <p className="mt-1 text-xs text-white/40">{hint}</p>

      <div className="mt-3 space-y-3">
        {variants.map((variant, i) => (
          <div key={i}>
            <p className="mb-1.5 text-sm font-medium text-white">Variant {i + 1}</p>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <TextArea
                  value={variant}
                  onChange={(v) => onChange(variants.map((x, j) => (j === i ? v : x)))}
                  placeholder={placeholder}
                  ariaLabel={`Variant ${i + 1}`}
                />
              </div>
              <button
                type="button"
                aria-label={`Delete variant ${i + 1}`}
                onClick={() => onChange(variants.filter((_, j) => j !== i))}
                className="mt-1 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </div>
        ))}
      </div>

      <button
        type="button"
        onClick={() => onChange([...variants, ""])}
        className="mt-3 flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
      >
        <Plus className="h-3.5 w-3.5" />
        Add Variant
      </button>
    </div>
  );
}

function ConditionsBlock({
  message,
  onChange,
}: {
  message: ToolMessage;
  onChange: (updates: Partial<ToolMessage>) => void;
}) {
  const setCondition = (id: string, updates: Partial<MessageCondition>) =>
    onChange({
      conditions: message.conditions.map((c) => (c.id === id ? { ...c, ...updates } : c)),
    });
  // Keyed so a condition being typed survives the server replacing a new condition's id on autosave.
  const conditionKeys = useStableRowKeys(message.conditions);

  return (
    <div className="border-t border-zinc-800 pt-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-white">Conditions</p>
        <button
          type="button"
          onClick={() =>
            onChange({
              conditions: [
                ...message.conditions,
                { id: crypto.randomUUID(), parameter: "", operator: "==", value: "" },
              ],
            })
          }
          className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-3.5 w-3.5" />
          Add
        </button>
      </div>

      {message.conditions.length === 0 ? (
        <p className="mt-3 text-sm text-white/40">No conditions defined</p>
      ) : (
        <div className="mt-3 space-y-2">
          {message.conditions.map((condition, index) => (
            <div key={conditionKeys[index]} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <TextInput
                  value={condition.parameter}
                  onChange={(v) => setCondition(condition.id, { parameter: v })}
                  placeholder="Parameter"
                  ariaLabel="Condition parameter"
                />
              </div>
              <div className="w-[170px] shrink-0">
                <Dropdown
                  value={condition.operator}
                  options={CONDITION_OPERATORS.map((o) => ({ value: o.value, label: o.label }))}
                  onChange={(v) => setCondition(condition.id, { operator: v as ConditionOperator })}
                  ariaLabel="Condition operator"
                />
              </div>
              <div className="min-w-0 flex-1">
                <TextInput
                  value={condition.value}
                  onChange={(v) => setCondition(condition.id, { value: v })}
                  placeholder="Value"
                  ariaLabel="Condition value"
                />
              </div>
              <button
                type="button"
                aria-label="Delete condition"
                onClick={() =>
                  onChange({
                    conditions: message.conditions.filter((c) => c.id !== condition.id),
                  })
                }
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
