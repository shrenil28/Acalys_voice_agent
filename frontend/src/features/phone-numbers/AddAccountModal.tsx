"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { CredentialFieldsForm } from "./CredentialFieldsForm";
import { TextField } from "./phone-number-fields";
import { PHONE_PROVIDERS } from "./phone-number-providers";
import { accountCredentialFields, buildAccountCredentials } from "./provider-account-fields";
import { fetchProviderCatalog } from "@/lib/api/catalog";
import { messageOf } from "@/lib/api/client";

/**
 * Add a carrier account without importing a number. Only carriers the server says are available
 * for registration are offered (the same gate the import dialog uses), and the carrier checks the
 * credentials before anything is stored: a rejection stores nothing. Values live only in state.
 */
export function AddAccountModal({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (provider: string, name: string, credentials: Record<string, unknown>) => Promise<void>;
}) {
  const [available, setAvailable] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [provider, setProvider] = useState("");
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !submitting.current) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    fetchProviderCatalog({ kind: "phone" }, controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      setAvailable(PHONE_PROVIDERS
        .map((definition) => definition.id as string)
        .filter((id) => accountCredentialFields(id) !== null
          && rows.some((row) => row.kind === "phone" && row.key === id && row.phoneNumberCapabilities?.registration.available === true)));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setAvailable([]);
      setLoadError(messageOf(cause));
    });
    return () => controller.abort();
  }, []);

  const fields = provider ? accountCredentialFields(provider) ?? [] : [];
  const submit = async () => {
    if (submitting.current) return;
    if (provider === "") { setError("Choose a provider."); return; }
    if (name.trim() === "") { setError("Enter a name for this account."); return; }
    const built = buildAccountCredentials(provider, values);
    if (!built.ok) { setError(built.message); return; }
    submitting.current = true; setBusy(true); setError(null);
    try {
      await onCreate(provider, name.trim(), built.credentials);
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
        aria-label="Add provider account"
        onClick={(event) => event.stopPropagation()}
        className="modal-rise-in relative flex max-h-full w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex items-start gap-3 border-b border-zinc-800 px-6 py-4">
          <div className="min-w-0 grow">
            <h2 className="text-base font-medium text-white">Add provider account</h2>
            <p className="mt-1 text-sm text-white/50">
              Connect a carrier account before importing numbers from it. The carrier checks the credentials first;
              if it rejects them, nothing is saved.
            </p>
          </div>
          <button type="button" aria-label="Close" disabled={busy} onClick={onClose} className="cursor-pointer rounded-md p-1 text-white/50 hover:text-white disabled:opacity-40">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="hide-scrollbar flex min-h-0 grow flex-col gap-4 overflow-y-auto px-6 py-5">
          {loadError ? <p role="alert" className="text-sm text-rose-300">Could not check which providers are available: {loadError}</p> : null}
          <div>
            <span className="mb-2 block text-sm font-medium text-white">Provider</span>
            <Dropdown
              value={provider}
              options={(available ?? []).map((id) => ({ value: id, label: PHONE_PROVIDERS.find((definition) => definition.id === id)?.shortLabel ?? id }))}
              onChange={(value) => { setProvider(value); setValues({}); setError(null); }}
              ariaLabel="Provider"
              placeholder={available === null ? "Loading…" : "Select a provider"}
              emptyText="No provider is available for new accounts in this deployment."
              triggerClassName="h-10 border-zinc-800 bg-neutral-900 hover:border-zinc-700"
            />
          </div>
          {provider ? (
            <>
              <TextField id="add-account-name" label="Account name" value={name} placeholder="e.g. Vonage India" hint="Shown in your list; unique per provider." onChange={setName} />
              <CredentialFieldsForm
                idPrefix="add"
                fields={fields}
                values={values}
                onChange={(id, value) => setValues((prev) => ({ ...prev, [id]: value }))}
              />
            </>
          ) : null}
          {error ? <p role="alert" className="text-sm text-rose-300">{error}</p> : null}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-6 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="h-8 cursor-pointer rounded-md px-3 text-sm text-white/70 hover:text-white disabled:opacity-40">Cancel</button>
          <button
            type="button"
            disabled={busy || provider === ""}
            onClick={() => void submit()}
            className="h-8 cursor-pointer rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? "Checking…" : "Add account"}
          </button>
        </div>
      </div>
    </div>
  );
}
