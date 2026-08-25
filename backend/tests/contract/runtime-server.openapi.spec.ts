import { describe, expect, it } from "vitest";
import { PHASE1_OPENAPI } from "../../src/openapi/phase1-openapi.js";
import { AdvancedConfigSchema } from "../../src/modules/assistants/assistant.schemas.js";
import {
  MAX_RUNTIME_SERVER_HEADERS,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  RuntimeServerConfigSchema,
} from "../../src/modules/assistants/runtime-server.schemas.js";

/**
 * The published contract and the runtime validators must agree.
 *
 * A spec that advertises a field the API rejects is worse than a missing one: a client
 * builds against it and gets a 422 it cannot explain. That is exactly what happened here --
 * `advanced.serverUrl` stayed in the spec after the API stopped accepting it.
 */

const schemas = (PHASE1_OPENAPI as any).components.schemas;

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    url: "https://runtime.example.com/hooks",
    timeoutSeconds: 20,
    messages: [],
    credentialId: null,
    headers: [],
    retryPolicy: {
      strategy: "fixed",
      maxRetries: 0,
      baseDelaySeconds: 1,
      maxDelaySeconds: 60,
      nonRetryableStatusCodes: [400, 401, 403, 404],
    },
    networkPolicy: { staticEgressEnabled: false },
    encryptionPolicy: { encryptedPaths: [] },
    ...overrides,
  };
}

describe("Runtime Server OpenAPI contract", () => {
  it("no longer advertises advanced.serverUrl, which the API now rejects", () => {
    const advanced = schemas.AdvancedConfig;
    expect(Object.keys(advanced.properties)).not.toContain("serverUrl");
    expect(advanced.required).not.toContain("serverUrl");
    // And the validator agrees: sending it is a validation failure, not a silent drop.
    expect(AdvancedConfigSchema.safeParse({
      silenceTimeoutSeconds: 30,
      maxDurationSeconds: 600,
      backgroundSound: "off",
      recordingEnabled: true,
      privacyMode: false,
      serverUrlSecret: "",
      serverUrl: "https://runtime.example.com/hooks",
    }).success).toBe(false);
  });

  it("documents the Runtime Server on the Assistant resource and both write shapes", () => {
    expect(schemas.Assistant.properties.runtimeServer.$ref).toBe("#/components/schemas/RuntimeServerConfig");
    expect(schemas.Assistant.required).toContain("runtimeServer");
    expect(schemas.CreateAssistantRequest.properties.runtimeServer.$ref)
      .toBe("#/components/schemas/RuntimeServerConfigPatch");
    expect(schemas.PatchAssistantRequest.properties.runtimeServer.$ref)
      .toBe("#/components/schemas/RuntimeServerConfigPatch");
  });

  it("declares every field the validator requires, and no others", () => {
    const documented = Object.keys(schemas.RuntimeServerConfig.properties).sort();
    const validated = Object.keys(baseConfig()).sort();
    expect(documented).toEqual(validated);
    expect(schemas.RuntimeServerConfig.required.slice().sort()).toEqual(validated);
    // additionalProperties:false must match the validator's strictness, or a client is told
    // an unknown key is acceptable when the API will reject it.
    expect(schemas.RuntimeServerConfig.additionalProperties).toBe(false);
    expect(RuntimeServerConfigSchema.safeParse(baseConfig({ rogue: true })).success).toBe(false);
  });

  it("documents the same timeout bounds the validator enforces", () => {
    const timeout = schemas.RuntimeServerConfig.properties.timeoutSeconds;
    expect(timeout.minimum).toBe(MIN_TIMEOUT_SECONDS);
    expect(timeout.maximum).toBe(MAX_TIMEOUT_SECONDS);
    expect(RuntimeServerConfigSchema.safeParse(baseConfig({ timeoutSeconds: timeout.maximum })).success).toBe(true);
    expect(RuntimeServerConfigSchema.safeParse(baseConfig({ timeoutSeconds: timeout.maximum + 1 })).success).toBe(false);
    expect(RuntimeServerConfigSchema.safeParse(baseConfig({ timeoutSeconds: timeout.minimum - 1 })).success).toBe(false);
  });

  it("documents the same header bound the validator enforces", () => {
    const headers = schemas.RuntimeServerConfig.properties.headers;
    expect(headers.maxItems).toBe(MAX_RUNTIME_SERVER_HEADERS);
    const tooMany = Array.from({ length: headers.maxItems + 1 }, (_, i) => ({ name: `X-H${i}`, value: "v" }));
    expect(RuntimeServerConfigSchema.safeParse(baseConfig({ headers: tooMany })).success).toBe(false);
  });

  it("documents the same retry bounds the validator enforces", () => {
    const retry = schemas.RuntimeServerRetryPolicy.properties;
    expect(retry.strategy.enum).toEqual(["fixed", "exponential"]);
    for (const [field, bound] of [
      ["maxRetries", retry.maxRetries],
      ["baseDelaySeconds", retry.baseDelaySeconds],
    ] as const) {
      const over = { ...baseConfig().retryPolicy, [field]: bound.maximum + 1 };
      expect(RuntimeServerConfigSchema.safeParse(baseConfig({ retryPolicy: over })).success, field).toBe(false);
    }
  });

  it("marks header values write-only and says so, since reads never echo them", () => {
    const value = schemas.RuntimeServerHeader.properties.value;
    expect(String(value.description)).toMatch(/write-only/i);
    expect(String(value.description)).toMatch(/empty string/i);
  });

  it("states that capabilities without infrastructure are rejected, not stored inert", () => {
    const network = schemas.RuntimeServerConfig.properties.networkPolicy.properties.staticEgressEnabled;
    const encryption = schemas.RuntimeServerConfig.properties.encryptionPolicy.properties.encryptedPaths;
    expect(String(network.description)).toMatch(/REJECTED/);
    expect(String(encryption.description)).toMatch(/REJECTED/);
    // Documented behaviour and enforced behaviour agree.
    expect(RuntimeServerConfigSchema.safeParse(
      baseConfig({ networkPolicy: { staticEgressEnabled: true } }),
    ).success).toBe(false);
    expect(RuntimeServerConfigSchema.safeParse(
      baseConfig({ encryptionPolicy: { encryptedPaths: ["$.a"] } }),
    ).success).toBe(false);
  });

  it("describes the patch shape as merging nested sections rather than replacing them", () => {
    // Clients must not have to discover this by losing a retry policy in production.
    expect(String(schemas.RuntimeServerConfigPatch.description)).toMatch(/MERGED/);
    expect(schemas.RuntimeServerConfigPatch.additionalProperties).toBe(false);
  });

  it("does not let clients hardcode the runtime message catalogue", () => {
    // The catalogue grows; an enum in the spec would go stale and invite clients to encode
    // a fixed list. The description points at the namespace instead.
    const messages = schemas.RuntimeServerConfig.properties.messages;
    expect(messages.items.enum).toBeUndefined();
    expect(String(messages.description)).toMatch(/runtime/);
  });

  it("keeps the platform-event destination documented as a separate concern", () => {
    // Both appear on the Assistant. The spec must not let a reader conclude they are the
    // same destination or that one implies the other.
    const platform = String(schemas.CreateAssistantRequest.properties.platformWebhookUrl.description);
    expect(platform).toMatch(/PLATFORM/);
    expect(String(schemas.RuntimeServerConfig.description)).toMatch(/Distinct from platformWebhookUrl/);
  });
});
