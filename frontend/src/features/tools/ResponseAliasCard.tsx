"use client";

import { Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { TextInput } from "./tool-form";
import { createResponseAlias, type FunctionConfig, type ResponseAlias } from "@/types/acalys-tool";

/**
 * The Aliases card shared by Function and API Request Tools. A row either copies a response path
 * (`from`) or renders an expression over the variables extracted from this response; the two are
 * exclusive, so switching mode clears the other source rather than publishing both.
 */
export function ResponseAliasCard({
  fn,
  set,
}: {
  fn: FunctionConfig;
  set: (updates: Partial<FunctionConfig>) => void;
}) {
  // Keyed so a row being edited survives the server replacing a new row's id on autosave.
  const aliasKeys = useStableRowKeys(fn.aliases);
  const update = (id: string, patch: (alias: ResponseAlias) => ResponseAlias) =>
    set({ aliases: fn.aliases.map((a) => (a.id === id ? patch(a) : a)) });

  return (
    <ToolCard
      title="Aliases"
      description="Define aliases for response fields to map them to different names in the workflow."
      action={
        <button
          type="button"
          onClick={() => set({ aliases: [...fn.aliases, createResponseAlias()] })}
          className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Alias
        </button>
      }
    >
      {fn.aliases.length === 0 ? (
        <p className="rounded-lg border border-zinc-800 px-4 py-4 text-center text-sm text-white/50">
          No aliases configured. Click &quot;Add Alias&quot; to add one.
        </p>
      ) : (
        <div className="space-y-2">
          {fn.aliases.map((alias, index) => {
            const isExpression = alias.expression !== undefined;
            return (
              <div key={aliasKeys[index]} className="flex items-center gap-3">
                <div className="inline-flex shrink-0 rounded-md border border-zinc-800 bg-neutral-900 p-0.5">
                  {(["path", "expression"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={isExpression === (mode === "expression")}
                      onClick={() =>
                        update(alias.id, (a) => {
                          if (mode === "expression") return { ...a, from: "", expression: a.expression ?? "" };
                          const rest: ResponseAlias = { ...a };
                          delete rest.expression;
                          return rest;
                        })
                      }
                      className={cn(
                        "cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors",
                        isExpression === (mode === "expression") ? "bg-zinc-800 text-teal-400" : "text-white/60 hover:text-white",
                      )}
                    >
                      {mode === "path" ? "Path" : "Expression"}
                    </button>
                  ))}
                </div>
                <div className="min-w-0 flex-1">
                  {isExpression ? (
                    <TextInput
                      value={alias.expression ?? ""}
                      onChange={(v) => update(alias.id, (a) => ({ ...a, expression: v }))}
                      placeholder="{{ first_name }} {{ last_name }}"
                      ariaLabel="Alias expression"
                    />
                  ) : (
                    <TextInput
                      value={alias.from}
                      onChange={(v) => update(alias.id, (a) => ({ ...a, from: v }))}
                      placeholder="Original field name (e.g., user_id)"
                      ariaLabel="Original field name"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={alias.to}
                    onChange={(v) => update(alias.id, (a) => ({ ...a, to: v }))}
                    placeholder="Alias name (e.g., customerId)"
                    ariaLabel="Alias name"
                  />
                </div>
                <button
                  type="button"
                  aria-label="Delete alias"
                  onClick={() => set({ aliases: fn.aliases.filter((a) => a.id !== alias.id) })}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            );
          })}

          <p className="pt-1 text-xs text-white/40">
            An expression uses only variables extracted from this response and must resolve every value
            it names, or the extraction fails. The following ({fn.responseVariables.length}) variables will
            be extracted from the response body if they&apos;re returned:
          </p>
        </div>
      )}
    </ToolCard>
  );
}
