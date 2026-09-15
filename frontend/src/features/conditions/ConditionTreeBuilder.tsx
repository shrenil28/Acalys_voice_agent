"use client";

import { Braces, FolderTree, Regex, Trash2 } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { Checkbox, TextInput } from "../tools/tool-form";
import {
  MAX_CONDITION_DEPTH,
  MAX_CONDITIONS_PER_GROUP,
  type ConditionPosition,
  type RuntimeCondition,
} from "@/types/acalys-tool";
import { canAddGroup, newGroupCondition, newRegexCondition, newTemplateCondition } from "./condition-tree";

/**
 * One editor for every condition tree in Acalys: Tool rejection plans today, and Squad handoffs and
 * conditional messages as they adopt it. Regex rows test the transcript; Liquid rows render over the
 * call's variables, `messages` and `now` and must produce exactly "true"; groups nest and/or logic up to
 * four levels.
 */
export function ConditionTreeBuilder({
  conditions,
  onChange,
  depth = 1,
}: {
  conditions: RuntimeCondition[];
  onChange: (conditions: RuntimeCondition[]) => void;
  /** The level these conditions sit at; a group is offered only while a deeper level remains. */
  depth?: number;
}) {
  const replace = (index: number, next: RuntimeCondition) => onChange(conditions.map((c, i) => (i === index ? next : c)));
  const remove = (index: number) => onChange(conditions.filter((_, i) => i !== index));
  const full = conditions.length >= MAX_CONDITIONS_PER_GROUP;

  return (
    <div className="space-y-2">
      {conditions.length === 0 ? (
        <p className="rounded-lg border border-zinc-800 px-4 py-3 text-center text-xs text-white/40">No conditions yet.</p>
      ) : (
        conditions.map((condition, index) => (
          <div key={index} className="rounded-lg border border-zinc-800 bg-neutral-900 p-3">
            <ConditionRow
              condition={condition}
              depth={depth}
              label={`Condition ${depth}.${index + 1}`}
              onChange={(next) => replace(index, next)}
              onDelete={() => remove(index)}
            />
          </div>
        ))
      )}
      <div className="flex flex-wrap gap-2">
        <AddButton label="Add regex" icon={<Regex className="h-3.5 w-3.5" />} disabled={full} onClick={() => onChange([...conditions, newRegexCondition()])} />
        <AddButton label="Add Liquid" icon={<Braces className="h-3.5 w-3.5" />} disabled={full} onClick={() => onChange([...conditions, newTemplateCondition()])} />
        <AddButton
          label="Add group"
          icon={<FolderTree className="h-3.5 w-3.5" />}
          disabled={full || !canAddGroup(depth)}
          title={canAddGroup(depth) ? undefined : `Conditions nest at most ${MAX_CONDITION_DEPTH} levels.`}
          onClick={() => onChange([...conditions, newGroupCondition()])}
        />
      </div>
    </div>
  );
}

function AddButton({ label, icon, disabled, title, onClick }: { label: string; icon: React.ReactNode; disabled?: boolean; title?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {icon}
      {label}
    </button>
  );
}

const POSITION_OPTIONS = [
  { value: "last", label: "Most recent" },
  { value: "first", label: "First" },
  { value: "any", label: "Any message" },
  { value: "index", label: "By index" },
];

function ConditionRow({
  condition,
  depth,
  label,
  onChange,
  onDelete,
}: {
  condition: RuntimeCondition;
  depth: number;
  label: string;
  onChange: (condition: RuntimeCondition) => void;
  onDelete: () => void;
}) {
  const header = (title: string) => (
    <div className="mb-2 flex items-center justify-between gap-3">
      <p className="text-xs font-medium uppercase tracking-wide text-white/50">{title}</p>
      <div className="flex items-center gap-3">
        <Checkbox checked={condition.negate} onChange={(negate) => onChange({ ...condition, negate })} label="Negate" />
        <button
          type="button"
          aria-label={`Delete ${label}`}
          onClick={onDelete}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  if (condition.kind === "regex") {
    const indexed = typeof condition.position === "number";
    return (
      <>
        {header("Regex")}
        <div className="space-y-2">
          <TextInput
            value={condition.pattern}
            onChange={(pattern) => onChange({ ...condition, pattern })}
            placeholder="\bcancel\b"
            ariaLabel={`${label} pattern`}
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Dropdown
              value={condition.role}
              options={[
                { value: "user", label: "User messages" },
                { value: "assistant", label: "Assistant messages" },
                { value: "system", label: "System messages" },
                { value: "any", label: "Any role" },
              ]}
              onChange={(role) => onChange({ ...condition, role: role as typeof condition.role })}
              ariaLabel={`${label} role`}
            />
            <Dropdown
              value={indexed ? "index" : String(condition.position)}
              options={POSITION_OPTIONS}
              onChange={(value) => onChange({ ...condition, position: value === "index" ? -1 : (value as ConditionPosition) })}
              ariaLabel={`${label} position`}
            />
            {indexed ? (
              <TextInput
                value={String(condition.position)}
                onChange={(value) => {
                  const parsed = Number(value);
                  onChange({ ...condition, position: value.trim() === "" || Number.isNaN(parsed) ? -1 : parsed });
                }}
                placeholder="-1"
                ariaLabel={`${label} message index`}
              />
            ) : null}
          </div>
          {indexed ? <p className="text-xs text-white/40">0 is the first message of that role, -1 the most recent, -2 the one before.</p> : null}
        </div>
      </>
    );
  }

  if (condition.kind === "template") {
    return (
      <>
        {header("Liquid")}
        <TextInput
          value={condition.expression}
          onChange={(expression) => onChange({ ...condition, expression })}
          placeholder="{% if attempts > 2 %}true{% endif %}"
          ariaLabel={`${label} expression`}
        />
        <p className="mt-1 text-xs text-white/40">Sees the call&apos;s variables, messages and now. Only an exact &quot;true&quot; matches.</p>
      </>
    );
  }

  return (
    <>
      {header("Group")}
      <div className="mb-2 max-w-xs">
        <Dropdown
          value={condition.operator}
          options={[
            { value: "and", label: "ALL of these" },
            { value: "or", label: "ANY of these" },
          ]}
          onChange={(operator) => onChange({ ...condition, operator: operator as "and" | "or" })}
          ariaLabel={`${label} operator`}
        />
      </div>
      <div className="border-l border-zinc-800 pl-3">
        <ConditionTreeBuilder
          conditions={condition.conditions}
          onChange={(conditions) => onChange({ ...condition, conditions })}
          depth={depth + 1}
        />
      </div>
    </>
  );
}
