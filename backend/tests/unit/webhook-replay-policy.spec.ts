import { describe, expect, it } from "vitest";
import {
  REPLAY_REFUSAL_REASONS,
  evaluateReplayEligibility,
} from "../../src/modules/webhooks/webhook-replay-policy.js";
import { PLATFORM_EVENTS } from "../../src/common/events/event-catalog.js";

describe("webhook replay eligibility", () => {
  it("allows replay of any customer-visible event regardless of its historical outcome", () => {
    // The previous attempt's result is deliberately not an input: re-sending the same
    // immutable event is an operator decision, whether it was delivered, failed, timed out,
    // dead-lettered, skipped or deferred.
    for (const event of PLATFORM_EVENTS.filter((candidate) => candidate.webhookDeliverable)) {
      expect(evaluateReplayEligibility(event.type), event.type).toEqual({ allowed: true });
    }
  });

  it("refuses internal events so an old row cannot make one customer-deliverable", () => {
    for (const event of PLATFORM_EVENTS.filter((candidate) => !candidate.webhookDeliverable)) {
      expect(evaluateReplayEligibility(event.type), event.type).toMatchObject({
        allowed: false,
        reason: REPLAY_REFUSAL_REASONS.eventNotDeliverable,
      });
    }
  });

  it("names the dispatcher internals explicitly", () => {
    for (const internal of [
      "call.dispatch.completed",
      "call.dispatch.dead_lettered",
      "call.dispatch.lease_expired",
      "assistant.draft.created",
    ]) {
      expect(evaluateReplayEligibility(internal), internal).toMatchObject({
        allowed: false,
        reason: REPLAY_REFUSAL_REASONS.eventNotDeliverable,
      });
    }
  });

  it("fails closed on an event type this build does not recognize", () => {
    // Never guess. A newer binary that registers the type may allow the replay later.
    for (const unknown of ["some.future.event", "totally.made.up", ""]) {
      expect(evaluateReplayEligibility(unknown), unknown).toMatchObject({
        allowed: false,
        reason: REPLAY_REFUSAL_REASONS.eventNotRegistered,
      });
    }
  });

  it("distinguishes 'never deliverable' from 'not recognized' with separate codes", () => {
    // Replay treats these differently from each other and from a merely *currently*
    // undeliverable event, so they must never collapse into one reason.
    const internal = evaluateReplayEligibility("call.dispatch.leased");
    const unknown = evaluateReplayEligibility("nope.nope");
    expect(internal).not.toEqual(unknown);
    expect(internal.allowed).toBe(false);
    expect(unknown.allowed).toBe(false);
  });

  it("accepts events that are currently undeliverable but could become deliverable", () => {
    // No destination configured / not subscribed are NOT refusals here: resolving them is
    // the entire point of replay. Current-policy evaluation happens at execution time.
    expect(evaluateReplayEligibility("call.queued")).toEqual({ allowed: true });
    expect(evaluateReplayEligibility("assistant.created")).toEqual({ allowed: true });
  });

  it("carries an operator-readable explanation with every refusal", () => {
    for (const refused of ["call.dispatch.completed", "unknown.event.type"]) {
      const decision = evaluateReplayEligibility(refused);
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) expect(decision.detail.length).toBeGreaterThan(20);
    }
  });
});
