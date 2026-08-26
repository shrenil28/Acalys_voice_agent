"use client";

/**
 * The webhook configuration blocks, shared by General Settings' Server URL
 * card and the campaign wizard's "Webhook settings (optional)" panel.
 *
 * The two surfaces differ only in the timeout ceiling and in which extra
 * toggles they add underneath, so those are props rather than copies.
 */

import { Globe, Lock, Network, PlusCircle, Timer, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "@/components/dashboard/FilterSelect";

export type HttpHeader = { id: string; key: string; value: string };

export const WEBHOOK_INPUT =
  "h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60";

export function IconTile({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-white/70">
      {children}
    </span>
  );
}

export function EmptyBlock({
  icon,
  title,
  body,
  action,
  external,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: string;
  external?: boolean;
}) {
  return (
    <div className="mt-3 flex flex-col items-center justify-center rounded-lg border border-zinc-800 px-6 py-8 text-center">
      <span className="text-white/40">{icon}</span>
      <p className="mt-3 text-sm font-medium text-white">{title}</p>
      <p className="mt-1 text-sm text-white/45">{body}</p>
      {action ? (
        <button
          type="button"
          className="mt-4 flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
        >
          <PlusCircle className="h-4 w-4" />
          {action}
          {external ? <span aria-hidden className="text-xs text-white/40">↗</span> : null}
        </button>
      ) : null}
    </div>
  );
}

export function ServerUrlField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex gap-3">
      <IconTile>
        <Globe className="h-4 w-4" />
      </IconTile>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-white">Server URL</p>
        <p className="mt-0.5 text-xs text-white/45">The URL of your Acalys server.</p>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="https://api.example.com/function"
          aria-label="Server URL"
          rows={2}
          className="mt-2 w-full resize-y rounded-md border border-zinc-800 bg-neutral-900 px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60"
        />
      </div>
    </div>
  );
}

export function TimeoutField({
  value,
  onChange,
  max,
}: {
  value: number;
  onChange: (value: number) => void;
  /** 300 in org settings, 30 in the campaign wizard. */
  max: number;
}) {
  return (
    <div className="flex gap-3">
      <IconTile>
        <Timer className="h-4 w-4" />
      </IconTile>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-white">Timeout</p>
        <p className="mt-0.5 text-xs text-white/45">Server request timeout in seconds.</p>
        <div className="mt-3 flex items-center gap-3">
          <input
            type="range"
            min={1}
            max={max}
            value={value}
            onChange={(e) => onChange(Number(e.target.value))}
            aria-label="Timeout"
            className="h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-zinc-700 accent-teal-500"
          />
          <input
            type="number"
            min={1}
            max={max}
            value={value}
            onChange={(e) => onChange(Number(e.target.value))}
            aria-label="Timeout seconds"
            className="h-8 w-[70px] shrink-0 rounded-md border border-zinc-800 bg-neutral-900 px-2 text-sm text-white outline-none focus:border-teal-500/60"
          />
        </div>
        <div className="mt-1 flex justify-between text-xs text-white/35">
          <span>1 sec</span>
          <span>{max} sec</span>
        </div>
      </div>
    </div>
  );
}

export function AuthorizationBlock({
  credentials,
  value,
  onChange,
}: {
  /**
   * Non-secret options only: an id and a display name. The picker has never needed anything
   * else, and taking the full credential type is what let a secret-bearing object reach a
   * component that only renders a dropdown.
   */
  credentials: { id: string; name: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  // The picker offers only credentials eligible for this use. A credential attached earlier
  // may no longer qualify -- its capabilities changed, or it predates the filter -- and it
  // must still be shown as the current selection. Dropping it would render as "No
  // authentication" while the stored configuration still points at it, and the next save
  // would then detach it without anyone deciding to.
  const attachedButNotOffered =
    value !== "none" && !credentials.some((credential) => credential.id === value);

  const options = [
    { id: "none", label: "No authentication" },
    ...credentials.map((c) => ({ id: c.id, label: c.name || "Untitled credential" })),
    ...(attachedButNotOffered
      ? [{ id: value, label: "Currently attached (no longer offered for this use)" }]
      : []),
  ];

  return (
    <>
      <div className="mt-6 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Authorization</p>
          <p className="mt-1 text-sm text-white/45">
            Select a custom credential to authenticate API requests
          </p>
        </div>
        <span className="flex h-9 shrink-0 items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white">
          <PlusCircle className="h-4 w-4" />
          Add New
        </span>
      </div>

      <div className="mt-4">
        <span className="mb-2 block text-sm font-medium text-white">Credential</span>
        <FilterSelect
          value={value}
          options={options}
          placeholder="No authentication"
          clearable={false}
          triggerClassName="h-10"
          onChange={(v) => v && onChange(v)}
        />
      </div>

      {credentials.length === 0 ? (
        <EmptyBlock
          icon={<Lock className="h-5 w-5" />}
          title="No custom credentials available"
          body="Create a custom credential to authenticate your API requests."
          action="Create Credential"
          external
        />
      ) : null}
    </>
  );
}

export function HeadersBlock({
  headers,
  onChange,
}: {
  headers: HttpHeader[];
  onChange: (headers: HttpHeader[]) => void;
}) {
  return (
    <>
      <div className="mt-6 flex items-center justify-between gap-4">
        <p className="text-sm font-medium text-white">HTTP Headers</p>
        <button
          type="button"
          onClick={() => onChange([...headers, { id: crypto.randomUUID(), key: "", value: "" }])}
          className="flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white transition-colors hover:bg-zinc-800"
        >
          <PlusCircle className="h-4 w-4" />
          Add Header
        </button>
      </div>
      <p className="mt-2 text-sm text-white/45">Custom headers to include in the request.</p>

      {headers.length === 0 ? (
        <EmptyBlock
          icon={<Network className="h-5 w-5" />}
          title="No Headers Configured"
          body="Use the Add Header button to add your first header."
        />
      ) : (
        <div className="mt-3 space-y-2">
          {headers.map((header) => (
            <div key={header.id} className="flex items-center gap-2">
              <input
                value={header.key}
                onChange={(e) =>
                  onChange(headers.map((h) => (h.id === header.id ? { ...h, key: e.target.value } : h)))
                }
                placeholder="Key"
                aria-label="Header key"
                className={cn(WEBHOOK_INPUT, "flex-1")}
              />
              <input
                value={header.value}
                onChange={(e) =>
                  onChange(
                    headers.map((h) => (h.id === header.id ? { ...h, value: e.target.value } : h)),
                  )
                }
                placeholder="Value"
                aria-label="Header value"
                className={cn(WEBHOOK_INPUT, "flex-1")}
              />
              <button
                type="button"
                aria-label="Remove header"
                onClick={() => onChange(headers.filter((h) => h.id !== header.id))}
                className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md bg-zinc-800/70 text-white/50 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function StaticIpRow({
  on,
  onChange,
  toggle,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  /** The Toggle element, passed in so this module stays presentational. */
  toggle: (props: { on: boolean; onChange: (v: boolean) => void }) => React.ReactNode;
}) {
  return (
    <div className="mt-6 flex items-start gap-3">
      <IconTile>
        <Network className="h-4 w-4" />
      </IconTile>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-white">Static IP Addresses</p>
        <p className="mt-0.5 text-xs text-white/45">
          Route webhook requests through static IPs (167.150.224.0/23) for firewall whitelisting.
        </p>
      </div>
      {toggle({ on, onChange })}
    </div>
  );
}
