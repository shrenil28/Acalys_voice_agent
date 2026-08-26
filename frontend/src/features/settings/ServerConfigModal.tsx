"use client";

/**
 * The Server Configuration dialog, reached from the Integrations card.
 *
 * It opens on the "Add Custom Credential" prompt and swaps to the credential
 * form in place — the same dialog, two states, matching the capture.
 */

import { useEffect, useState } from "react";
import { Check, PlusCircle, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { CREDENTIAL_AUTH_TYPES } from "./integrations-data";
import { SETTINGS_INPUT } from "./SettingsShell";
import { useServerCredentials } from "./use-credentials";
import type { CreateCredentialInput } from "@/lib/api/credentials";

export function ServerConfigModal({ onClose }: { onClose: () => void }) {
  const { credentials, status, create, remove, reload } = useServerCredentials();
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [authType, setAuthType] = useState("oauth2");
  const [name, setName] = useState("");
  const [tokenUrl, setTokenUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [scope, setScope] = useState("");
  const [encryption, setEncryption] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not while a save is in flight. The request would still create the credential after
      // the dialog had gone, with no success or failure ever shown -- and the secret the user
      // typed is not recoverable from anywhere if they have to guess whether it worked.
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  // `saving` is a dependency so the handler sees the current value rather than closing over
  // the initial false for the dialog's lifetime.
  }, [onClose, saving]);

  /**
   * Build the request for the chosen authentication type.
   *
   * Only the fields that type actually collects are sent. The one secret input is reused
   * across types in the form -- it is labelled Client Secret, Signing Secret or Token -- so
   * this is where that single control becomes the correct field for the request.
   */
  const buildInput = (): CreateCredentialInput => {
    if (authType === "hmac") {
      return { kind: "hmac", name, signingSecret: clientSecret, encryptionEnabled: encryption };
    }
    if (authType === "bearer") {
      return { kind: "bearer", name, token: clientSecret, encryptionEnabled: encryption };
    }
    return { kind: "oauth2", name, tokenUrl, clientId, clientSecret, scope, encryptionEnabled: encryption };
  };

  const save = () => {
    setFailure(null);
    setSaving(true);
    void create(buildInput())
      .then(() => {
        setAdding(false);
        setName("");
        setTokenUrl("");
        setClientId("");
        setClientSecret("");
        setScope("");
        setEncryption(false);
      })
      .catch((error: unknown) => {
        // The dialog stays open with the input intact. Closing over a failure would leave
        // the user unsure whether the credential exists, and the secret they typed is not
        // recoverable from anywhere if the form is discarded.
        setFailure(error instanceof Error ? error.message : "Could not save the credential.");
      })
      .finally(() => setSaving(false));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={saving ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Server Configuration"
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in flex max-h-full w-full max-w-[600px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex shrink-0 items-start gap-3 px-6 py-5">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-white">Server Configuration</h2>
            <p className="mt-1 text-sm text-white/45">
              Configure custom server credentials and authentication.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            disabled={saving}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="hide-scrollbar flex-1 overflow-y-auto px-6 pb-6">
          {status.kind === "error" ? (
            <div className="mb-4 rounded-lg border border-zinc-800 px-4 py-6 text-center" role="alert">
              <p className="text-sm text-white">Could not load credentials</p>
              <p className="mt-1 text-sm text-white/45">{status.message}</p>
              <button
                type="button"
                onClick={reload}
                className="mt-3 h-9 cursor-pointer rounded-md border border-zinc-700 px-4 text-sm text-white transition-colors hover:bg-zinc-800"
              >
                Retry
              </button>
            </div>
          ) : null}

          {status.kind === "failed" ? (
            <p className="mb-4 text-sm text-rose-300" role="alert">{status.message}</p>
          ) : null}

          {credentials.length > 0 ? (
            <ul className="mb-4 space-y-2">
              {credentials.map((credential) => (
                <li
                  key={credential.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-white">
                      {credential.name || "Untitled credential"}
                    </span>
                    <span className="block truncate text-xs text-white/40">
                      {CREDENTIAL_AUTH_TYPES.find((t) => t.id === credential.kind)?.label ??
                        credential.kind}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Delete ${credential.name || "credential"}`}
                    onClick={() => void remove(credential.id)}
                    className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {!adding ? (
            <div className="rounded-lg border border-zinc-800">
              <div className="p-5">
                <h3 className="text-sm font-semibold text-white">Add Custom Credential</h3>
                <p className="mt-1 text-sm text-white/45">
                  Create a new custom credential for API authentication
                </p>
              </div>
              <div className="border-t border-zinc-800 p-3">
                <button
                  type="button"
                  onClick={() => setAdding(true)}
                  className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
                >
                  <PlusCircle className="h-4 w-4" />
                  Add Custom Credential
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-zinc-800">
              <div className="border-b border-zinc-800 p-5">
                <h3 className="text-sm font-semibold text-white">New Custom Credential</h3>
                <p className="mt-1 text-sm text-white/45">
                  Configure authentication for custom API endpoints
                </p>
              </div>

              <div className="p-5">
                <div className="flex justify-end">
                  <div className="w-[160px]">
                    <span className="mb-2 block text-right text-xs text-white/70">
                      Authentication Type
                    </span>
                    <FilterSelect
                      value={authType}
                      options={CREDENTIAL_AUTH_TYPES}
                      placeholder="Authentication Type"
                      clearable={false}
                      align="right"
                      onChange={(v) => v && setAuthType(v)}
                    />
                  </div>
                </div>

                <Labeled label="Credential Name">
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Enter Credential Name"
                    aria-label="Credential Name"
                    className={SETTINGS_INPUT}
                  />
                </Labeled>

                {authType === "oauth2" ? (
                  <>
                    <Labeled label="Token URL">
                      <input
                        value={tokenUrl}
                        onChange={(e) => setTokenUrl(e.target.value)}
                        placeholder="Enter Token URL"
                        aria-label="Token URL"
                        className={SETTINGS_INPUT}
                      />
                    </Labeled>
                    <Labeled label="Client ID">
                      <input
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        placeholder="Enter Client ID"
                        aria-label="Client ID"
                        className={SETTINGS_INPUT}
                      />
                    </Labeled>
                    <Labeled label="Client Secret">
                      <input
                        type="password"
                        value={clientSecret}
                        onChange={(e) => setClientSecret(e.target.value)}
                        placeholder="Enter Client Secret"
                        aria-label="Client Secret"
                        className={SETTINGS_INPUT}
                      />
                    </Labeled>
                    <Labeled label="Scope">
                      <input
                        value={scope}
                        onChange={(e) => setScope(e.target.value)}
                        placeholder="Enter Scope"
                        aria-label="Scope"
                        className={SETTINGS_INPUT}
                      />
                    </Labeled>
                  </>
                ) : (
                  <Labeled label={authType === "hmac" ? "Signing Secret" : "Token"}>
                    <input
                      type="password"
                      value={clientSecret}
                      onChange={(e) => setClientSecret(e.target.value)}
                      placeholder={authType === "hmac" ? "Enter Signing Secret" : "Enter Token"}
                      aria-label={authType === "hmac" ? "Signing Secret" : "Token"}
                      className={SETTINGS_INPUT}
                    />
                  </Labeled>
                )}

                <div className="mt-5">
                  <span className="mb-2 block text-sm font-medium text-white">Enable Encryption</span>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={encryption}
                    onClick={() => setEncryption((v) => !v)}
                    className="flex cursor-pointer items-center gap-2.5 text-sm text-white/70"
                  >
                    <span
                      className={cn(
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
                        encryption ? "border-teal-500 bg-teal-600 text-white" : "border-zinc-700",
                      )}
                    >
                      {encryption ? <Check className="h-3 w-3" /> : null}
                    </span>
                    {encryption ? "Enabled" : "Disabled"}
                  </button>
                </div>

                {failure ? (
                  <p className="mt-4 text-sm text-rose-300" role="alert">{failure}</p>
                ) : null}

                <div className="mt-6 flex items-center justify-end gap-3">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setAdding(false)}
                    className="h-9 cursor-pointer rounded-md border border-zinc-700 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={save}
                    className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {saving ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mt-4">
      <span className="mb-2 block text-sm font-medium text-white">{label}</span>
      {children}
    </div>
  );
}
