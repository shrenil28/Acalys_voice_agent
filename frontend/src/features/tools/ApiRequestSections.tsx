"use client";

import { CaseSensitive, Info, Lock, Plus } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { SchemaBuilder } from "./SchemaBuilder";
import { AddButton, LinkButton, ResponseBodyCard, RowDelete } from "./FunctionSections";
import { Checkbox, TextArea, TextInput } from "./tool-form";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import {
  HTTP_METHODS,
  STATIC_BODY_FIELD_TYPES,
  createHttpHeader,
  createResponseAlias,
  createStaticBodyField,
  type AcalysTool,
  type FunctionConfig,
  type StaticBodyFieldType,
} from "@/types/acalys-tool";

/**
 * apiRequest replaces the generic Tool Settings card with its own Base
 * Configuration, then reuses the request-shaped cards the function tool
 * already defines.
 */
export function ApiRequestSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const fn = tool.fn;
  const set = (updates: Partial<FunctionConfig>) => onChange({ fn: { ...fn, ...updates } });
  // Keyed so a row being edited survives the server replacing a new row's id on autosave.
  const headerKeys = useStableRowKeys(fn.headers);
  const fieldKeys = useStableRowKeys(fn.staticBodyFields);
  const aliasKeys = useStableRowKeys(fn.aliases);

  return (
    <>
      <ToolCard
        title="Base Configuration"
        description="Configure the tool name, URL, and HTTP method"
      >
        <div className="space-y-5">
          <div>
            <p className="text-sm font-medium text-white">Tool Name</p>
            <p className="mb-2 mt-1 text-xs text-white/40">
              The tool name that will be used internally for this API request.
            </p>
            <TextInput
              value={tool.name}
              onChange={(v) => onChange({ name: v })}
              placeholder="e.g., getUserData, sendNotification"
              ariaLabel="Tool name"
            />
          </div>

          <div>
            <p className="text-sm font-medium text-white">Description</p>
            <p className="mb-2 mt-1 text-xs text-white/40">
              A clear description helps the AI understand when and how to use this tool
              effectively.
            </p>
            <TextArea
              value={tool.description}
              onChange={(v) => onChange({ description: v })}
              placeholder="Describe what this API tool does and when it should be used..."
              ariaLabel="Tool description"
            />
          </div>

          <div>
            <p className="text-sm font-medium text-white">
              Request URL <span className="text-red-500">*</span>
            </p>
            <p className="mb-2 mt-1 text-xs text-white/40">
              The endpoint URL where the API request will be sent. Must use HTTPS.
            </p>
            <TextArea
              value={fn.requestUrl}
              onChange={(v) => set({ requestUrl: v })}
              placeholder="https://www.acalys.ai"
              ariaLabel="Request URL"
              rows={1}
            />
          </div>

          <div>
            <p className="text-sm font-medium text-white">
              Request HTTP Method <span className="text-red-500">*</span>
            </p>
            <p className="mb-2 mt-1 text-xs text-white/40">
              The HTTP method to use for the request.
            </p>
            <Dropdown
              value={fn.httpMethod}
              options={HTTP_METHODS.map((m) => ({ value: m, label: m }))}
              onChange={(v) => set({ httpMethod: v })}
              ariaLabel="Request HTTP method"
            />
          </div>
        </div>
      </ToolCard>

      <ToolCard title="Authorization" description="Configure authentication for API requests">
        <div className="flex items-start justify-between gap-4">
          <p className="text-sm text-white/60">
            Select a custom credential to authenticate API requests
          </p>
          <LinkButton label="Add New" />
        </div>

        <p className="mb-1.5 mt-4 text-sm font-medium text-white">Credential</p>
        <Dropdown
          value={fn.credential}
          options={[{ value: "none", label: "No authentication" }]}
          onChange={(v) => set({ credential: v })}
          ariaLabel="Credential"
        />

        <div className="mt-3 rounded-lg border border-zinc-800 py-10 text-center">
          <Lock className="mx-auto h-7 w-7 text-white/25" />
          <p className="mt-3 text-sm font-semibold text-white">No custom credentials available</p>
          <p className="mt-1 text-xs text-white/40">
            Create a custom credential to authenticate your API requests.
          </p>
          <div className="mt-4 flex justify-center">
            <LinkButton label="Create Credential" />
          </div>
        </div>
      </ToolCard>

      <ToolCard
        title="Request Headers"
        description="Custom headers to include with the request"
        count={fn.headers.length}
      >
        <button
          type="button"
          onClick={() => set({ headers: [...fn.headers, createHttpHeader()] })}
          className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-2.5 text-sm font-medium text-teal-400 transition-colors hover:bg-zinc-800"
        >
          <Plus className="h-4 w-4" />
          Add Header
        </button>

        {fn.headers.length === 0 ? (
          <div className="mt-3 rounded-lg border border-zinc-800 py-10 text-center">
            <CaseSensitive className="mx-auto h-8 w-8 text-white/20" />
            <p className="mt-3 text-sm text-white/70">No headers configured</p>
            <p className="mt-1 text-xs text-white/40">
              Click &quot;Add Header&quot; to add custom headers
            </p>
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            {fn.headers.map((header, index) => (
              <div key={headerKeys[index]} className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={header.name}
                    onChange={(v) =>
                      set({
                        headers: fn.headers.map((h) => (h.id === header.id ? { ...h, name: v } : h)),
                      })
                    }
                    placeholder="Header Name"
                    ariaLabel="Header name"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={header.value}
                    onChange={(v) =>
                      set({
                        headers: fn.headers.map((h) =>
                          h.id === header.id ? { ...h, value: v } : h,
                        ),
                      })
                    }
                    placeholder="Value"
                    ariaLabel="Header value"
                  />
                </div>
                <RowDelete
                  label="Delete header"
                  onClick={() => set({ headers: fn.headers.filter((h) => h.id !== header.id) })}
                />
              </div>
            ))}
          </div>
        )}
      </ToolCard>

      <ToolCard
        title="Request Body"
        description="Define the structure of your request body using the schema builder"
      >
        <SchemaBuilder
          block={tool.parameters}
          onChange={(parameters) => onChange({ parameters })}
          showDefaultValue
        />
      </ToolCard>

      <ToolCard
        title="Static Body Fields"
        description="Key-value pairs always sent in the request body. Values support Liquid templates."
        action={
          <AddButton
            label="Add Field"
            onClick={() =>
              set({ staticBodyFields: [...fn.staticBodyFields, createStaticBodyField()] })
            }
          />
        }
      >
        {fn.staticBodyFields.length === 0 ? (
          <p className="rounded-lg border border-zinc-800 px-4 py-4 text-center text-sm text-white/50">
            No static body fields configured. Click &quot;Add Field&quot; to add one.
          </p>
        ) : (
          <div className="rounded-lg border border-zinc-800">
            <div className="grid grid-cols-[1fr_140px_1fr_40px] gap-3 border-b border-zinc-800 px-4 py-2 text-xs font-medium text-white/50">
              <span>Key</span>
              <span>Type</span>
              <span>Value</span>
              <span />
            </div>
            {fn.staticBodyFields.map((field, index) => (
              <div
                key={fieldKeys[index]}
                className="grid grid-cols-[1fr_140px_1fr_40px] items-center gap-3 px-4 py-2"
              >
                <TextInput
                  value={field.key}
                  onChange={(v) =>
                    set({
                      staticBodyFields: fn.staticBodyFields.map((f) =>
                        f.id === field.id ? { ...f, key: v } : f,
                      ),
                    })
                  }
                  placeholder="key"
                  ariaLabel="Field key"
                />
                <Dropdown
                  value={field.type}
                  options={STATIC_BODY_FIELD_TYPES.map((t) => ({ value: t, label: t }))}
                  onChange={(v) =>
                    set({
                      staticBodyFields: fn.staticBodyFields.map((f) =>
                        f.id === field.id ? { ...f, type: v as StaticBodyFieldType } : f,
                      ),
                    })
                  }
                  ariaLabel="Field type"
                />
                <VariableTemplateEditor
                  value={field.value}
                  onChange={(v) =>
                    set({
                      staticBodyFields: fn.staticBodyFields.map((f) =>
                        f.id === field.id ? { ...f, value: v } : f,
                      ),
                    })
                  }
                  placeholder="Value or {{ variable }}"
                  ariaLabel="Field value"
                  rows={1}
                  className="min-h-9 w-full resize-y rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus:border-teal-500/60"
                />
                <RowDelete
                  label="Delete field"
                  onClick={() =>
                    set({ staticBodyFields: fn.staticBodyFields.filter((f) => f.id !== field.id) })
                  }
                />
              </div>
            ))}
          </div>
        )}
      </ToolCard>

      <ToolCard
        title="Encryption Settings"
        description="Configure which request body fields should be encrypted"
      >
        <p className="flex items-start gap-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs leading-5 text-blue-100/80">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Specify JSON paths to encrypt in the request body before sending. This requires a
            credential with an encryption plan configured. Use dot notation for nested paths (e.g.,{" "}
            <code className="font-mono text-white/80">user.ssn</code>,{" "}
            <code className="font-mono text-white/80">payment.cardNumber</code>).
          </span>
        </p>

        <div className="mt-4 flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-white">Encrypted Paths</p>
            <p className="mt-1 text-xs text-white/40">
              Paths in the request body to encrypt before sending
            </p>
          </div>
          <AddButton
            label="Add Path"
            onClick={() => set({ encryptedPaths: [...fn.encryptedPaths, ""] })}
          />
        </div>

        {fn.encryptedPaths.length === 0 ? (
          <p className="mt-3 rounded-lg border border-zinc-800 px-4 py-4 text-center text-sm text-white/50">
            No encrypted paths configured. Click &quot;Add Path&quot; to specify fields to encrypt.
          </p>
        ) : (
          <div className="mt-3 space-y-2">
            {fn.encryptedPaths.map((path, i) => (
              <div key={i} className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={path}
                    onChange={(v) =>
                      set({ encryptedPaths: fn.encryptedPaths.map((p, j) => (j === i ? v : p)) })
                    }
                    placeholder="e.g., user.ssn or payment.cardNumber"
                    ariaLabel={`Encrypted path ${i + 1}`}
                  />
                </div>
                <RowDelete
                  label={`Delete path ${i + 1}`}
                  onClick={() =>
                    set({ encryptedPaths: fn.encryptedPaths.filter((_, j) => j !== i) })
                  }
                />
              </div>
            ))}
          </div>
        )}
      </ToolCard>

      <ResponseBodyCard fn={fn} set={set} />

      <ToolCard
        title="Aliases"
        description="Define aliases for response fields to map them to different names in the workflow."
        action={
          <AddButton
            label="Add Alias"
            onClick={() => set({ aliases: [...fn.aliases, createResponseAlias()] })}
          />
        }
      >
        {fn.aliases.length === 0 ? (
          <p className="rounded-lg border border-zinc-800 px-4 py-4 text-center text-sm text-white/50">
            No aliases configured. Click &quot;Add Alias&quot; to add one.
          </p>
        ) : (
          <div className="space-y-2">
            {fn.aliases.map((alias, index) => (
              <div key={aliasKeys[index]} className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={alias.from}
                    onChange={(v) =>
                      set({
                        aliases: fn.aliases.map((a) => (a.id === alias.id ? { ...a, from: v } : a)),
                      })
                    }
                    placeholder="Original field name (e.g., user_id)"
                    ariaLabel="Original field name"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <TextInput
                    value={alias.to}
                    onChange={(v) =>
                      set({
                        aliases: fn.aliases.map((a) => (a.id === alias.id ? { ...a, to: v } : a)),
                      })
                    }
                    placeholder="Alias name (e.g., customerId)"
                    ariaLabel="Alias name"
                  />
                </div>
                <RowDelete
                  label="Delete alias"
                  onClick={() => set({ aliases: fn.aliases.filter((a) => a.id !== alias.id) })}
                />
              </div>
            ))}

            <p className="pt-1 text-xs text-white/40">
              The following ({fn.responseVariables.length}) variables will be extracted from the
              response body if they&apos;re returned:
            </p>
          </div>
        )}
      </ToolCard>
    </>
  );
}

/** Unused import guard — keeps the checkbox helper referenced for future rows. */
export const __apiRequestFormHelpers = { Checkbox };
