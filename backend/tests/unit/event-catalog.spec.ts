import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLATFORM_EVENTS,
  compareCanonicalEventOrder,
  isPlatformEventType,
  isWebhookDeliverable,
  platformEvent,
  webhookDeliverableEvents,
} from "../../src/common/events/event-catalog.js";
import { CAMPAIGN_SERVER_MESSAGES } from "../../src/modules/campaigns/campaign.schemas.js";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../../src");

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, found);
    else if (full.endsWith(".ts")) found.push(full);
  }
  return found;
}

describe("platform event catalog", () => {
  it("registers every event type the source actually emits", () => {
    // Defense in depth behind the compile-time gate: a direct outbox insert that bypasses
    // the typed emitter would not be caught by the type system, so scan for it too.
    const emitted = new Set<string>();
    for (const file of sourceFiles(SOURCE_ROOT)) {
      if (file.endsWith("event-catalog.ts")) continue;
      // Acalys runtime messages are a separate outbound system with its own catalog and
      // its own registration test. They are never written to outbox_events, so requiring
      // them in the PLATFORM catalog would be asserting the opposite of the separation
      // both catalogs are built to maintain.
      if (file.endsWith("runtime-message-catalog.ts")) continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/eventType:\s*"([a-z_]+\.[a-z_.]+)"/g)) {
        emitted.add(match[1]!);
      }
      for (const match of source.matchAll(/\btype:\s*"([a-z_]+\.[a-z_.]+)"/g)) {
        emitted.add(match[1]!);
      }
    }

    /**
     * Campaign serverMessages are a separate outbound contract, exactly as runtime messages
     * are. They are delivered to a PER-CAMPAIGN destination through `campaign_server_messages`
     * and are never written to `outbox_events`, so requiring them in the PLATFORM catalog
     * would assert the opposite of the separation this guard exists to protect.
     *
     * Excluded by membership of the campaign contract's own enum rather than by filename, so
     * the guard stays correct when another file legitimately mentions one. `campaign.predial`
     * is named separately because it is deliberately NOT in that enum: it is a synchronous
     * decision RPC, not a notification, and listing it would let a customer subscribe to a
     * blocking gate.
     *
     * Note that the campaign LIFECYCLE facts (campaign.started, campaign.ended, ...) are
     * registered platform events under the same names, so they would pass this guard anyway.
     */
    const campaignWireTypes = new Set<string>([...CAMPAIGN_SERVER_MESSAGES, "campaign.predial"]);

    const unregistered = [...emitted]
      // The `runtime.` namespace belongs to the runtime message catalog. Excluding it by
      // namespace rather than only by filename keeps this guard correct once other files
      // legitimately reference runtime message types.
      .filter((type) => !type.startsWith("runtime."))
      .filter((type) => !campaignWireTypes.has(type))
      .filter((type) => !isPlatformEventType(type));
    expect(unregistered, "emitted event types missing from the catalog").toEqual([]);
  });

  it("keeps no direct outbox insert outside the central emitter", () => {
    // The typed emitter is the compile-time gate. It only works if nothing writes
    // outbox_events directly, so assert the emitter is the sole writer.
    const offenders: string[] = [];
    for (const file of sourceFiles(SOURCE_ROOT)) {
      if (file.endsWith("outbox-emitter.ts")) continue;
      if (readFileSync(file, "utf8").includes("insert(outboxEvents)")) {
        offenders.push(path.relative(SOURCE_ROOT, file));
      }
    }
    expect(offenders, "these files bypass emitPlatformEvent()").toEqual([]);
  });

  it("has unique, well-formed, internally consistent entries", () => {
    const types = PLATFORM_EVENTS.map((event) => event.type);
    expect(new Set(types).size, "duplicate event types").toBe(types.length);

    for (const event of PLATFORM_EVENTS) {
      expect(event.type, `${event.type} must be dotted lower_snake`).toMatch(/^[a-z_]+(\.[a-z_]+)+$/);
      expect(event.label.length, `${event.type} needs a label`).toBeGreaterThan(0);
      expect(event.description.length, `${event.type} needs a description`).toBeGreaterThan(0);
      expect(event.aggregateType.length, `${event.type} needs an aggregateType`).toBeGreaterThan(0);
      // Registration never implies customer visibility, and an internal event must never
      // be deliverable -- that is the whole invariant this catalog exists to hold.
      if (event.visibility === "internal") {
        expect(event.webhookDeliverable, `${event.type} is internal but marked deliverable`).toBe(false);
      }
    }
  });

  it("never exposes dispatcher internals or private drafts as customer-subscribable", () => {
    for (const event of webhookDeliverableEvents()) {
      expect(event.visibility, `${event.type} is deliverable so it must be customer-visible`).toBe("customer");
      expect(event.type.startsWith("call.dispatch."), `${event.type} leaks dispatcher internals`).toBe(false);
      expect(event.type.includes(".draft."), `${event.type} leaks private per-user draft state`).toBe(false);
    }

    // Named explicitly so a future edit cannot quietly flip them without failing here.
    for (const internal of [
      "call.dispatch.leased",
      "call.dispatch.acknowledged",
      "call.dispatch.completed",
      "call.dispatch.retry_scheduled",
      "call.dispatch.dead_lettered",
      "call.dispatch.lease_expired",
      "call.dispatch.cancelled",
      "assistant.draft.created",
      "assistant.draft.updated",
      "assistant.draft.discarded",
      "assistant.draft.secret.cleared",
      "tool.draft.updated",
      "assistant_folder.reordered",
    ]) {
      expect(isPlatformEventType(internal), `${internal} must stay registered`).toBe(true);
      expect(isWebhookDeliverable(internal), `${internal} must not be deliverable`).toBe(false);
    }

    // The public Call signal customers rely on instead of dispatcher internals.
    expect(isWebhookDeliverable("call.status.updated")).toBe(true);
  });

  it("treats unknown and unregistered types as not deliverable rather than throwing", () => {
    // The publisher reads types back out of the database, where an older or corrupted row
    // may hold something no longer registered. It must fail closed, not crash.
    expect(isWebhookDeliverable("totally.unknown.event")).toBe(false);
    expect(isWebhookDeliverable("")).toBe(false);
    expect(isPlatformEventType(undefined)).toBe(false);
    expect(isPlatformEventType(42)).toBe(false);
  });

  it("resolves definitions and orders types canonically", () => {
    expect(platformEvent("assistant.created").aggregateType).toBe("assistant");
    expect(platformEvent("call.queued").domain).toBe("calls");

    const shuffled = ["call.queued", "assistant.created", "tool.created"];
    const sorted = [...shuffled].sort(compareCanonicalEventOrder);
    expect(sorted).toEqual(["assistant.created", "tool.created", "call.queued"]);
  });
});
