"use client";

/**
 * Webhook delivery history, with operator-initiated replay.
 *
 * A replay never edits history: the original attempt stays exactly as it was and the replay
 * appears as a new, separately-labelled record. The UI groups attempts by the ORIGINAL event
 * so an event's full story -- original attempt, retries, replays -- reads as one thread.
 *
 * Only outcome metadata is shown. Event payload bodies are deliberately never rendered here.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, MinusCircle, RefreshCw, RotateCcw, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  getWebhookReplay,
  listWebhookDeliveries,
  replayInFlight,
  requestWebhookReplay,
  type WebhookDelivery,
  type WebhookReplayRequest,
} from "@/lib/api/webhook-deliveries";

type Status =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" };

type ReplayEntry = { replay: WebhookReplayRequest; idempotencyKey: string; error?: string };

const OUTCOME_STYLE: Record<string, { icon: typeof CheckCircle2; className: string; label: string }> = {
  delivered: { icon: CheckCircle2, className: "text-teal-400", label: "Delivered" },
  failed: { icon: XCircle, className: "text-rose-400", label: "Failed" },
  skipped: { icon: MinusCircle, className: "text-white/40", label: "Skipped" },
};

function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `replay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function WebhookDeliveryLog({ canReplay = true }: { canReplay?: boolean }) {
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  /** Keyed by the delivery the operator replayed from, so each row shows its own state. */
  const [replays, setReplays] = useState<Record<string, ReplayEntry>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  const pollRef = useRef<Record<string, number>>({});

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const page = await listWebhookDeliveries({ limit: 25, signal: controller.signal });
        if (disposed) return;
        setDeliveries(page.items);
        setStatus({ kind: "ready" });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load delivery history.",
        });
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [reloadToken]);

  // Replay is asynchronous, so follow each in-flight request until it settles. Timers are
  // tracked per replay so unmounting or a settled result never leaves one running.
  useEffect(() => {
    const timers = pollRef.current;
    for (const [deliveryId, entry] of Object.entries(replays)) {
      if (!replayInFlight(entry.replay.state) || timers[deliveryId]) continue;
      timers[deliveryId] = window.setTimeout(async () => {
        delete timers[deliveryId];
        try {
          const next = await getWebhookReplay(entry.replay.id);
          setReplays((current) => (current[deliveryId] ? { ...current, [deliveryId]: { ...current[deliveryId]!, replay: next } } : current));
          // A settled replay produced a new delivery record, so refresh the history.
          if (!replayInFlight(next.state)) setReloadToken((token) => token + 1);
        } catch {
          // Polling is best effort; the row keeps its last known state and the operator can
          // refresh manually rather than seeing a spurious failure.
        }
      }, 1000);
    }
    return () => {
      for (const timer of Object.values(timers)) window.clearTimeout(timer);
    };
  }, [replays]);

  const submitReplay = async (delivery: WebhookDelivery, key: string) => {
    setReplays((current) => ({
      ...current,
      [delivery.id]: {
        idempotencyKey: key,
        replay: {
          id: "", outboxEventId: delivery.eventId, eventType: delivery.eventType, sourceDeliveryId: delivery.id,
          requestedByUserId: null, requestReason: null, state: "pending", resultCode: null, resultDetail: null,
          createdAt: new Date().toISOString(), startedAt: null, completedAt: null,
        },
      },
    }));
    try {
      const replay = await requestWebhookReplay({ sourceDeliveryId: delivery.id }, key);
      setReplays((current) => ({ ...current, [delivery.id]: { replay, idempotencyKey: key } }));
    } catch (error) {
      setReplays((current) => ({
        ...current,
        [delivery.id]: {
          ...current[delivery.id]!,
          // Reusing this same key on retry keeps an already-accepted replay from being
          // duplicated when the failure was only a lost response.
          replay: { ...current[delivery.id]!.replay, state: "failed" },
          error: error instanceof Error ? error.message : "Replay could not be requested.",
        },
      }));
    }
  };

  /** Group attempts under the original event so replays read as part of one story. */
  const threads = useMemo(() => {
    const byEvent = new Map<string, WebhookDelivery[]>();
    for (const delivery of deliveries) {
      const existing = byEvent.get(delivery.eventId);
      if (existing) existing.push(delivery);
      else byEvent.set(delivery.eventId, [delivery]);
    }
    return [...byEvent.entries()].map(([eventId, attempts]) => ({ eventId, attempts }));
  }, [deliveries]);

  if (status.kind === "loading" && deliveries.length === 0) {
    return (
      <div className="mt-5 flex items-center gap-2 text-sm text-white/45" role="status">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading delivery history…
      </div>
    );
  }

  if (status.kind === "error") {
    return (
      <div className="mt-5 rounded-lg border border-zinc-800 px-4 py-5 text-center" role="alert">
        <AlertCircle className="mx-auto h-5 w-5 text-white/40" />
        <p className="mt-2 text-sm text-white">Could not load delivery history</p>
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

  if (deliveries.length === 0) {
    return (
      <div className="mt-5 rounded-lg border border-zinc-800 px-6 py-8 text-center">
        <p className="text-sm font-medium text-white">No deliveries yet</p>
        <p className="mt-1 text-sm text-white/45">
          Webhook delivery attempts appear here once events are sent to your Server URL.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-5 space-y-4">
      {threads.map((thread) => (
        <div key={thread.eventId} className="rounded-lg border border-zinc-800">
          <div className="border-b border-zinc-800 px-4 py-2.5">
            <p className="text-sm font-medium text-white">{thread.attempts[0]!.eventType}</p>
            <p className="mt-0.5 font-mono text-xs text-white/35">{thread.eventId}</p>
          </div>
          <ul className="divide-y divide-zinc-800/70">
            {thread.attempts.map((delivery) => {
              const style = OUTCOME_STYLE[delivery.outcome] ?? OUTCOME_STYLE.skipped!;
              const Icon = style.icon;
              const entry = replays[delivery.id];
              const inFlight = entry ? replayInFlight(entry.replay.state) : false;
              return (
                <li key={delivery.id} className="flex items-start gap-3 px-4 py-3">
                  <span className={cn("mt-0.5", style.className)}>
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-white">
                      {style.label}
                      {delivery.statusCode ? <span className="text-white/45"> · HTTP {delivery.statusCode}</span> : null}
                      <span className="text-white/45"> · attempt {delivery.attempt}</span>
                      {delivery.isReplay ? (
                        <span className="ml-2 rounded bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-300">Replay</span>
                      ) : null}
                    </p>
                    {delivery.reason ? (
                      <p className="mt-0.5 text-xs text-white/40">
                        {delivery.reasonCode ? <code className="text-white/50">{delivery.reasonCode}</code> : null}
                        {delivery.reasonCode ? " — " : null}
                        {delivery.reason}
                      </p>
                    ) : null}
                    <p className="mt-0.5 text-xs text-white/30">{new Date(delivery.createdAt).toLocaleString()}</p>

                    {entry?.error ? (
                      <p className="mt-2 text-xs text-rose-300" role="alert">{entry.error}</p>
                    ) : null}
                    {entry && !entry.error ? (
                      <p className="mt-2 text-xs text-white/50" role="status">
                        {inFlight ? "Replay in progress…" : `Replay ${entry.replay.state}`}
                        {entry.replay.resultCode && !inFlight ? ` (${entry.replay.resultCode})` : ""}
                      </p>
                    ) : null}
                  </div>

                  {canReplay ? (
                    confirming === delivery.id ? (
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirming(null)}
                          className="h-8 cursor-pointer rounded-md px-2.5 text-xs text-white/70 transition-colors hover:text-white"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          autoFocus
                          onClick={() => {
                            setConfirming(null);
                            void submitReplay(delivery, newIdempotencyKey());
                          }}
                          className="h-8 cursor-pointer rounded-md bg-teal-600 px-3 text-xs font-medium text-white transition-colors hover:bg-teal-500"
                        >
                          Send replay
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={inFlight}
                        // Keep the accessible name in step with the visible text: a screen
                        // reader must not hear "Replay" while the button reads "Retry replay".
                        aria-label={`${entry?.error ? "Retry replay" : "Replay"} ${delivery.eventType} attempt ${delivery.attempt}`}
                        onClick={() => (entry?.error ? void submitReplay(delivery, entry.idempotencyKey) : setConfirming(delivery.id))}
                        className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-2.5 text-xs text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {inFlight ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                        {entry?.error ? "Retry replay" : "Replay"}
                      </button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
