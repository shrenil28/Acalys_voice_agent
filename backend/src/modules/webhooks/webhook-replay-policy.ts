import { isPlatformEventType, isWebhookDeliverable } from "../../common/events/event-catalog.js";

/**
 * Decides whether an operator may replay a historical webhook event.
 *
 * Two separate questions, deliberately not collapsed:
 *
 *   1. May a replay be REQUESTED at all?          <- this module
 *   2. Will the replay actually be DELIVERED?     <- WebhookSubscriptionPolicy, re-evaluated
 *                                                    at execution time against current config
 *
 * Answering (1) here means an operator gets an immediate, honest refusal for something that
 * can never be delivered (an internal event), while a replay that is merely *currently*
 * undeliverable -- no destination configured, event not subscribed -- is still accepted and
 * then resolved by current policy when it runs. That is what makes the
 * "fix the config, then replay" workflow work.
 *
 * Every decision is made from structured reason codes and the event catalog. Never parse a
 * human-readable reason string.
 */

export const REPLAY_REFUSAL_REASONS = {
  /** Registered but internal. An old row must never make it customer-deliverable. */
  eventNotDeliverable: "event_not_deliverable",
  /** Unknown to this build. Fail closed rather than guess; a newer binary may allow it. */
  eventNotRegistered: "event_not_registered",
} as const;

export type ReplayRefusalReason =
  (typeof REPLAY_REFUSAL_REASONS)[keyof typeof REPLAY_REFUSAL_REASONS];

export type ReplayEligibility =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: ReplayRefusalReason; readonly detail: string };

const REFUSAL_DETAIL: Record<ReplayRefusalReason, string> = {
  [REPLAY_REFUSAL_REASONS.eventNotDeliverable]:
    "This event type is internal to Acalys and is never delivered to webhooks, so it cannot be replayed.",
  [REPLAY_REFUSAL_REASONS.eventNotRegistered]:
    "This event type is not recognized by the current Acalys version, so it cannot be replayed safely.",
};

/**
 * Whether a replay may be created for an event of this type.
 *
 * Takes `string` because the type is read back from a historical row, which may predate or
 * postdate this build's catalog.
 *
 * Deliberately independent of the historical outcome: a delivered event may be replayed
 * (re-delivery is a legitimate operator action), and so may a failed, timed-out,
 * dead-lettered, skipped or deferred one. What the previous attempt did has no bearing on
 * whether re-sending the same immutable event is permitted -- only the event's own
 * customer-visibility does.
 */
export function evaluateReplayEligibility(eventType: string): ReplayEligibility {
  if (!isPlatformEventType(eventType)) {
    return {
      allowed: false,
      reason: REPLAY_REFUSAL_REASONS.eventNotRegistered,
      detail: REFUSAL_DETAIL[REPLAY_REFUSAL_REASONS.eventNotRegistered],
    };
  }
  if (!isWebhookDeliverable(eventType)) {
    return {
      allowed: false,
      reason: REPLAY_REFUSAL_REASONS.eventNotDeliverable,
      detail: REFUSAL_DETAIL[REPLAY_REFUSAL_REASONS.eventNotDeliverable],
    };
  }
  return { allowed: true };
}

export function replayRefusalDetail(reason: ReplayRefusalReason): string {
  return REFUSAL_DETAIL[reason];
}
