import { api } from "@/lib/api/client";

// Paths here are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a 404 at runtime.

export type WebhookDeliveryOutcome = "delivered" | "failed" | "skipped";

export type WebhookDelivery = {
  id: string;
  outboxEventId: string;
  eventType: string;
  url: string | null;
  attempt: number;
  outcome: WebhookDeliveryOutcome;
  statusCode: number | null;
  retryable: boolean | null;
  /** Stable machine-readable outcome code; `reason` is the human-readable detail. */
  reasonCode: string | null;
  reason: string | null;
  createdAt: string;
  /** True when this attempt came from an operator-requested replay. */
  isReplay: boolean;
  replayRequestId: string | null;
  /** The ORIGINAL event this attempt belongs to, so replays group with their original. */
  eventId: string;
};

export type WebhookReplayState = "pending" | "processing" | "succeeded" | "failed" | "skipped";

export type WebhookReplayRequest = {
  id: string;
  outboxEventId: string;
  eventType: string;
  sourceDeliveryId: string | null;
  requestedByUserId: string | null;
  requestReason: string | null;
  state: WebhookReplayState;
  resultCode: string | null;
  resultDetail: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export type DeliveryPage = {
  items: WebhookDelivery[];
  nextCursor?: string;
  hasMore: boolean;
};

export async function listWebhookDeliveries(
  options: { cursor?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<DeliveryPage> {
  const params = new URLSearchParams();
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit) params.set("limit", String(options.limit));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  const response = await api.getMeta<WebhookDelivery[]>(
    `/organization/webhook-deliveries${suffix}`,
    options.signal ? { signal: options.signal } : {},
  );
  const nextCursor = response.headers.get("x-next-cursor") ?? undefined;
  return {
    items: response.data,
    ...(nextCursor ? { nextCursor } : {}),
    hasMore: response.headers.get("x-has-more") === "true",
  };
}

/**
 * Request a replay.
 *
 * The idempotency key is required by this client rather than optional: a double click or a
 * retried request that lost its response must resolve to the SAME replay instead of sending
 * the customer's endpoint two copies.
 */
export async function requestWebhookReplay(
  input: { outboxEventId?: string; sourceDeliveryId?: string; reason?: string },
  idempotencyKey: string,
): Promise<WebhookReplayRequest> {
  return api.postIdempotent<WebhookReplayRequest>(
    "/organization/webhook-replays",
    input,
    idempotencyKey,
  );
}

export async function getWebhookReplay(replayId: string, signal?: AbortSignal): Promise<WebhookReplayRequest> {
  return api.get<WebhookReplayRequest>(
    `/organization/webhook-replays/${encodeURIComponent(replayId)}`,
    signal ? { signal } : {},
  );
}

/** A replay is still in flight while pending or processing. */
export function replayInFlight(state: WebhookReplayState): boolean {
  return state === "pending" || state === "processing";
}
