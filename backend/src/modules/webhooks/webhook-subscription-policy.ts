import {
  compareCanonicalEventOrder,
  isPlatformEventType,
  isWebhookDeliverable,
  webhookDeliverableEvents,
} from "../../common/events/event-catalog.js";

/**
 * Decides whether a platform event may be delivered to a destination.
 *
 * Kept as a standalone evaluator rather than an `if` inside the publisher so that
 * per-Assistant and per-Phone-Number destinations can reuse the same decision when
 * routing precedence lands, instead of growing a second, subtly different copy.
 */

/** Why an event was not delivered. Machine-readable so replay can act on it precisely. */
export const WEBHOOK_SKIP_REASONS = {
  noDestination: "no_destination",
  eventNotSubscribed: "event_not_subscribed",
  eventNotDeliverable: "event_not_deliverable",
  /** Not proven undeliverable -- just unknown to this build. Retried, never terminalized here. */
  eventNotRegistered: "event_not_registered",
} as const;

export type WebhookSkipReason = (typeof WEBHOOK_SKIP_REASONS)[keyof typeof WEBHOOK_SKIP_REASONS];

export type SubscriptionMode = "all" | "allowlist";

/**
 * What to do with one event.
 *
 * `defer` exists because "this build does not recognize the event type" is NOT the same as
 * "this event must never be delivered". During a rolling deploy a newer node can emit an
 * event type an older publisher has not learned yet; terminalizing it as skipped would
 * discard it permanently and silently. Deferring leaves it for a newer worker, and the
 * existing attempt budget still dead-letters genuinely corrupt rows -- visibly, rather
 * than pretending they were handled.
 */
export type WebhookDeliveryDecision =
  | { readonly action: "deliver"; readonly mode: SubscriptionMode }
  | { readonly action: "skip"; readonly mode: SubscriptionMode; readonly reason: WebhookSkipReason; readonly detail: string }
  | { readonly action: "defer"; readonly mode: SubscriptionMode; readonly reason: WebhookSkipReason; readonly detail: string };

const SKIP_DETAIL: Record<WebhookSkipReason, string> = {
  [WEBHOOK_SKIP_REASONS.noDestination]: "no default_server_url configured for this organization",
  [WEBHOOK_SKIP_REASONS.eventNotSubscribed]: "organization is not subscribed to this event type",
  [WEBHOOK_SKIP_REASONS.eventNotDeliverable]: "event type is internal and is never delivered externally",
  [WEBHOOK_SKIP_REASONS.eventNotRegistered]:
    "event type is not registered in this build; deferring in case a newer worker recognizes it",
};

export function webhookSkipDetail(reason: WebhookSkipReason): string {
  return SKIP_DETAIL[reason];
}

/** An empty allowlist means "all customer-visible events", never "none". */
export function subscriptionMode(subscribedEventTypes: readonly string[]): SubscriptionMode {
  return subscribedEventTypes.length === 0 ? "all" : "allowlist";
}

/**
 * Decide what to do with one event.
 *
 * Takes `eventType` as `string` because the publisher reads it back out of the database,
 * where a row may hold a type this build does not recognize. That case is deferred rather
 * than skipped -- see {@link WebhookDeliveryDecision}.
 */
export function decideWebhookDelivery(input: {
  readonly eventType: string;
  readonly destinationUrl: string | null | undefined;
  readonly subscribedEventTypes: readonly string[];
}): WebhookDeliveryDecision {
  const mode = subscriptionMode(input.subscribedEventTypes);

  // An unregistered type is unknown, not proven-undeliverable. It may simply belong to a
  // newer build mid-rolling-deploy, so never terminalize it here.
  if (!isPlatformEventType(input.eventType)) {
    return {
      action: "defer",
      mode,
      reason: WEBHOOK_SKIP_REASONS.eventNotRegistered,
      detail: SKIP_DETAIL[WEBHOOK_SKIP_REASONS.eventNotRegistered],
    };
  }

  // A registered internal event is definitively never delivered, regardless of what a
  // stored allowlist claims -- an allowlist row written before an event was reclassified
  // must not resurrect it as customer-visible.
  if (!isWebhookDeliverable(input.eventType)) {
    return {
      action: "skip",
      mode,
      reason: WEBHOOK_SKIP_REASONS.eventNotDeliverable,
      detail: SKIP_DETAIL[WEBHOOK_SKIP_REASONS.eventNotDeliverable],
    };
  }

  if (!input.destinationUrl) {
    return {
      action: "skip",
      mode,
      reason: WEBHOOK_SKIP_REASONS.noDestination,
      detail: SKIP_DETAIL[WEBHOOK_SKIP_REASONS.noDestination],
    };
  }

  if (mode === "allowlist" && !input.subscribedEventTypes.includes(input.eventType)) {
    return {
      action: "skip",
      mode,
      reason: WEBHOOK_SKIP_REASONS.eventNotSubscribed,
      detail: SKIP_DETAIL[WEBHOOK_SKIP_REASONS.eventNotSubscribed],
    };
  }

  return { action: "deliver", mode };
}

/**
 * Validate and canonicalize a caller-supplied subscription list.
 *
 * Rejects anything not registered as a customer-subscribable event -- including internal
 * event types, which must never be selectable even though they are registered. Returns
 * deduplicated entries in canonical catalog order so equivalent selections compare equal
 * and stored policy has one stable representation.
 *
 * @throws {InvalidSubscriptionError} listing every offending entry.
 */
export function normalizeSubscribedEventTypes(values: readonly string[]): string[] {
  const invalid = values.filter((value) => !isPlatformEventType(value) || !isWebhookDeliverable(value));
  if (invalid.length > 0) throw new InvalidSubscriptionError([...new Set(invalid)]);
  return [...new Set(values)].sort(compareCanonicalEventOrder);
}

export class InvalidSubscriptionError extends Error {
  constructor(readonly invalidEventTypes: readonly string[]) {
    super(`Unknown or non-subscribable event types: ${invalidEventTypes.join(", ")}`);
    this.name = "InvalidSubscriptionError";
  }
}

/**
 * Read a stored allowlist defensively. Entries that are no longer registered or no longer
 * deliverable are dropped rather than trusted, so a stale row cannot widen delivery.
 */
export function sanitizeStoredSubscriptions(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value): value is string => typeof value === "string" && isWebhookDeliverable(value))
    .sort(compareCanonicalEventOrder);
}

/** The customer-facing catalog exposed by the settings API. Never includes internal events. */
export function availableEventTypes() {
  return webhookDeliverableEvents().map((event) => ({
    type: event.type,
    domain: event.domain,
    label: event.label,
    description: event.description,
    ...(event.deprecated ? { deprecated: event.deprecated } : {}),
  }));
}
