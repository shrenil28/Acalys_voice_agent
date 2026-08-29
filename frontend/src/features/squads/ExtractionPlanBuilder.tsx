"use client";

import { useState } from "react";
import { ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import {
  EXTRACTION_TYPES,
  newExtractionField,
  type ExtractionField,
  type ExtractionType,
} from "@/types/acalys-squad";

/**
 * The editor for one destination's variable extraction plan.
 *
 * A table rather than a form per field, because the shape IS the information: an author reading
 * this needs to see at a glance which values cross the handoff and which of them are required,
 * and a stack of expanded forms buries that under prose.
 *
 * Composite types nest. `object` carries named properties; `array` carries the shapes an element
 * may take. Both are held as one `children` list and split apart again on the way to the API,
 * because the type already says which one they are.
 */

/** Whether a type has children at all, and what the editor calls adding one. */
function childAffordance(type: ExtractionType): { label: string; named: boolean } | null {
  if (type === "object") return { label: "Add Property", named: true };
  if (type === "array") return { label: "Add Item", named: false };
  return null;
}

/**
 * The row grid.
 *
 * Named once because the header and every row must agree exactly; they drifted apart the
 * moment either was edited alone. The name column is `minmax(0,1fr)` rather than `1fr` so it
 * SHRINKS instead of forcing the row wider than the panel -- a plain `1fr` is bounded below by
 * its content, which is what pushed the fixed columns off the edge.
 */
const ROW_GRID = "grid grid-cols-[minmax(0,1fr)_100px_56px_48px] items-center gap-1.5";

/**
 * The gutter the expand chevron lives in.
 *
 * Shared by the header and every row, so a nested value and the heading above it line up on
 * one edge. Nesting shifts the gutter itself, not the text beside it.
 */
const GUTTER = 18;
const indent = (depth: number) => ({ paddingLeft: `${12 + GUTTER + depth * GUTTER}px` });

/** Column headings: structural labels, set as data rather than as prose. */
const HEAD = "font-mono text-[10px] uppercase tracking-[0.06em] text-zinc-500";

const TYPE_OPTIONS = EXTRACTION_TYPES.map((type) => ({
  value: type.value,
  label: type.label,
  // The one place several hues are legitimate: the dot IS the type. Held at 80% so a
  // six-item list reads as a legend rather than as six competing signals.
  icon: <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full opacity-80", type.dot)} />,
}));

export function ExtractionPlanBuilder({
  fields,
  onChange,
  idPrefix,
  issueFor,
}: {
  fields: ExtractionField[];
  onChange: (fields: ExtractionField[]) => void;
  /** Disambiguates aria labels when several plans are on screen at once. */
  idPrefix: string;
  /**
   * A validation message for one field, by id.
   *
   * A callback rather than a list so the builder stays reusable: it renders whatever its owner
   * considers wrong with a row without knowing what the rules are.
   */
  issueFor?: (fieldId: string) => string | undefined;
}) {
  return (
    <div className="rounded-lg border border-[#2A2A2E] bg-[#141416]">
      <div
        className={cn(ROW_GRID, "rounded-t-lg border-b border-[#26262A] bg-white/[0.02] py-2 pr-3")}
        style={indent(0)}
      >
        {/* Never wrapped: a two-line "Variable / Name" header made every row look misaligned. */}
        <span className={cn(HEAD, "truncate")}>Variable Name</span>
        <span className={cn(HEAD, "whitespace-nowrap")}>Type</span>
        <span className={cn(HEAD, "whitespace-nowrap")}>Required</span>
        <span className={cn(HEAD, "whitespace-nowrap text-right")}>Actions</span>
      </div>

      <FieldRows
        fields={fields}
        onChange={onChange}
        depth={0}
        named
        idPrefix={idPrefix}
        issueFor={issueFor}
      />

      <AddChildButton
        label="Add Property"
        depth={0}
        onClick={() => onChange([...fields, newExtractionField()])}
      />
    </div>
  );
}

function FieldRows({
  fields,
  onChange,
  depth,
  named,
  idPrefix,
  issueFor,
}: {
  fields: ExtractionField[];
  onChange: (fields: ExtractionField[]) => void;
  depth: number;
  /** False for array items: an element has no key, so its name is a label only. */
  named: boolean;
  idPrefix: string;
  issueFor?: (fieldId: string) => string | undefined;
}) {
  const patch = (id: string, updates: Partial<ExtractionField>) =>
    onChange(fields.map((field) => (field.id === id ? { ...field, ...updates } : field)));

  return (
    <>
      {fields.map((field, index) => (
        <FieldRow
          key={field.id}
          field={field}
          position={index + 1}
          depth={depth}
          named={named}
          idPrefix={idPrefix}
          issueFor={issueFor}
          onChange={(updates) => patch(field.id, updates)}
          onDelete={() => onChange(fields.filter((item) => item.id !== field.id))}
        />
      ))}
    </>
  );
}

function FieldRow({
  field,
  position,
  depth,
  named,
  idPrefix,
  issueFor,
  onChange,
  onDelete,
}: {
  field: ExtractionField;
  position: number;
  depth: number;
  named: boolean;
  idPrefix: string;
  issueFor?: (fieldId: string) => string | undefined;
  onChange: (updates: Partial<ExtractionField>) => void;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState(false);
  const child = childAffordance(field.type);
  const label = field.name.trim() || (named ? `property ${position}` : `item ${position}`);
  const issue = issueFor?.(field.id);

  /**
   * A type change drops children the new type cannot hold.
   *
   * Kept rather than cleared would be configuration the control plane refuses -- it rejects
   * `fields` on a scalar -- so a stale child list would fail the next save of an unrelated
   * change, pointing at a row the author had already moved on from.
   */
  const changeType = (type: ExtractionType) =>
    onChange({ type, ...(childAffordance(type) ? {} : { children: [] }) });

  return (
    <div className="border-b border-[#212124] last:border-b-0">
      <div className={cn(ROW_GRID, "group/row relative py-1.5 pr-3")} style={indent(depth)}>
        {child ? (
          <button
            type="button"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${label}`}
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            style={{ left: `${10 + depth * GUTTER}px` }}
            className="absolute top-1/2 flex h-4 w-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-zinc-500 transition-colors hover:bg-white/5 hover:text-zinc-100"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", expanded && "rotate-90")} />
          </button>
        ) : null}
        <div className="flex min-w-0 flex-col">
          <input
            value={field.name}
            onChange={(event) => onChange({ name: event.target.value })}
            placeholder="Variable Name"
            aria-label={`${idPrefix} ${named ? "property" : "item"} ${position} name`}
            aria-invalid={issue ? true : undefined}
            className={cn(
              "min-w-0 flex-1 rounded-[4px] border border-transparent bg-transparent px-1.5 py-1.5 text-[13px] text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-[#35353B] focus:border-teal-500/70 focus:bg-[#111113]",
              issue && "border-red-500/60",
            )}
          />
          {issue ? <p role="alert" className="px-1.5 pb-1 text-[11px] leading-4 text-red-300">{issue}</p> : null}
        </div>

        <Dropdown
          value={field.type}
          options={TYPE_OPTIONS}
          onChange={(value) => changeType(value as ExtractionType)}
          ariaLabel={`${idPrefix} ${label} type`}
          triggerClassName="!border-transparent !bg-transparent !px-1.5 !py-1 hover:!border-[#35353B]"
        />

        <input
          type="checkbox"
          checked={named ? field.required : false}
          // An array element is positional: there is no key that could be missing, so
          // "required" has nothing to mean. Shown but inert, so the column stays aligned.
          disabled={!named}
          onChange={(event) => onChange({ required: event.target.checked })}
          aria-label={`${idPrefix} ${label} required`}
          title={named ? "Required" : "Array elements are positional and cannot be required"}
          className={cn(
            "h-4 w-4 accent-teal-500",
            named ? "cursor-pointer" : "cursor-not-allowed opacity-30",
          )}
        />

        {/*
          Revealed on focus-within, hover, or while the description is open -- not rendered on
          every row at rest, where twenty identical pencil-and-bin pairs are noise the eye has
          to filter past to read the names. Kept mounted and focusable rather than removed, so
          the row does not reflow as it appears and a keyboard can still reach it: tabbing into
          the row is itself focus-within.
        */}
        <div
          className={cn(
            "flex items-center justify-end gap-0.5 transition-opacity",
            editing
              ? "opacity-100"
              // `group-focus-within/row`, not a bare `focus-within`: clicking into the NAME
              // field is what should reveal the row's actions, and a local focus-within only
              // fires once focus is already on one of these buttons.
              : "opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={`${editing ? "Hide" : "Edit"} ${label} description`}
            aria-expanded={editing}
            onClick={() => setEditing((open) => !open)}
            className={cn(
              "flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors hover:bg-white/5 hover:text-white",
              // A description already written stays visible in the affordance, so an author
              // can tell a documented field from an undocumented one without opening each.
              editing || field.description.trim() ? "text-teal-400" : "text-white/45",
            )}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label={`Delete ${label}`}
            onClick={onDelete}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/45 transition-colors hover:bg-red-500/10 hover:text-red-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {editing ? (
        <div className="pb-2.5 pr-3" style={indent(depth)}>
          <p className="mb-1 font-mono text-[10px] uppercase tracking-[0.06em] text-zinc-500">Description</p>
          <textarea
            value={field.description}
            onChange={(event) => onChange({ description: event.target.value })}
            rows={2}
            placeholder={`Describe this ${named ? "variable" : "item"}'s purpose and expected values...`}
            aria-label={`${label} description`}
            className="w-full resize-y rounded-md border border-[#2A2A2E] bg-[#111113] px-3 py-2 text-[13px] leading-5 text-zinc-100 outline-none transition-colors placeholder:text-zinc-600 focus:border-teal-500/60"
          />
        </div>
      ) : null}

      {child && expanded ? (
        <>
          <FieldRows
            fields={field.children}
            onChange={(children) => onChange({ children })}
            depth={depth + 1}
            named={child.named}
            idPrefix={idPrefix}
            issueFor={issueFor}
          />
          <AddChildButton
            label={child.label}
            depth={depth + 1}
            onClick={() => onChange({ children: [...field.children, newExtractionField()] })}
          />
        </>
      ) : null}
    </div>
  );
}

function AddChildButton({
  label,
  depth,
  onClick,
}: {
  label: string;
  depth: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={indent(depth)}
      className="flex w-full cursor-pointer items-center gap-1.5 rounded-b-lg border-t border-[#212124] py-2 pr-3 text-left text-[13px] text-zinc-400 transition-colors hover:bg-white/[0.03] hover:text-teal-400"
    >
      <Plus className="h-3.5 w-3.5" />
      {label}
    </button>
  );
}
