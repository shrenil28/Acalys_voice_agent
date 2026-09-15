import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CALL_ARTIFACT_LOG_EVENT_TYPES,
  isCallArtifactLogEventType,
  normalizeLogErrorCode,
  sanitizeLogPayload,
} from "../../src/modules/runtime/logging/call-artifact-log-events.js";

/**
 * The constraint as the database holds it now: the LAST migration that defines it, in migration
 * order. Pinning 0042 would compare the runtime against a list a later migration has replaced.
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(MIGRATIONS_DIR, name), "utf8"))
  .filter((sql) => sql.includes("call_artifact_log_events_type_chk CHECK (event_type IN ("))
  .at(-1)!;

/**
 * The event allowlist is written down twice: as a PostgreSQL CHECK, which is the authority, and
 * in TypeScript, so the runtime can be type-checked against it. Two copies that can disagree
 * are worse than one in either place, so this parses the constraint and compares them.
 */
describe("call log event taxonomy", () => {
  it("matches the allowlist PostgreSQL enforces", () => {
    const match = /call_artifact_log_events_type_chk CHECK \(event_type IN \(([\s\S]*?)\)\)/.exec(MIGRATION);
    expect(match).not.toBeNull();
    const sqlTypes = [...match![1]!.matchAll(/'([a-z0-9._]+)'/g)].map((entry) => entry[1]!).sort();
    expect(sqlTypes).toEqual([...CALL_ARTIFACT_LOG_EVENT_TYPES].sort());
  });

  it("recognises only the types it declares", () => {
    expect(isCallArtifactLogEventType("tool.execution.completed")).toBe(true);
    // The failure this prevents: incidental application output becoming a customer artifact.
    expect(isCallArtifactLogEventType("stdout.captured")).toBe(false);
    expect(isCallArtifactLogEventType("model.request.prompt")).toBe(false);
  });
});

describe("call log payload sanitizer", () => {
  it("keeps only the keys the event type declares", () => {
    const safe = sanitizeLogPayload("tool.execution.completed", {
      toolName: "lookup_account",
      characterCount: 42,
      endsCall: false,
      // None of these are on the allowlist, and none may survive.
      arguments: '{"pan":"4111111111111111"}',
      result: "balance is 42",
      requestHeaders: { authorization: "Bearer sk-live-secret" },
    });
    expect(safe).toEqual({ toolName: "lookup_account", characterCount: 42, endsCall: false });
  });

  it("never persists a nested object, however it is labelled", () => {
    // An object is the shape a raw request, response or header collection arrives in. Allowing
    // one through would make the allowlist decorative.
    const safe = sanitizeLogPayload("model.request.completed", {
      turn: 1,
      model: { name: "gpt-4", apiKey: "sk-live-secret" } as unknown as string,
      provider: ["openai"] as unknown as string,
    });
    expect(safe).toEqual({ turn: 1 });
  });

  it("redacts an allowlisted string, because customers author some of them", () => {
    // A tool NAME is customer-authored. A customer who names a tool after a token would
    // otherwise put that token in a durable, customer-visible artifact.
    const safe = sanitizeLogPayload("tool.execution.started", {
      toolName: "call_with authorization: Bearer sk-live-abcdef123456",
    });
    expect(JSON.stringify(safe)).not.toContain("sk-live-abcdef123456");
    expect(JSON.stringify(safe)).toContain("REDACTED");
  });

  it("drops a payload that exceeds the durable bound rather than truncating it", () => {
    const safe = sanitizeLogPayload("tool.execution.completed", { toolName: "x".repeat(300) });
    // The string bound applies first; the row-level bound is the backstop.
    expect(JSON.stringify(safe).length).toBeLessThanOrEqual(4_096);
  });

  it("keeps a synthesis's segment count, voice provider and fallback depth", () => {
    // These were sent before and silently dropped, so the log could not say which voice actually spoke.
    expect(sanitizeLogPayload("voice.synthesis.completed", {
      frameCount: 10,
      characterCount: 80,
      segmentCount: 2,
      cacheHits: 1,
      voiceProvider: "elevenlabs",
      fallbackDepth: 1,
    })).toEqual({
      frameCount: 10,
      characterCount: 80,
      segmentCount: 2,
      cacheHits: 1,
      voiceProvider: "elevenlabs",
      fallbackDepth: 1,
    });
  });

  it("ignores values that are not finite numbers", () => {
    expect(sanitizeLogPayload("voice.synthesis.completed", {
      frameCount: Number.NaN,
      characterCount: 12,
    })).toEqual({ characterCount: 12 });
  });
});

describe("call log error normalization", () => {
  it("reduces provider text to a stable code", () => {
    // The failure this prevents: a raw upstream error carrying a URL with a query string, a
    // response body, or a header into a customer-visible artifact.
    expect(normalizeLogErrorCode("upstream 502 at https://psp.internal/charge?key=abcd1234"))
      .toBe("runtime_error");
    expect(normalizeLogErrorCode(undefined)).toBe("runtime_error");
    expect(normalizeLogErrorCode("", "extraction_failed")).toBe("extraction_failed");
  });

  it("preserves an already-normalized code", () => {
    expect(normalizeLogErrorCode("provider_timeout")).toBe("provider_timeout");
    expect(normalizeLogErrorCode("PROVIDER_RATE_LIMITED")).toBe("provider_rate_limited");
  });
});
