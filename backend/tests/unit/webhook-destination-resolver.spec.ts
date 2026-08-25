import { describe, expect, it } from "vitest";
import {
  resolveWebhookDestination,
  type RoutingConfiguration,
} from "../../src/modules/webhooks/webhook-destination-resolver.js";
import { PLATFORM_EVENTS, isAssistantScopedEvent } from "../../src/common/events/event-catalog.js";

const ORG = "org_1";
const ASSISTANT = "asst_1";
const ORG_URL = "https://org.example.com/hook";
const ASSISTANT_URL = "https://assistant.example.com/hook";

function config(overrides: Partial<RoutingConfiguration> = {}): RoutingConfiguration {
  return {
    organizationUrl: ORG_URL,
    assistantOverrides: new Map([[ASSISTANT, ASSISTANT_URL]]),
    ...overrides,
  };
}

const assistantScopedEvent = "assistant.updated";
const organizationScopedEvent = "credential.created";

describe("webhook destination resolution", () => {
  describe("layer precedence", () => {
    it("prefers an Assistant override over the organization default", () => {
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: ASSISTANT },
        config(),
      )).toEqual({ kind: "resolved", url: ASSISTANT_URL, source: "assistant", sourceResourceId: ASSISTANT });
    });

    it("falls back to the organization when the Assistant has no override", () => {
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: ASSISTANT },
        config({ assistantOverrides: new Map() }),
      )).toEqual({ kind: "resolved", url: ORG_URL, source: "organization", sourceResourceId: ORG });
    });

    it("uses the Assistant override even when the organization has no destination", () => {
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: ASSISTANT },
        config({ organizationUrl: "" }),
      )).toMatchObject({ kind: "resolved", url: ASSISTANT_URL, source: "assistant" });
    });

    it("reports no_destination when neither layer is configured", () => {
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: ASSISTANT },
        config({ organizationUrl: "", assistantOverrides: new Map() }),
      )).toEqual({ kind: "no_destination" });
    });
  });

  describe("only legitimate Assistant context may route", () => {
    it("ignores an Assistant override for an organization-scoped event", () => {
      // An unrelated Assistant's override must never capture an event that is not about it.
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: organizationScopedEvent, routingAssistantId: ASSISTANT },
        config(),
      )).toMatchObject({ source: "organization" });
    });

    it("routes to the organization when the event carries no Assistant identity", () => {
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: null },
        config(),
      )).toMatchObject({ source: "organization" });
    });

    it("does not let an unrelated Assistant's override apply", () => {
      // Overrides exist in the org, but not for THIS event's Assistant.
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: "asst_other" },
        config(),
      )).toMatchObject({ source: "organization", sourceResourceId: ORG });
    });

    it("falls back for an event type this build does not recognize", () => {
      // Unknown types are not Assistant-scoped, so they cannot claim an override.
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: "some.future.event", routingAssistantId: ASSISTANT },
        config(),
      )).toMatchObject({ source: "organization" });
    });
  });

  describe("deleted Assistants", () => {
    it("falls back to the organization once the Assistant no longer supplies an override", () => {
      // loadRoutingConfiguration omits soft-deleted Assistants, so deletion presents here as
      // simply having no override -- the event keeps its routing identity and stays valid.
      expect(resolveWebhookDestination(
        { orgId: ORG, eventType: assistantScopedEvent, routingAssistantId: ASSISTANT },
        config({ assistantOverrides: new Map() }),
      )).toMatchObject({ kind: "resolved", source: "organization" });
    });
  });

  describe("catalog routing metadata", () => {
    it("declares a routing scope for every registered event", () => {
      for (const event of PLATFORM_EVENTS) {
        expect(["organization", "assistant"], event.type).toContain(event.routingScope);
      }
    });

    it("never leaves an externally deliverable event without a routing policy", () => {
      for (const event of PLATFORM_EVENTS.filter((candidate) => candidate.webhookDeliverable)) {
        expect(event.routingScope, `${event.type} must declare a routing scope`).toBeDefined();
      }
    });

    it("scopes Assistant and Call events to the Assistant layer, and the rest to the organization", () => {
      // Asserted by name here purely so a future reclassification is a deliberate edit.
      for (const type of ["assistant.updated", "assistant.version.published", "call.queued", "call.status.updated"]) {
        expect(isAssistantScopedEvent(type), type).toBe(true);
      }
      for (const type of ["credential.created", "tool.created", "assistant_folder.created"]) {
        expect(isAssistantScopedEvent(type), type).toBe(false);
      }
      // Dispatcher internals are never delivered, so they route at the organization layer
      // rather than threading an Assistant identity through the dispatcher for nothing.
      for (const type of ["call.dispatch.completed", "call.dispatch.dead_lettered"]) {
        expect(isAssistantScopedEvent(type), type).toBe(false);
      }
    });
  });
});
