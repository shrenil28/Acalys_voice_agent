"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { SchemaBuilder } from "./SchemaBuilder";
import type { AcalysTool, SchemaBlock } from "@/types/acalys-tool";

/** Tool types whose Tool Settings card carries the Async / Strict options. */
const TYPES_WITH_OPTIONS = new Set(["sipRequest", "handoff", "function", "apiRequest"]);

export function hasExecutionOptions(apiType: string) {
  return TYPES_WITH_OPTIONS.has(apiType);
}

/** Types that replace the generic Tool Settings card with one of their own. */
export function hasOwnSettingsCard(apiType: string) {
  return apiType === "apiRequest";
}

/**
 * Async / Strict. These live inside the Tool Settings card rather than in a
 * card of their own, so this renders bare fields.
 */
export function OptionsFields({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  return (
    <div>
      <p className="mb-3 text-sm font-medium text-white">Options</p>
      <div className="space-y-4">
        <ToggleRow
          label="Async"
          hint="Tool executes asynchronously"
          on={tool.async}
          onChange={(v) => onChange({ async: v })}
        />
        <ToggleRow
          label="Strict"
          hint="Enforces strict parameter validation. Requires all properties to be marked as required and schema locked."
          on={tool.strict}
          onChange={(v) => onChange({ strict: v })}
        />
      </div>
    </div>
  );
}

/** The Parameters card with its Visual / JSON switch. */
export function ParametersCard({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  return (
    <ToolCard title="Parameters" description="Define the parameters your tool accepts">
      <SchemaEditor
        block={tool.parameters}
        onChange={(parameters) => onChange({ parameters })}
      />
    </ToolCard>
  );
}

export function SchemaEditor({
  block,
  onChange,
}: {
  block: SchemaBlock;
  onChange: (block: SchemaBlock) => void;
}) {
  const [mode, setMode] = useState<"visual" | "json">("visual");
  const [json, setJson] = useState("");
  const [error, setError] = useState<string | null>(null);

  const schemaJson = JSON.stringify(
    {
      type: "object",
      properties: Object.fromEntries(
        block.properties.map((p) => [
          p.name || "property",
          {
            type: p.type,
            ...(p.description ? { description: p.description } : {}),
            ...(p.enumValues.length ? { enum: p.enumValues } : {}),
          },
        ]),
      ),
      required: block.properties.filter((p) => p.required).map((p) => p.name),
    },
    null,
    2,
  );

  return (
    <div className="space-y-3">
      <div className="inline-flex rounded-md border border-zinc-800 bg-neutral-900 p-0.5">
        {(["visual", "json"] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              if (m === "json") setJson(schemaJson);
              setError(null);
              setMode(m);
            }}
            className={cn(
              "cursor-pointer rounded px-6 py-1.5 text-sm font-medium transition-colors",
              mode === m ? "bg-zinc-800 text-teal-400" : "text-white/60 hover:text-white",
            )}
          >
            {m === "json" ? "JSON" : "Visual"}
          </button>
        ))}
      </div>

      {mode === "visual" ? (
        <SchemaBuilder block={block} onChange={onChange} />
      ) : (
        <div className="space-y-3">
          <textarea
            value={json}
            onChange={(e) => setJson(e.target.value)}
            spellCheck={false}
            aria-label="Parameters JSON"
            rows={16}
            className="w-full rounded-md border border-zinc-800 bg-black/40 p-3 font-mono text-xs leading-5 text-teal-100/90 outline-none focus:border-teal-500/60"
          />
          {error ? <p className="text-xs text-red-400">{error}</p> : null}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setJson(schemaJson);
                setError(null);
              }}
              className="cursor-pointer rounded-md px-3 py-1.5 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                try {
                  JSON.parse(json);
                  setError(null);
                  setMode("visual");
                } catch {
                  setError("That isn't valid JSON.");
                }
              }}
              className="cursor-pointer rounded-md bg-teal-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ToggleRow({
  label,
  hint,
  on,
  onChange,
}: {
  label: string;
  hint: string;
  on: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="text-sm font-medium text-white">{label}</p>
        <p className="mt-1 text-xs text-white/40">{hint}</p>
      </div>
      <Toggle on={on} onChange={onChange} label={label} />
    </div>
  );
}
