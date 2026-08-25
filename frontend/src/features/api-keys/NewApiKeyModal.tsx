"use client";

/**
 * "New Private/Public API Key".
 *
 * One dialog for both scopes — they differ only in the title and in the
 * transient-assistant switch, which is meaningless for a server-side key.
 */

import { useEffect, useState } from "react";
import { KeyRound, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { MultiSelect } from "@/components/dashboard/MultiSelect";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { emptyApiKeyDraft, type ApiKeyDraft, type ApiKeyScope } from "@/types/acalys-api-key";

const ASSISTANT_OPTIONS = METRICS_ASSISTANTS.map((a) => ({
  id: a.id,
  label: a.name,
  description: a.id,
}));

export function NewApiKeyModal({
  scope,
  onClose,
  onCreate,
}: {
  scope: ApiKeyScope;
  onClose: () => void;
  /**
   * Creation now reaches the server, so it is asynchronous and can fail. The dialog stays
   * open on failure with the user's input intact, rather than closing over an error.
   */
  onCreate: (draft: ApiKeyDraft) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<ApiKeyDraft>(() => emptyApiKeyDraft(scope));
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [originDraft, setOriginDraft] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const set = <K extends keyof ApiKeyDraft>(key: K, value: ApiKeyDraft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  const named = draft.name.trim() !== "";
  const label = scope === "private" ? "Private" : "Public";

  const commitOrigin = () => {
    const url = originDraft.trim();
    if (url === "" || draft.allowedOrigins.includes(url)) return;
    set("allowedOrigins", [...draft.allowedOrigins, url]);
    setOriginDraft("");
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`New ${label} API Key`}
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in flex max-h-full w-full max-w-[415px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex shrink-0 items-start gap-3 px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-white/70">
            <KeyRound className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-white">New {label} API Key</h2>
            <p className="mt-0.5 text-xs text-white/45">Add a new API Key to restrict access</p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="hide-scrollbar flex-1 overflow-y-auto px-5 pb-5">
          <label htmlFor="key-name" className="mb-2 block text-sm font-medium text-white">
            Name
          </label>
          <input
            id="key-name"
            autoFocus
            value={draft.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder="API Key Name"
            aria-invalid={!named}
            className={cn(
              "h-10 w-full rounded-md border bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500",
              named ? "border-zinc-800 hover:border-zinc-700 focus:border-teal-500/60" : "border-red-500/80",
            )}
          />
          {!named ? (
            <p className="mt-2 flex items-center gap-1.5 text-sm text-red-400">
              <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
              Token Name is a required field
            </p>
          ) : null}

          <div className="mt-5">
            <span className="block text-sm font-medium text-white">Allowed Origins</span>
            <p className="mt-1 text-xs text-white/45">
              This token will be restricted to only these URLs
            </p>
            {draft.allowedOrigins.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {draft.allowedOrigins.map((origin) => (
                  <span
                    key={origin}
                    className="flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-xs text-white"
                  >
                    {origin}
                    <button
                      type="button"
                      aria-label={`Remove ${origin}`}
                      onClick={() =>
                        set("allowedOrigins", draft.allowedOrigins.filter((o) => o !== origin))
                      }
                      className="cursor-pointer text-white/50 transition-colors hover:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <input
              value={originDraft}
              onChange={(e) => setOriginDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitOrigin();
                }
              }}
              onBlur={commitOrigin}
              placeholder="Add allowed URLs"
              aria-label="Allowed Origins"
              className="mt-2 h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60"
            />
          </div>

          <div className="mt-5">
            <span className="block text-sm font-medium text-white">Allowed Assistants</span>
            <p className="mb-2 mt-1 text-xs leading-5 text-white/45">
              Restrict the token to selected assistants only. Leave empty for all assistants.
            </p>
            <MultiSelect
              value={draft.allowedAssistants}
              options={ASSISTANT_OPTIONS}
              placeholder="Select Assistants"
              ariaLabel="Select Assistants"
              onChange={(v) => set("allowedAssistants", v)}
            />
          </div>

          {scope === "public" ? (
            <div className="mt-5 flex items-center justify-between gap-4 rounded-lg border border-zinc-800 p-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white">Transient Assistant</p>
                <p className="mt-1 text-xs text-white/45">
                  Allow transient assistants when creating a call
                </p>
              </div>
              <Toggle
                on={draft.transientAssistants}
                onChange={(v) => set("transientAssistants", v)}
                label="Transient Assistant"
              />
            </div>
          ) : null}

          {failure ? (
            <p className="mt-4 text-sm text-rose-300" role="alert">{failure}</p>
          ) : null}

          <button
            type="button"
            disabled={!named || creating}
            onClick={() => {
              setFailure(null);
              setCreating(true);
              void onCreate(draft)
                .then(() => onClose())
                .catch((error: unknown) => {
                  // Kept open with the input intact: the key was not created, and closing
                  // would leave the user unsure whether it had been.
                  setFailure(error instanceof Error ? error.message : "Could not create the key.");
                })
                .finally(() => setCreating(false));
            }}
            className="mt-5 h-11 w-full cursor-pointer rounded-md bg-teal-600 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {creating ? "Creating…" : `Create ${label} Token`}
          </button>
        </div>
      </div>
    </div>
  );
}
