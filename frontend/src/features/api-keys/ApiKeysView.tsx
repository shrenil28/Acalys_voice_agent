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
import { scopeOf, useApiKeys } from "@/features/api-keys/use-api-keys";
import type { OrganizationApiKey } from "@/lib/api/api-keys";
import type { ApiKeyScope } from "@/types/acalys-api-key";

const SECTIONS: { scope: ApiKeyScope; title: string; subtitle: string }[] = [
  { scope: "private", title: "Private API Keys", subtitle: "Server-side API access" },
  { scope: "public", title: "Public API Keys", subtitle: "Client-side SDK access" },
];

export function ApiKeysView() {
  const { keys, status, createKey, revokeKey, reload, secretFor } = useApiKeys();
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

      {status.kind === "loading" ? (
        <div className="grow" />
      ) : status.kind === "error" ? (
        <div className="grow px-4 py-6">
          <div className="mx-auto w-full max-w-[895px] rounded-lg border border-zinc-800 px-4 py-8 text-center" role="alert">
            <p className="text-sm text-white">Could not load API keys</p>
            <p className="mt-1 text-sm text-white/45">{status.message}</p>
            <button
              type="button"
              onClick={reload}
              className="mt-3 inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
            >
              Retry
            </button>
          </div>
        </div>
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
                    .filter((key) => scopeOf(key) === section.scope)
                    .map((key) => (
                      <KeyCard
                        key={key.id}
                        apiKey={key}
                        secret={secretFor(key.id)}
                        onRevoke={() => void revokeKey(key.id)}
                      />
                    ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}

      {status.kind === "failed" ? (
        <p className="px-4 pb-4 text-center text-sm text-rose-300" role="alert">{status.message}</p>
      ) : null}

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

/**
 * One key.
 *
 * The secret is shown only when this session created the key: the server discloses it once
 * and stores only `prefix`, so there is nothing to reveal for a key that already existed.
 * The old always-revealable token was possible only because the page was inventing keys
 * locally. Everything else about the card is unchanged.
 */
function KeyCard({
  apiKey,
  secret,
  onRevoke,
}: {
  apiKey: OrganizationApiKey;
  secret: string | undefined;
  onRevoke: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const revoked = apiKey.revokedAt !== null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret ?? apiKey.prefix);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be denied; the value is still selectable on screen.
    }
  };

  const assistantNames =
    apiKey.allowedAssistants.length === 0
      ? "All Assistants allowed"
      : apiKey.allowedAssistants
          .map((id) => METRICS_ASSISTANTS.find((a) => a.id === id)?.name ?? "Unknown")
          .join(", ");

  // Restriction summary appears when it has something to say: a public key, or a key that was
  // actually restricted. An unrestricted private key showed no summary before, and printing
  // three rows of "All domains allowed / All Assistants allowed / Never used" on every card is
  // what made the list dense enough to be harder to scan than the version it replaced.
  const showSummary =
    scopeOf(apiKey) === "public" ||
    apiKey.allowedOrigins.length > 0 ||
    apiKey.allowedAssistants.length > 0 ||
    apiKey.lastUsedAt !== null;

  return (
    <div className={cn("rounded-lg border border-zinc-800 bg-neutral-900/60 p-4", revoked && "opacity-60")}>
      <h3 className="text-sm font-semibold text-white">
        {apiKey.name}
        {revoked ? <span className="ml-2 text-xs font-normal text-white/45">Revoked</span> : null}
      </h3>

      <div className="mt-3 flex items-center gap-3 border-b border-zinc-800/70 pb-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-white/70">
          <KeyRound className="h-4 w-4" />
        </span>

        <span className="min-w-0 flex-1">
          {secret && revealed ? (
            <span className="block truncate font-mono text-sm text-white/85">{secret}</span>
          ) : (
            <span aria-label="Hidden key" className="block truncate text-sm tracking-[0.25em] text-white/45">
              {"•".repeat(30)}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1">
          {secret ? (
            <IconButton
              label={revealed ? "Hide key" : "Reveal key"}
              onClick={() => setRevealed((v) => !v)}
            >
              {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </IconButton>
          ) : null}
          <IconButton label={copied ? "Copied" : secret ? "Copy key" : "Copy key prefix"} onClick={copy}>
            {copied ? <Check className="h-4 w-4 text-teal-400" /> : <Copy className="h-4 w-4" />}
          </IconButton>
          {revoked ? null : (
            <IconButton label={`Revoke ${apiKey.name}`} onClick={onRevoke} danger>
              <Trash2 className="h-4 w-4" />
            </IconButton>
          )}
        </span>
      </div>

      {secret ? (
        <p className="mt-3 text-xs text-teal-300" role="status">
          Copy this key now. It is shown only once and cannot be retrieved again.
        </p>
      ) : null}

      {showSummary ? (
        <dl className="mt-3 space-y-1.5 text-sm">
          <SummaryRow
            label="Origins"
            value={apiKey.allowedOrigins.length === 0 ? "All domains allowed" : apiKey.allowedOrigins.join(", ")}
          />
          <SummaryRow label="Assistants" value={assistantNames} />
          <SummaryRow
            label="Last used"
            value={apiKey.lastUsedAt ? new Date(apiKey.lastUsedAt).toLocaleString() : "Never used"}
          />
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
