"use client";

/**
 * Manage → API Keys.
 *
 * Two sections, one per scope. Tokens render masked until revealed; the
 * restriction summary under a key is what the create dialog collected, so an
 * unrestricted key reads "All domains allowed" rather than showing nothing.
 */

import { useState } from "react";
import Link from "next/link";
import { Check, Copy, Eye, EyeOff, KeyRound, Lock, PlusCircle, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { NewApiKeyModal } from "./NewApiKeyModal";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { useApiKeys } from "@/features/api-keys/use-api-keys";
import { apiKeyTitle, type ApiKey, type ApiKeyScope } from "@/types/acalys-api-key";

const SECTIONS: { scope: ApiKeyScope; title: string; subtitle: string }[] = [
  { scope: "private", title: "Private API Keys", subtitle: "Server-side API access" },
  { scope: "public", title: "Public API Keys", subtitle: "Client-side SDK access" },
];

export function ApiKeysView() {
  const { keys, hydrated, createKey, deleteKey } = useApiKeys();
  const [adding, setAdding] = useState<ApiKeyScope | null>(null);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">API Keys</h1>

        <Link
          href="/"
          aria-label="Open Composer"
          className="ml-auto flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <span className="relative flex h-5 w-5 items-center justify-center">
            <span
              aria-hidden
              className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
            />
            <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
          </span>
          Composer
        </Link>
      </div>

      {/* Nothing renders until storage is read, so the seeded pair can't flash. */}
      {!hydrated ? (
        <div className="grow" />
      ) : (
        <div className="hide-scrollbar grow overflow-y-auto px-4 py-6">
          <div className="mx-auto w-full max-w-[895px] space-y-8">
            {SECTIONS.map((section) => (
              <section key={section.scope}>
                <div className="flex items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-white/70">
                    <Lock className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-[15px] font-semibold text-white">{section.title}</h2>
                    <p className="text-xs text-white/45">{section.subtitle}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAdding(section.scope)}
                    className="flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
                  >
                    <PlusCircle className="h-4 w-4" />
                    Add Key
                  </button>
                </div>

                <div className="mt-3 space-y-3">
                  {keys
                    .filter((key) => key.scope === section.scope)
                    .map((key) => (
                      <KeyCard key={key.id} apiKey={key} onDelete={() => deleteKey(key.id)} />
                    ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}

      {adding ? (
        <NewApiKeyModal
          scope={adding}
          onClose={() => setAdding(null)}
          onCreate={createKey}
        />
      ) : null}
    </div>
  );
}

function KeyCard({ apiKey, onDelete }: { apiKey: ApiKey; onDelete: () => void }) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(apiKey.token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be denied; the reveal button still shows the token.
    }
  };

  const assistantNames =
    apiKey.allowedAssistants.length === 0
      ? "All Assistants allowed"
      : apiKey.allowedAssistants
          .map((id) => METRICS_ASSISTANTS.find((a) => a.id === id)?.name ?? "Unknown")
          .join(", ");

  // The seeded public key shows its summary; a private key only once restricted.
  const showSummary =
    apiKey.scope === "public" ||
    apiKey.allowedOrigins.length > 0 ||
    apiKey.allowedAssistants.length > 0;

  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900/60 p-4">
      <h3 className="text-sm font-semibold text-white">{apiKeyTitle(apiKey)}</h3>

      <div className="mt-3 flex items-center gap-3 border-b border-zinc-800/70 pb-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-white/70">
          <KeyRound className="h-4 w-4" />
        </span>

        <span className="min-w-0 flex-1">
          {revealed ? (
            <span className="block truncate font-mono text-sm text-white/85">{apiKey.token}</span>
          ) : (
            <span aria-label="Hidden token" className="block truncate text-sm tracking-[0.25em] text-white/45">
              {"•".repeat(30)}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1">
          <IconButton
            label={revealed ? "Hide token" : "Reveal token"}
            onClick={() => setRevealed((v) => !v)}
          >
            {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </IconButton>
          <IconButton label={copied ? "Copied" : "Copy token"} onClick={copy}>
            {copied ? <Check className="h-4 w-4 text-teal-400" /> : <Copy className="h-4 w-4" />}
          </IconButton>
          <IconButton label={`Delete ${apiKeyTitle(apiKey)}`} onClick={onDelete} danger>
            <Trash2 className="h-4 w-4" />
          </IconButton>
        </span>
      </div>

      {showSummary ? (
        <dl className="mt-3 space-y-1.5 text-sm">
          <SummaryRow
            label="Origins"
            value={
              apiKey.allowedOrigins.length === 0
                ? "All domains allowed"
                : apiKey.allowedOrigins.join(", ")
            }
          />
          <SummaryRow label="Assistants" value={assistantNames} />
          {apiKey.scope === "public" ? (
            <SummaryRow
              label="Transient Assistants"
              value={apiKey.transientAssistants ? "Allowed" : "Not allowed"}
            />
          ) : null}
        </dl>
      ) : null}
    </div>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt className="shrink-0 font-medium text-white/85">{label}:</dt>
      <dd className="min-w-0 truncate text-white/45">{value}</dd>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/45 transition-colors",
        danger ? "hover:bg-rose-500/10 hover:text-rose-300" : "hover:bg-white/5 hover:text-white",
      )}
    >
      {children}
    </button>
  );
}
