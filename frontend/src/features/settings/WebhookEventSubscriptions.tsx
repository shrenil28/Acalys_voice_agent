"use client";

/**
 * Chooses which platform events reach this organization's webhook.
 *
 * The event catalog is served by the backend and never hardcoded here, so an event added
 * server-side appears without a frontend change -- and internal events, which the server
 * omits from the catalog, can never be offered.
 *
 * "All events" is an affirmative state, not the absence of a selection. An empty allowlist
 * means every customer-visible event, so the UI says so explicitly rather than rendering a
 * page of unchecked boxes that silently mean the opposite.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  domainLabel,
  fetchWebhookSettings,
  groupEventTypesByDomain,
  updateWebhookSettings,
  type WebhookSettings,
} from "@/lib/api/webhook-settings";

type Status =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" }
  | { kind: "saving" }
  | { kind: "saveFailed"; message: string };

function sameSelection(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function WebhookEventSubscriptions({ canEdit = true }: { canEdit?: boolean }) {
  const [settings, setSettings] = useState<WebhookSettings | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const abortRef = useRef<AbortController | null>(null);

  // Bumped to re-run the load effect on Retry, matching how this codebase does data
  // fetching elsewhere: the async work is defined inside the effect rather than called
  // out of it, so mounting never triggers a synchronous cascading render.
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    abortRef.current = controller;

    const load = async () => {
      try {
        const next = await fetchWebhookSettings(controller.signal);
        if (disposed) return;
        setSettings(next);
        setSelected(next.subscribedEventTypes);
        setStatus({ kind: "ready" });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load webhook events.",
        });
      }
    };
    void load();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [reloadToken]);

  const groups = useMemo(
    () => groupEventTypesByDomain(settings?.availableEventTypes ?? []),
    [settings?.availableEventTypes],
  );

  const subscribesToAll = selected.length === 0;
  const dirty = settings ? !sameSelection(selected, settings.subscribedEventTypes) : false;
  const busy = status.kind === "loading" || status.kind === "saving";

  const toggle = (type: string) => {
    setSelected((current) => {
      // In "all" mode every box reads as checked, so un-checking one must mean "everything
      // except this", not "only this". Materialize the catalog and remove the one clicked.
      if (current.length === 0) {
        return (settings?.availableEventTypes ?? [])
          .map((event) => event.type)
          .filter((value) => value !== type);
      }
      return current.includes(type) ? current.filter((value) => value !== type) : [...current, type];
    });
  };

  const save = async () => {
    if (!settings) return;
    setStatus({ kind: "saving" });
    try {
      const next = await updateWebhookSettings({ subscribedEventTypes: selected });
      setSettings(next);
      // Adopt the server's normalized ordering so the form matches what was actually stored.
      setSelected(next.subscribedEventTypes);
      setStatus({ kind: "ready" });
    } catch (error) {
      setStatus({ kind: "saveFailed", message: error instanceof Error ? error.message : "Could not save." });
    }
  };

  if (status.kind === "loading" && !settings) {
    return (
      <div className="mt-5 flex items-center gap-2 text-sm text-white/45" role="status">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading events…
      </div>
    );
  }

  if (status.kind === "error") {
    return (
      <div className="mt-5 rounded-lg border border-zinc-800 px-4 py-5 text-center" role="alert">
        <AlertCircle className="mx-auto h-5 w-5 text-white/40" />
        <p className="mt-2 text-sm text-white">Could not load webhook events</p>
        <p className="mt-1 text-sm text-white/45">{status.message}</p>
        <button
          type="button"
          onClick={() => {
            setStatus({ kind: "loading" });
            setReloadToken((token) => token + 1);
          }}
          className="mt-4 inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
        >
          <RefreshCw className="h-4 w-4" />
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="mt-5">
      <div
        className={cn(
          "flex items-start gap-3 rounded-lg border px-4 py-3",
          subscribesToAll ? "border-teal-500/30 bg-teal-500/5" : "border-zinc-800",
        )}
      >
        <span className={cn("mt-0.5", subscribesToAll ? "text-teal-400" : "text-white/40")}>
          <Check className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white">
            {subscribesToAll ? "All events" : `${selected.length} of ${settings?.availableEventTypes.length ?? 0} events`}
          </p>
          <p className="mt-0.5 text-xs text-white/45">
            {subscribesToAll
              ? "Every event below is delivered, including events added to Acalys later."
              : "Only the selected events are delivered. Clear the selection to receive all events."}
          </p>
        </div>
        {!subscribesToAll && canEdit ? (
          <button
            type="button"
            onClick={() => setSelected([])}
            className="h-8 shrink-0 cursor-pointer rounded-md px-3 text-sm text-white/80 transition-colors hover:text-white"
          >
            Select all events
          </button>
        ) : null}
      </div>

      <div className="mt-4 space-y-5">
        {groups.map((group) => (
          <div key={group.domain}>
            <p className="text-xs font-medium uppercase tracking-wide text-white/35">
              {domainLabel(group.domain)}
            </p>
            <div className="mt-2 space-y-1.5">
              {group.events.map((event) => {
                const checked = subscribesToAll || selected.includes(event.type);
                return (
                  <label
                    key={event.type}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-zinc-800/40",
                      !canEdit && "cursor-not-allowed opacity-60",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!canEdit || busy}
                      onChange={() => toggle(event.type)}
                      aria-label={event.label}
                      className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-teal-500"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm text-white">
                        {event.label}
                        {event.deprecated ? (
                          <span className="ml-2 rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300">
                            Deprecated
                          </span>
                        ) : null}
                      </span>
                      <span className="block text-xs text-white/40">
                        <code className="text-white/50">{event.type}</code> — {event.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {status.kind === "saveFailed" ? (
        <p className="mt-4 text-sm text-rose-300" role="alert">
          {status.message}
        </p>
      ) : null}

      {canEdit ? (
        <div className="mt-5 flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={() => setSelected(settings?.subscribedEventTypes ?? [])}
            className="h-9 cursor-pointer rounded-md px-4 text-sm text-white/80 transition-colors hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            Reset
          </button>
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={() => void save()}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {status.kind === "saving" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Save events
          </button>
        </div>
      ) : null}
    </div>
  );
}
