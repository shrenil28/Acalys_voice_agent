import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNTIME_MESSAGE_TYPES,
  RUNTIME_MESSAGES,
  RUNTIME_MESSAGE_TYPES,
  isRequestResponseRuntimeMessage,
  isRuntimeMessageType,
  normalizeRuntimeMessageSelection,
  runtimeMessageDefinition,
  type RuntimeMessageType,
} from "../../src/common/runtime/runtime-message-catalog.js";
import { PLATFORM_EVENTS } from "../../src/common/events/event-catalog.js";

describe("Acalys runtime message catalog", () => {
  it("registers every type exactly once", () => {
    const types = RUNTIME_MESSAGES.map((message) => message.type);
    expect(new Set(types).size).toBe(types.length);
  });

  it("uses one consistent Acalys naming shape for every type", () => {
    // The external reference platform mixes kebab-case, dotted and camelCase in a single
    // list. Acalys deliberately does not inherit that: every type is lowercase
    // dot-separated segments, so the set stays parseable and additions stay predictable.
    for (const message of RUNTIME_MESSAGES) {
      expect(message.type, message.type).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
    }
  });

  it("namespaces every runtime message under `runtime.`", () => {
    // Disjointness from the platform catalog is structural, not a coincidence that has to
    // be rechecked by hand. Both catalogs naturally want `call.*` and `tool.*` -- and they
    // already collided on `call.status.updated` -- so the prefix keeps them separable by
    // construction as both grow.
    for (const message of RUNTIME_MESSAGES) {
      expect(message.type.startsWith("runtime."), message.type).toBe(true);
    }
    for (const event of PLATFORM_EVENTS) {
      expect(event.type.startsWith("runtime."), event.type).toBe(false);
    }
  });

  it("maps each external compatibility identifier to at most one Acalys type", () => {
    const aliases = RUNTIME_MESSAGES
      .map<string | null>((message) => message.wireCompatType)
      .filter((alias): alias is string => alias !== null);
    expect(new Set(aliases).size).toBe(aliases.length);
  });

  it("shares no identifier with the platform event catalog", () => {
    // The two outbound systems are separate contracts. A shared identifier would let a
    // reader -- or a future resolver -- believe one subscription implied the other.
    const platform = new Set<string>(PLATFORM_EVENTS.map((event) => event.type));
    for (const message of RUNTIME_MESSAGES) {
      expect(platform.has(message.type as string), message.type).toBe(false);
    }
  });

  it("keeps the default subscription narrow and notification-only", () => {
    // A broad default would ship transcripts and model output to a third-party endpoint
    // the moment the runtime goes live, without anyone opting in.
    expect(DEFAULT_RUNTIME_MESSAGE_TYPES.length).toBeGreaterThan(0);
    expect(DEFAULT_RUNTIME_MESSAGE_TYPES.length).toBeLessThan(RUNTIME_MESSAGE_TYPES.length / 2);
    for (const type of DEFAULT_RUNTIME_MESSAGE_TYPES) {
      expect(isRequestResponseRuntimeMessage(type), type).toBe(false);
    }
  });

  it("never defaults a message whose response steers the live call", () => {
    for (const message of RUNTIME_MESSAGES) {
      if (message.responseContract === "request_response") {
        expect(message.defaultEnabled, message.type).toBe(false);
      }
    }
  });

  it("records the owning subsystem for every message so nothing claims to be live", () => {
    for (const message of RUNTIME_MESSAGES) {
      expect(message.dependsOn, message.type).toBeTruthy();
    }
  });

  it("recognizes registered types and rejects unregistered ones", () => {
    expect(isRuntimeMessageType("runtime.call.status.updated")).toBe(true);
    expect(isRuntimeMessageType("status-update")).toBe(false);
    expect(isRuntimeMessageType("assistant.updated")).toBe(false);
    expect(isRuntimeMessageType("")).toBe(false);
    expect(isRuntimeMessageType("__proto__")).toBe(false);
  });

  it("returns a definition for every registered type", () => {
    for (const type of RUNTIME_MESSAGE_TYPES) {
      expect(runtimeMessageDefinition(type).type).toBe(type);
    }
  });

  it("normalizes a selection into catalog order regardless of input order", () => {
    // Version snapshots are hashed and diffed, so one configuration must have exactly one
    // representation. Input order must not read as a different configuration.
    const forward = normalizeRuntimeMessageSelection([
      "runtime.call.status.updated",
      "runtime.call.session.started",
    ]);
    const reversed = normalizeRuntimeMessageSelection([
      "runtime.call.session.started",
      "runtime.call.status.updated",
    ]);
    expect(forward).toEqual(reversed);
    expect(forward).toEqual(["runtime.call.session.started", "runtime.call.status.updated"]);
  });

  it("removes duplicates when normalizing", () => {
    const selection = normalizeRuntimeMessageSelection([
      "runtime.call.status.updated",
      "runtime.call.status.updated",
    ]);
    expect(selection).toEqual(["runtime.call.status.updated"]);
  });

  it("normalizes an empty selection to an empty list rather than the defaults", () => {
    // Empty means "deliver nothing", which is a legitimate configuration and must not be
    // silently re-expanded into the default subscription.
    expect(normalizeRuntimeMessageSelection([])).toEqual([]);
  });

  it("drops values that are not registered types", () => {
    const selection = normalizeRuntimeMessageSelection([
      "runtime.call.status.updated",
      "totally-made-up" as RuntimeMessageType,
    ]);
    expect(selection).toEqual(["runtime.call.status.updated"]);
  });
});
