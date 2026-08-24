import { describe, expect, it } from "vitest";
import {
  InvalidSubscriptionError,
  WEBHOOK_SKIP_REASONS,
  availableEventTypes,
  decideWebhookDelivery,
  normalizeSubscribedEventTypes,
  sanitizeStoredSubscriptions,
  subscriptionMode,
} from "../../src/modules/webhooks/webhook-subscription-policy.js";

const URL = "https://hooks.example.com/acalys";

describe("webhook subscription policy", () => {
  describe("empty allowlist means all customer-visible events", () => {
    it("delivers any customer event and reports mode 'all'", () => {
      expect(subscriptionMode([])).toBe("all");
      for (const type of ["call.queued", "assistant.created", "credential.deleted"]) {
        expect(decideWebhookDelivery({ eventType: type, destinationUrl: URL, subscribedEventTypes: [] }))
          .toEqual({ action: "deliver", mode: "all" });
      }
    });

    it("still refuses internal events, so 'all' never means literally all", () => {
      const decision = decideWebhookDelivery({
        eventType: "call.dispatch.dead_lettered",
        destinationUrl: URL,
        subscribedEventTypes: [],
      });
      expect(decision).toMatchObject({ action: "skip", reason: WEBHOOK_SKIP_REASONS.eventNotDeliverable });
    });
  });

  describe("non-empty allowlist", () => {
    it("delivers subscribed types and skips unsubscribed ones", () => {
      const subscribedEventTypes = ["call.queued"];
      expect(decideWebhookDelivery({ eventType: "call.queued", destinationUrl: URL, subscribedEventTypes }))
        .toEqual({ action: "deliver", mode: "allowlist" });

      const skipped = decideWebhookDelivery({ eventType: "assistant.created", destinationUrl: URL, subscribedEventTypes });
      expect(skipped).toMatchObject({ action: "skip", mode: "allowlist", reason: WEBHOOK_SKIP_REASONS.eventNotSubscribed });
    });

    it("cannot resurrect an internal event even if one is somehow stored", () => {
      // A row written before an event was reclassified must not widen delivery.
      const decision = decideWebhookDelivery({
        eventType: "call.dispatch.completed",
        destinationUrl: URL,
        subscribedEventTypes: ["call.dispatch.completed"],
      });
      expect(decision).toMatchObject({ action: "skip", reason: WEBHOOK_SKIP_REASONS.eventNotDeliverable });
    });
  });

  describe("destination", () => {
    it("reports no_destination distinctly from event_not_subscribed", () => {
      for (const destinationUrl of [null, undefined, ""]) {
        expect(decideWebhookDelivery({ eventType: "call.queued", destinationUrl, subscribedEventTypes: [] }))
          .toMatchObject({ action: "skip", reason: WEBHOOK_SKIP_REASONS.noDestination });
      }
    });

    it("checks deliverability before destination so internal events never report no_destination", () => {
      expect(decideWebhookDelivery({ eventType: "call.dispatch.leased", destinationUrl: null, subscribedEventTypes: [] }))
        .toMatchObject({ reason: WEBHOOK_SKIP_REASONS.eventNotDeliverable });
    });
  });

  describe("an event type this build does not recognize", () => {
    it("defers instead of skipping, so a rolling deploy cannot silently discard it", () => {
      // A newer node may emit a type an older publisher has not learned. Terminalizing it
      // would drop the event permanently; deferring leaves it for a newer worker.
      const decision = decideWebhookDelivery({
        eventType: "assistant.some_future_event",
        destinationUrl: URL,
        subscribedEventTypes: [],
      });
      expect(decision).toMatchObject({ action: "defer", reason: WEBHOOK_SKIP_REASONS.eventNotRegistered });
    });

    it("defers regardless of destination or allowlist, since the type is simply unknown", () => {
      for (const destinationUrl of [URL, null]) {
        for (const subscribedEventTypes of [[], ["call.queued"]]) {
          expect(decideWebhookDelivery({ eventType: "unknown.future.event", destinationUrl, subscribedEventTypes }))
            .toMatchObject({ action: "defer" });
        }
      }
    });
  });

  describe("normalizing caller input", () => {
    it("deduplicates and returns canonical catalog order", () => {
      const normalized = normalizeSubscribedEventTypes(["call.queued", "assistant.created", "call.queued"]);
      expect(normalized).toEqual(["assistant.created", "call.queued"]);
      // Equivalent selections must produce an identical stored representation.
      expect(normalizeSubscribedEventTypes(["call.queued", "assistant.created"])).toEqual(normalized);
    });

    it("rejects unknown types and internal types, naming every offender once", () => {
      expect(() => normalizeSubscribedEventTypes(["nope.not.real"])).toThrow(InvalidSubscriptionError);
      // Registered but internal must be rejected as firmly as unregistered.
      expect(() => normalizeSubscribedEventTypes(["call.dispatch.completed"])).toThrow(InvalidSubscriptionError);
      expect(() => normalizeSubscribedEventTypes(["assistant.draft.created"])).toThrow(InvalidSubscriptionError);

      try {
        normalizeSubscribedEventTypes(["bad.one", "bad.one", "call.dispatch.leased", "call.queued"]);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect((error as InvalidSubscriptionError).invalidEventTypes).toEqual(["bad.one", "call.dispatch.leased"]);
      }
    });

    it("accepts an empty selection as the all-events default", () => {
      expect(normalizeSubscribedEventTypes([])).toEqual([]);
    });
  });

  describe("reading stored values defensively", () => {
    it("drops entries that are no longer registered or deliverable", () => {
      expect(sanitizeStoredSubscriptions(["call.queued", "retired.event", "call.dispatch.leased"]))
        .toEqual(["call.queued"]);
    });

    it("treats corrupt storage as an empty list rather than throwing", () => {
      for (const corrupt of [null, undefined, "not-an-array", 42, { a: 1 }]) {
        expect(sanitizeStoredSubscriptions(corrupt)).toEqual([]);
      }
      expect(sanitizeStoredSubscriptions([1, null, {}, "call.queued"])).toEqual(["call.queued"]);
    });
  });

  describe("the catalog exposed to customers", () => {
    it("never includes an internal event", () => {
      const types = availableEventTypes().map((event) => event.type);
      expect(types.length).toBeGreaterThan(0);
      expect(types.some((type) => type.startsWith("call.dispatch."))).toBe(false);
      expect(types.some((type) => type.includes(".draft."))).toBe(false);
      expect(types).toContain("call.status.updated");
    });

    it("carries a domain so the dashboard never parses type strings", () => {
      for (const event of availableEventTypes()) {
        expect(event.domain.length).toBeGreaterThan(0);
        expect(event.label.length).toBeGreaterThan(0);
      }
    });
  });
});
