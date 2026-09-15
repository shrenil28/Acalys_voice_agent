"use client";

import { useState } from "react";
import { Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { Checkbox, TextArea, TextInput } from "./tool-form";
import { useStableRowKeys } from "./stable-row-keys";
import {
  SCHEMA_PROPERTY_FORMATS,
  SCHEMA_PROPERTY_TYPES,
  createSchemaProperty,
  type SchemaBlock,
  type SchemaProperty,
  type SchemaPropertyType,
} from "@/types/acalys-tool";

/**
 * The property editor shared by Parameters, Headers and a schema-mode Body:
 * an Add Property button, the lock toggle, and either the empty state or the
 * open property form.
 *
 * `levels` enables nesting (Tool parameters only): how many levels, counting this one, a property may
 * still occupy. An object gets child properties and an array an item definition while a level remains;
 * strings get a pattern and a format. Without it the builder stays flat, as SIP headers must.
 */
export function SchemaBuilder({
  block,
  onChange,
  emptyHint = "Click “Add Property” to define tool parameters.",
  showDefaultValue = false,
  levels,
  showLock = true,
}: {
  block: SchemaBlock;
  onChange: (block: SchemaBlock) => void;
  emptyHint?: string;
  /** Request-body schemas let a property carry a fixed default. */
  showDefaultValue?: boolean;
  levels?: number;
  /** Nested objects follow the Tool's lock, so only the top level shows it. */
  showLock?: boolean;
}) {
  const [draft, setDraft] = useState<SchemaProperty | null>(null);
  // Keyed so a property row survives the server replacing a new property's id on autosave.
  const propertyKeys = useStableRowKeys(block.properties);

  const commit = () => {
    if (!draft) return;
    const exists = block.properties.some((p) => p.id === draft.id);
    onChange({
      ...block,
      properties: exists
        ? block.properties.map((p) => (p.id === draft.id ? draft : p))
        : [...block.properties, draft],
    });
    setDraft(null);
  };

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setDraft(createSchemaProperty())}
          className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Property
        </button>
      </div>

      {showLock ? (
        <Checkbox
          checked={block.locked}
          onChange={(v) => onChange({ ...block, locked: v })}
          label="Lock schema (no additional properties)"
        />
      ) : null}

      {draft ? (
        <PropertyForm
          property={draft}
          showDefaultValue={showDefaultValue}
          levels={levels}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onApply={commit}
        />
      ) : null}

      {/* The open form replaces the empty state rather than sitting above it. */}
      {block.properties.length === 0 && !draft ? (
        <div className="rounded-lg border border-zinc-800 py-12 text-center">
          <SlidersHorizontal className="mx-auto h-8 w-8 text-white/20" />
          <p className="mt-3 text-sm font-semibold text-white">No parameters defined</p>
          <p className="mt-1 text-xs text-white/40">{emptyHint}</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {block.properties.map((property, index) => (
            <li
              key={propertyKeys[index]}
              className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
            >
              <button
                type="button"
                onClick={() => setDraft(property)}
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <span className="block truncate text-sm font-medium text-white">
                  {property.name || "Untitled property"}
                  {property.required ? <span className="ml-1 text-red-500">*</span> : null}
                </span>
                <span className="block truncate text-xs text-white/40">
                  {typeSummary(property)}
                  {property.description ? ` · ${property.description}` : ""}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Delete ${property.name || "property"}`}
                onClick={() =>
                  onChange({
                    ...block,
                    properties: block.properties.filter((p) => p.id !== property.id),
                  })
                }
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "object (3 properties)", "array of string", "string" -- what a collapsed row holds. */
function typeSummary(property: SchemaProperty): string {
  if (property.type === "object" && property.properties?.length) {
    return `object (${property.properties.length} ${property.properties.length === 1 ? "property" : "properties"})`;
  }
  if (property.type === "array" && property.items) return `array of ${property.items.type}`;
  return property.type;
}

/** Changing type drops what only the old type could carry, so nothing hidden is published. */
function withType(property: SchemaProperty, type: SchemaPropertyType): SchemaProperty {
  const next: SchemaProperty = { ...property, type };
  if (type !== "object") delete next.properties;
  if (type !== "array") delete next.items;
  if (type !== "string") {
    delete next.pattern;
    delete next.format;
  }
  return next;
}

function PropertyForm({
  property,
  showDefaultValue,
  levels,
  onChange,
  onCancel,
  onApply,
}: {
  property: SchemaProperty;
  showDefaultValue: boolean;
  levels: number | undefined;
  onChange: (property: SchemaProperty) => void;
  onCancel: () => void;
  onApply: () => void;
}) {
  return (
    <div className="space-y-4 rounded-lg border border-zinc-800 bg-neutral-900 p-4">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <p className="mb-1.5 text-sm font-medium text-white">Name</p>
          <TextInput
            value={property.name}
            onChange={(v) => onChange({ ...property, name: v })}
            placeholder="Property key"
            ariaLabel="Property name"
          />
        </div>
        <div>
          <p className="mb-1.5 text-sm font-medium text-white">Type</p>
          <Dropdown
            value={property.type}
            options={SCHEMA_PROPERTY_TYPES.map((t) => ({ value: t, label: t }))}
            onChange={(v) => onChange(withType(property, v as SchemaPropertyType))}
            ariaLabel="Property type"
          />
        </div>
      </div>

      <PropertyDetails
        property={property}
        showDefaultValue={showDefaultValue}
        levels={levels}
        onChange={onChange}
      />

      <div className="flex items-center justify-between border-t border-zinc-800 pt-4">
        <Checkbox
          checked={property.required}
          onChange={(v) => onChange({ ...property, required: v })}
          label="Required"
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-md px-3 py-1.5 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onApply}
            className="cursor-pointer rounded-md bg-teal-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}

/** Everything below name and type: shared by a property and an array's item definition. */
function PropertyDetails({
  property,
  showDefaultValue,
  levels,
  onChange,
}: {
  property: SchemaProperty;
  showDefaultValue: boolean;
  levels: number | undefined;
  onChange: (property: SchemaProperty) => void;
}) {
  const nesting = levels !== undefined;
  const canNest = nesting && levels > 1;

  return (
    <>
      {showDefaultValue ? (
        <div>
          <p className="text-sm font-medium text-white">Default Value</p>
          <p className="mb-1.5 mt-1 text-xs text-white/40">Default or fixed value for this property</p>
          <TextInput
            value={property.defaultValue}
            onChange={(v) => onChange({ ...property, defaultValue: v })}
            placeholder="Property default value"
            ariaLabel="Property default value"
          />
        </div>
      ) : null}

      <div>
        <p className="mb-1.5 text-sm font-medium text-white">Description</p>
        <TextArea
          value={property.description}
          onChange={(v) => onChange({ ...property, description: v })}
          placeholder="Property description (optional)"
          ariaLabel="Property description"
          rows={2}
        />
      </div>

      {nesting && property.type === "string" ? (
        <div className="grid grid-cols-2 gap-4">
          <div>
            <p className="text-sm font-medium text-white">Pattern</p>
            <p className="mb-1.5 mt-1 text-xs text-white/40">A regular expression the value must match</p>
            <TextInput
              value={property.pattern ?? ""}
              onChange={(v) => {
                const next: SchemaProperty = { ...property, pattern: v };
                if (!v) delete next.pattern;
                onChange(next);
              }}
              placeholder="^[A-Z]{3}-\d{4}$"
              ariaLabel="Property pattern"
            />
          </div>
          <div>
            <p className="text-sm font-medium text-white">Format</p>
            <p className="mb-1.5 mt-1 text-xs text-white/40">Guidance for the model, not enforced</p>
            <Dropdown
              value={property.format ?? ""}
              options={[{ value: "", label: "None" }, ...SCHEMA_PROPERTY_FORMATS.map((f) => ({ value: f, label: f }))]}
              onChange={(v) => {
                const next: SchemaProperty = { ...property, format: v };
                if (!v) delete next.format;
                onChange(next);
              }}
              ariaLabel="Property format"
            />
          </div>
        </div>
      ) : null}

      {nesting && property.type === "object" ? (
        <div>
          <p className="text-sm font-medium text-white">Properties</p>
          {canNest ? (
            <div className="mt-2 border-l border-zinc-800 pl-4">
              <SchemaBuilder
                block={{ properties: property.properties ?? [], locked: false }}
                onChange={(block) => onChange({ ...property, properties: block.properties })}
                emptyHint="Click “Add Property” to define this object's properties."
                levels={levels - 1}
                showLock={false}
              />
            </div>
          ) : (
            <p className="mt-1 text-xs text-white/40">Parameters nest at most 5 levels, so this object takes any properties.</p>
          )}
        </div>
      ) : null}

      {nesting && property.type === "array" ? (
        <div>
          <p className="text-sm font-medium text-white">Items</p>
          {canNest ? (
            <div className="mt-2 space-y-4 border-l border-zinc-800 pl-4">
              <div>
                <p className="mb-1.5 text-xs text-white/40">Every item in the list is a</p>
                <Dropdown
                  value={property.items?.type ?? ""}
                  options={[{ value: "", label: "Any value" }, ...SCHEMA_PROPERTY_TYPES.map((t) => ({ value: t, label: t }))]}
                  onChange={(v) => {
                    const next = { ...property };
                    if (!v) delete next.items;
                    else next.items = withType(property.items ?? { ...createSchemaProperty(), name: "item" }, v as SchemaPropertyType);
                    onChange(next);
                  }}
                  ariaLabel="Item type"
                />
              </div>
              {property.items ? (
                <PropertyDetails
                  property={property.items}
                  showDefaultValue={false}
                  levels={levels - 1}
                  onChange={(items) => onChange({ ...property, items })}
                />
              ) : null}
            </div>
          ) : (
            <p className="mt-1 text-xs text-white/40">Parameters nest at most 5 levels, so this list takes any items.</p>
          )}
        </div>
      ) : null}

      <div>
        <p className="text-sm font-medium text-white">Enum Values</p>
        {property.enumValues.length === 0 ? (
          <p className="mt-1 text-xs text-white/40">No enum values defined</p>
        ) : (
          <div className="mt-2 space-y-2">
            {property.enumValues.map((value, i) => (
              <div key={i} className="flex items-center gap-2">
                <TextInput
                  value={value}
                  onChange={(v) =>
                    onChange({
                      ...property,
                      enumValues: property.enumValues.map((x, j) => (j === i ? v : x)),
                    })
                  }
                  placeholder="Enter enum value"
                  ariaLabel={`Enum value ${i + 1}`}
                />
                <button
                  type="button"
                  aria-label={`Delete enum value ${i + 1}`}
                  onClick={() =>
                    onChange({
                      ...property,
                      enumValues: property.enumValues.filter((_, j) => j !== i),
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
        <button
          type="button"
          onClick={() => onChange({ ...property, enumValues: [...property.enumValues, ""] })}
          className="mt-2 flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Value
        </button>
      </div>
    </>
  );
}
