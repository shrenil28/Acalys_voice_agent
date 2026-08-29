"use client";

import { useMemo, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import { admitWebCall, createWebCall, type WebRuntimeAdmission } from "@/lib/api/calls";

export function TestCallVariablesDialog({
  target,
  requiredVariables,
  onClose,
  onConnected,
  onError,
}: {
  target: { assistantId: string } | { squadId: string };
  requiredVariables: readonly string[];
  onClose: () => void;
  onConnected: (callId: string, admission: WebRuntimeAdmission) => void;
  /**
   * Where a failure is reported.
   *
   * The dialog used to render its own red banner inside the scroll area, so a message like
   * "the Assistant must have a published version" could be scrolled out of sight, and said
   * nothing about where to go next. Raising it lets one notification surface handle every
   * failure the same way.
   */
  onError: (title: string, message: string) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(requiredVariables.map((name) => [name, ""])));
  const [extraName, setExtraName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const missing = useMemo(() => requiredVariables.filter((name) => !values[name]?.trim()), [requiredVariables, values]);

  const start = async () => {
    if (missing.length) return;
    setSubmitting(true);
    try {
      const call = await createWebCall(target, values);
      let admission: WebRuntimeAdmission | null = null;
      for (let attempt = 0; attempt < 20 && !admission; attempt += 1) {
        try {
          admission = await admitWebCall(call.id);
        } catch (caught) {
          if (!(caught instanceof AcalysApiError) || caught.status !== 409 || !caught.retryable) throw caught;
          await new Promise((resolve) => globalThis.setTimeout(resolve, Math.min(250 + attempt * 100, 1_000)));
        }
      }
      if (!admission) throw new Error("The call runtime did not become ready in time.");
      onConnected(call.id, admission);
    } catch (caught) {
      onError("Could not start the call", messageOf(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-label="Test call variables" className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl">
        <div className="flex items-start justify-between border-b border-zinc-800 p-5">
          <div><h2 className="text-base font-semibold text-white">Test call variables</h2><p className="mt-1 text-sm text-white/50">These values are sent as call-start <span className="font-mono">assistantOverrides.variableValues</span>.</p></div>
          <button type="button" aria-label="Close" onClick={onClose} className="rounded p-1 text-white/45 hover:bg-white/5 hover:text-white"><X className="h-4 w-4" /></button>
        </div>
        <div className="max-h-[55vh] space-y-3 overflow-y-auto p-5">
          {Object.keys(values).length === 0 ? <p className="text-sm text-white/45">No external variables were detected. You can still add optional test values.</p> : null}
          {Object.entries(values).map(([name, value]) => (
            <label key={name} className="grid grid-cols-[170px_1fr_32px] items-center gap-2">
              <span className="truncate font-mono text-xs text-teal-300">{name}{requiredVariables.includes(name) ? <span className="text-red-300"> *</span> : null}</span>
              <input aria-label={`${name} test value`} autoFocus={name === requiredVariables[0]} value={value} onChange={(event) => setValues((current) => ({ ...current, [name]: event.target.value }))} className="h-10 rounded-md border border-zinc-800 bg-black px-3 text-sm text-white outline-none focus:border-teal-500" />
              <button type="button" disabled={requiredVariables.includes(name)} aria-label={`Remove ${name}`} onClick={() => setValues((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== name)))} className="flex h-8 w-8 items-center justify-center rounded text-white/35 hover:bg-red-500/10 hover:text-red-300 disabled:opacity-20"><Trash2 className="h-3.5 w-3.5" /></button>
            </label>
          ))}
          <div className="flex gap-2 border-t border-zinc-800 pt-3">
            <input aria-label="Optional variable name" value={extraName} onChange={(event) => setExtraName(event.target.value)} placeholder="optional_variable" className="h-9 flex-1 rounded-md border border-zinc-800 bg-black px-3 font-mono text-xs text-white outline-none focus:border-teal-500" />
            <button type="button" disabled={!/^[A-Za-z_][A-Za-z0-9_]*$/.test(extraName) || Object.hasOwn(values, extraName)} onClick={() => { setValues((current) => ({ ...current, [extraName]: "" })); setExtraName(""); }} className="flex h-9 items-center gap-1 rounded-md border border-zinc-700 px-3 text-xs text-white disabled:opacity-35"><Plus className="h-3.5 w-3.5" /> Add</button>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-800 p-4">
          <button type="button" onClick={onClose} className="h-10 rounded-md border border-zinc-700 px-4 text-sm text-white/75">Cancel</button>
          <button type="button" disabled={submitting || missing.length > 0} onClick={() => void start()} className="h-10 rounded-md bg-teal-700 px-5 text-sm font-semibold text-white hover:bg-teal-600 disabled:opacity-50">{submitting ? "Starting…" : "Start web call"}</button>
        </div>
      </div>
    </div>
  );
}
