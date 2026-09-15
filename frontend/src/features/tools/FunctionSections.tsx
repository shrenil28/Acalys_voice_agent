"use client";

import { useState } from "react";
import {
  ArrowUpRight,
  Braces,
  Clock,
  Globe,
  Info,
  Lock,
  Network,
  Pencil,
  Plus,
  Trash2,
  Unplug,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown, Slider, Toggle } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { ParametersCard } from "./ToolExecutionSections";
import { Checkbox, TextArea, TextInput } from "./tool-form";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import {
  DEFAULT_TOOL_RETRY_POLICY,
  NO_SHARED_CONTEXT,
  STATIC_BODY_FIELD_TYPES,
  TOOL_CALL_PROTOCOL_OPTIONS,
  type SharedToolContext,
  type ToolCallProtocol,
  type ToolRetryPolicy,
  createHttpHeader,
  createResponseAlias,
  createResponseVariable,
  createStaticBodyField,
  type AcalysTool,
  type FunctionConfig,
  type StaticBodyFieldType,
} from "@/types/acalys-tool";

/** Server Settings, Static Body Fields, Response Body and Aliases. */
export function FunctionSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const fn = tool.fn;
  const set = (updates: Partial<FunctionConfig>) => onChange({ fn: { ...fn, ...updates } });
  // Keyed so a row being edited survives the server replacing a new row's id on autosave.
  const fieldKeys = useStableRowKeys(fn.staticBodyFields);
  const aliasKeys = useStableRowKeys(fn.aliases);

  return (
    <>
      <ParametersCard tool={tool} onChange={onChange} />

      <ServerSettingsCard tool={tool} onChange={onChange} />

      <ToolCard
        title="Static Body Fields"
        description="Key-value pairs always sent in the request body. Values support Liquid templates."
        action={
          <AddButton
            label="Add Field"
            onClick={() => set({ staticBodyFields: [...fn.staticBodyFields, createStaticBodyField()] })}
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

      {tool.async ? (
        <p
          role="note"
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100/90"
        >
          This Tool runs asynchronously: its result never returns to the conversation, so response
          variables and aliases are not used. Publishing refuses them — remove any listed below.
        </p>
      ) : null}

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

/** The Response Body table, with a per-row description that opens on ✎. */
export function ResponseBodyCard({
  fn,
  set,
}: {
  fn: FunctionConfig;
  set: (updates: Partial<FunctionConfig>) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  // Keyed so a variable being typed survives the server replacing a new variable's id on autosave.
  const variableKeys = useStableRowKeys(fn.responseVariables);

  const update = (id: string, updates: Partial<FunctionConfig["responseVariables"][number]>) =>
    set({
      responseVariables: fn.responseVariables.map((v) => (v.id === id ? { ...v, ...updates } : v)),
    });

  return (
    <ToolCard
        title="Response Body"
        description="Assign dynamic variables extracted from the API response data."
        icon={
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-white/60">
            <Braces className="h-4 w-4" />
          </span>
        }
      >
        <div className="rounded-lg border border-zinc-800">
          <div className="grid grid-cols-[1fr_140px_110px_80px] gap-3 border-b border-zinc-800 px-4 py-2 text-xs font-medium text-white/50">
            <span>Variable</span>
            <span>Type</span>
            <span>Required</span>
            <span>Actions</span>
          </div>

          {fn.responseVariables.map((variable, index) => (
            <div key={variableKeys[index]} className="border-b border-zinc-800/60 last:border-b-0">
              <div className="grid grid-cols-[1fr_140px_110px_80px] items-center gap-3 px-4 py-2">
                <input
                  value={variable.name}
                  onChange={(e) => update(variable.id, { name: e.target.value })}
                  placeholder="Variable"
                  aria-label="Variable name"
                  className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/50"
                />
                <Dropdown
                  value={variable.type}
                  options={STATIC_BODY_FIELD_TYPES.map((t) => ({ value: t, label: t }))}
                  onChange={(v) => update(variable.id, { type: v as StaticBodyFieldType })}
                  ariaLabel="Variable type"
                />
                <Checkbox
                  checked={variable.required}
                  onChange={(v) => update(variable.id, { required: v })}
                  label="Required"
                />
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Edit variable description"
                    onClick={() => setEditing(editing === variable.id ? null : variable.id)}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <RowDelete
                    label="Delete variable"
                    onClick={() =>
                      set({
                        responseVariables: fn.responseVariables.filter((v) => v.id !== variable.id),
                      })
                    }
                  />
                </div>
              </div>

              {editing === variable.id ? (
                <div className="px-4 pb-3">
                  <p className="mb-1.5 text-sm font-medium text-white">Description</p>
                  <TextArea
                    value={variable.description}
                    onChange={(v) => update(variable.id, { description: v })}
                    placeholder={`Describe this ${variable.name || "Variable"}'s purpose and expected values...`}
                    ariaLabel="Variable description"
                    rows={2}
                  />
                </div>
              ) : null}
            </div>
          ))}

          <button
            type="button"
            onClick={() =>
              set({ responseVariables: [...fn.responseVariables, createResponseVariable()] })
            }
            className="flex w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white"
          >
            <Plus className="h-4 w-4" />
            Add Property
          </button>
        </div>
    </ToolCard>
  );
}

export function IconField({
  icon,
  label,
  hint,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-white/60">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-white">{label}</p>
        <p className="mb-2 mt-1 text-xs text-white/40">{hint}</p>
        {children}
      </div>
    </div>
  );
}

export function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
    >
      <Plus className="h-3.5 w-3.5" />
      {label}
    </button>
  );
}

/** Actions that would leave the app — inert until those pages exist. */
export function LinkButton({ label }: { label: string }) {
  return (
    <button
      type="button"
      className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
    >
      <Plus className="h-3.5 w-3.5" />
      {label}
      <ArrowUpRight className="h-3 w-3 opacity-50" />
    </button>
  );
}

export function RowDelete({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        "flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md",
        "text-white/50 transition-colors hover:bg-white/5 hover:text-red-400",
      )}
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
}

/** Server URL, timeout, auth, headers, static IPs and encryption. */
export function ServerSettingsCard({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const fn = tool.fn;
  const set = (updates: Partial<FunctionConfig>) => onChange({ fn: { ...fn, ...updates } });
  const protocol: ToolCallProtocol = fn.protocol ?? "direct";
  const shared: SharedToolContext = fn.sharedContext ?? NO_SHARED_CONTEXT;
  const share = (updates: Partial<SharedToolContext>) => set({ sharedContext: { ...shared, ...updates } });
  const maxTimeout = tool.async ? 300 : 60;
  const retry = fn.retryPolicy;
  const setRetry = (updates: Partial<ToolRetryPolicy>) => {
    if (!retry) return;
    const next = { ...retry, ...updates };
    // The ceiling can never sit below the base delay; the server refuses that, so the editor never offers it.
    set({ retryPolicy: { ...next, maxDelaySeconds: Math.max(next.maxDelaySeconds, next.baseDelaySeconds) } });
  };
  // Keyed so a header being typed survives the server replacing a new header's id on autosave.
  const headerKeys = useStableRowKeys(fn.headers);

  return (
      <ToolCard
        title="Server Settings"
        description="Configure your server URL and connection settings"
      >
        <div className="space-y-6">
          <IconField
            icon={<Globe className="h-4 w-4" />}
            label="Server URL"
            hint="Webhook and tool request endpoint."
          >
            <TextArea
              value={fn.serverUrl}
              onChange={(v) => set({ serverUrl: v })}
              placeholder="https://api.example.com/function"
              ariaLabel="Server URL"
              rows={2}
            />
          </IconField>

          {tool.apiType === "function" && (
            <IconField
              icon={<Braces className="h-4 w-4" />}
              label="Request format"
              hint="Direct sends the arguments as the request. An envelope sends the tool call with its context and reads the result for this call."
            >
              <Dropdown
                value={protocol}
                options={TOOL_CALL_PROTOCOL_OPTIONS}
                onChange={(v) =>
                  // The compatible format has no field for call variables, so that opt-in cannot carry over.
                  set(v === "compatible-tool-call-envelope" && shared.variables
                    ? { protocol: v, sharedContext: { ...shared, variables: false } }
                    : { protocol: v as ToolCallProtocol })
                }
                ariaLabel="Request format"
              />
              {protocol !== "direct" && (
                <div className="mt-3 space-y-2">
                  <p className="text-xs text-white/40">
                    Share with your server (never under HIPAA or privacy mode):
                  </p>
                  <Checkbox checked={shared.customer} onChange={(v) => share({ customer: v })} label="Customer details" />
                  <Checkbox checked={shared.phoneNumber} onChange={(v) => share({ phoneNumber: v })} label="Phone number" />
                  <Checkbox checked={shared.conversation} onChange={(v) => share({ conversation: v })} label="Conversation so far" />
                  {protocol === "tool-call-envelope" && (
                    <Checkbox checked={shared.variables} onChange={(v) => share({ variables: v })} label="Call variables" />
                  )}
                </div>
              )}
            </IconField>
          )}

          <IconField
            icon={<Clock className="h-4 w-4" />}
            label="Timeout"
            hint={tool.async ? "Server request timeout in seconds." : "Server request timeout in seconds. The caller waits, so at most 60 unless the Tool is async."}
          >
            <Slider
              value={fn.timeoutSec}
              min={1}
              max={maxTimeout}
              step={1}
              onChange={(v) => set({ timeoutSec: v })}
              minLabel="1 sec"
              maxLabel={`${maxTimeout} sec`}
              displayValue={String(fn.timeoutSec)}
              ariaLabel="Timeout in seconds"
            />
          </IconField>

          <IconField
            icon={<Clock className="h-4 w-4" />}
            label="Retries"
            hint={tool.async
              ? "Retries only a request that never reached your server, or a 429 or 5xx response, within the execution's timeout. A request that may already have acted is never sent again."
              : "Retries only a request that never reached your server, or a 429 or 5xx response. Every attempt fits inside the timeout above, so the caller never waits longer."}
          >
            <Checkbox
              checked={Boolean(retry)}
              onChange={(on) => set({ retryPolicy: on ? { ...DEFAULT_TOOL_RETRY_POLICY } : undefined })}
              label="Retry failed requests"
            />
            {retry && (
              <div className="mt-3 space-y-4">
                <Dropdown
                  value={retry.strategy}
                  options={[
                    { value: "fixed", label: "Fixed delay" },
                    { value: "exponential", label: "Exponential backoff" },
                  ]}
                  onChange={(v) => setRetry({ strategy: v as ToolRetryPolicy["strategy"] })}
                  ariaLabel="Retry strategy"
                />
                <Slider
                  value={retry.maxRetries}
                  min={0}
                  max={10}
                  step={1}
                  onChange={(v) => setRetry({ maxRetries: v })}
                  minLabel="0"
                  maxLabel="10"
                  displayValue={String(retry.maxRetries)}
                  ariaLabel="Maximum retries"
                />
                <Slider
                  value={retry.baseDelaySeconds}
                  min={1}
                  max={60}
                  step={1}
                  onChange={(v) => setRetry({ baseDelaySeconds: v })}
                  minLabel="1 sec"
                  maxLabel="60 sec"
                  displayValue={`${retry.baseDelaySeconds} sec`}
                  ariaLabel="Retry delay in seconds"
                />
                {retry.strategy === "exponential" && (
                  <Slider
                    value={retry.maxDelaySeconds}
                    min={retry.baseDelaySeconds}
                    max={600}
                    step={1}
                    onChange={(v) => setRetry({ maxDelaySeconds: v })}
                    minLabel={`${retry.baseDelaySeconds} sec`}
                    maxLabel="600 sec"
                    displayValue={`${retry.maxDelaySeconds} sec`}
                    ariaLabel="Maximum retry delay in seconds"
                  />
                )}
                <TextInput
                  value={retry.nonRetryableStatusCodes.join(", ")}
                  onChange={(v) => setRetry({
                    nonRetryableStatusCodes: [...new Set(v.split(/[\s,]+/).filter(Boolean).map(Number)
                      .filter((code) => Number.isInteger(code) && code >= 100 && code <= 599))],
                  })}
                  placeholder="Never retry these statuses, e.g. 503"
                  ariaLabel="Non-retryable status codes"
                />
              </div>
            )}
          </IconField>

          <div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-white">Authorization</p>
                <p className="mt-1 text-xs text-white/40">
                  Select a custom credential to authenticate API requests
                </p>
              </div>
              <LinkButton label="Add New" />
            </div>

            <p className="mb-1.5 mt-4 text-sm font-medium text-white">Credential</p>
            <Dropdown
              value={fn.credential}
              options={[{ value: "none", label: "No authentication" }]}
              onChange={(v) => set({ credential: v })}
              ariaLabel="Credential"
            />

            {/* No credentials exist until the API Keys page can create them. */}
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
          </div>

          <div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-white">HTTP Headers</p>
                <p className="mt-1 text-xs text-white/40">Custom headers to include in the request.</p>
              </div>
              <AddButton
                label="Add Header"
                onClick={() => set({ headers: [...fn.headers, createHttpHeader()] })}
              />
            </div>

            {fn.headers.length === 0 ? (
              <div className="mt-3 rounded-lg border border-zinc-800 py-10 text-center">
                <Unplug className="mx-auto h-7 w-7 text-white/25" />
                <p className="mt-3 text-sm font-semibold text-white">No Headers Configured</p>
                <p className="mt-1 text-xs text-white/40">
                  Use the Add Header button to add your first header.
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
                            headers: fn.headers.map((h) =>
                              h.id === header.id ? { ...h, name: v } : h,
                            ),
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
          </div>

          <div className="flex items-start justify-between gap-4">
            <div className="flex gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-white/60">
                <Network className="h-4 w-4" />
              </span>
              <div>
                <p className="text-sm font-medium text-white">Static IP Addresses</p>
                <p className="mt-1 text-xs text-white/40">
                  Route webhook requests through static IPs (167.150.224.0/23) for firewall
                  whitelisting.
                </p>
              </div>
            </div>
            <Toggle
              on={fn.staticIps}
              onChange={(v) => set({ staticIps: v })}
              label="Static IP addresses"
            />
          </div>

          <div className="rounded-lg border border-zinc-800 p-4">
            <p className="flex items-center gap-2 text-sm font-medium text-white">
              <Lock className="h-4 w-4 text-white/60" />
              Encryption Settings
            </p>

            <p className="mt-3 flex items-start gap-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs leading-5 text-blue-100/80">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Specify JSON paths to encrypt in the request body before sending. This requires a
                credential with an encryption plan configured. Use dot notation for nested paths
                (e.g., <code className="font-mono text-white/80">user.ssn</code>,{" "}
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
                No encrypted paths configured. Click &quot;Add Path&quot; to specify fields to
                encrypt.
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
          </div>
        </div>
      </ToolCard>
  );
}
