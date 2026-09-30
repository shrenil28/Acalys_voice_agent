"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { TextField } from "./phone-number-fields";
import { accountCredentialFields, accountFieldId, buildAccountCredentials } from "./provider-account-fields";
import { messageOf } from "@/lib/api/client";
import type { TelephonyProviderAccount } from "@/types/telephony-provider-account";

/**
 * Replace a carrier account's credentials. The old ones are never shown and cannot be kept, so
 * every field is entered again; the carrier checks the new set before anything is replaced, and a
 * rejection leaves the current credentials in place. Values live only in this component's state.
 */
export function ReplaceCredentialsModal({
  account,
  onClose,
  onReplace,
}: {
  account: TelephonyProviderAccount;
  onClose: () => void;
  onReplace: (credentials: Record<string, unknown>) => Promise<void>;
}) {
  const fields = accountCredentialFields(account.provider) ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !submitting.current) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    if (submitting.current) return;
    const built = buildAccountCredentials(account.provider, values);
    if (!built.ok) { setError(built.message); return; }
    submitting.current = true; setBusy(true); setError(null);
    try {
      await onReplace(built.credentials);
      setValues({});
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
    } finally { submitting.current = false; setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]" onClick={() => { if (!busy) onClose(); }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Replace credentials for ${account.name}`}
        onClick={(event) => event.stopPropagation()}
        className="modal-rise-in relative flex max-h-full w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex items-start gap-3 border-b border-zinc-800 px-6 py-4">
          <div className="min-w-0 grow">
            <h2 className="text-base font-medium text-white">Replace credentials</h2>
            <p className="mt-1 text-sm text-white/50">
              {account.name}. Stored credentials are never shown, so enter every field again. The carrier checks
              the new set first; if it is rejected, your current credentials stay in place.
            </p>
          </div>
          <button type="button" aria-label="Close" disabled={busy} onClick={onClose} className="cursor-pointer rounded-md p-1 text-white/50 hover:text-white disabled:opacity-40">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="hide-scrollbar flex min-h-0 grow flex-col gap-4 overflow-y-auto px-6 py-5">
          {fields.map((field) => {
            const id = accountFieldId(field);
            return field.options ? (
              <div key={id}>
                <span className="mb-2 block text-sm font-medium text-white">{field.label}</span>
                <Dropdown
                  value={values[id] ?? ""}
                  options={field.options}
                  onChange={(value) => setValues((prev) => ({ ...prev, [id]: value }))}
                  ariaLabel={field.label}
                  placeholder={field.placeholder}
                  triggerClassName="h-10 border-zinc-800 bg-neutral-900 hover:border-zinc-700"
                />
                {field.hint ? <p className="mt-2 text-xs text-white/40">{field.hint}</p> : null}
              </div>
            ) : (
              <TextField
                key={id}
                id={`replace-${id}`}
                label={field.label}
                type={field.secret ? "password" : "text"}
                value={values[id] ?? ""}
                placeholder={field.placeholder}
                hint={field.hint}
                onChange={(value) => setValues((prev) => ({ ...prev, [id]: value }))}
              />
            );
          })}
          {error ? <p role="alert" className="text-sm text-rose-300">{error}</p> : null}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-6 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="h-8 cursor-pointer rounded-md px-3 text-sm text-white/70 hover:text-white disabled:opacity-40">Cancel</button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit()}
            className="h-8 cursor-pointer rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? "Checking…" : "Replace credentials"}
          </button>
        </div>
      </div>
    </div>
  );
}
