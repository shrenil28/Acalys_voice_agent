import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/**
 * Prototype-pollution reachability for the Tool request path, and what happens when a
 * configured encrypted path does not match the request.
 *
 * Two of the keys used to build a request are customer configuration rather than server
 * constants -- a static field's `key` and an entry in `encryptedPaths` -- and both end up
 * indexing a plain object.
 *
 * The pollution cases below are defence in depth: they cannot currently reach the unguarded
 * write, because `structuredClone` strips the prototype and `writePath` gates its traversal on
 * `Object.hasOwn`. They are kept so that if either of those two protections is ever removed,
 * something fails here rather than in production.
 */

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

function resolved(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_1",
    versionId: "toolv_1",
    name: "lookup_customer",
    description: "Look up a customer record.",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    url: "https://tools.example.com/lookup",
    method: "POST",
    timeoutMs: 5_000,
    headers: {},
    staticFields: [],
    responseVariables: [],
    aliases: [],
    encryptedPaths: [],
    requireStaticEgress: false,
    credential: null,
    async: false,
    messages: [],
    protocol: "direct",
    sharedContext: NO_SHARED_CONTEXT,
    destination: null,
    signingSecret: null,
    ...overrides,
  };
}

function clientCapturing() {
  const sent: RuntimeHttpToolRequest[] = [];
  const result: RuntimeHttpToolResult = { outcome: "ok", statusCode: 200, body: "{}", truncated: false };
  return { sent, client: { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return result; }) } };
}

const invoke = (args: string) => ({ callId: "c1", name: "lookup_customer", arguments: args });

describe("tool request construction cannot pollute a prototype", () => {
  it("does not pollute when a static field is keyed __proto__", async () => {
    // `key` is customer configuration, and it indexes the object the body is built from.
    const { client, sent } = clientCapturing();
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        staticFields: [{ key: "__proto__", type: "Object", value: '{"polluted":"yes"}' }],
      })],
      client,
    });

    await set.execute(invoke('{"email":"a@b.c"}'));

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("polluted");
    // Whatever the tool decided to send, it must not smuggle the key through.
    if (sent.length > 0) expect(JSON.parse(sent[0]!.body ?? "{}").polluted).toBeUndefined();
  });

  it("does not pollute when a static field is keyed constructor", async () => {
    const { client } = clientCapturing();
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        staticFields: [{ key: "constructor", type: "Object", value: '{"polluted":"yes"}' }],
      })],
      client,
    });

    await set.execute(invoke("{}"));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not pollute when an encrypted path names __proto__", async () => {
    // encryptedPaths is customer configuration, and its last segment is written back into the
    // body after encryption.
    const { client } = clientCapturing();
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        encryptedPaths: ["__proto__", "__proto__.polluted", "constructor.prototype.polluted"],
        credential: {
          id: "credential_bearer",
          kind: "bearer",
          secret: "SYNTHETIC-SECRET-abc123",
          encryptionEnabled: true,
          tokenUrl: null,
          clientId: null,
          scope: null,
        },
      })],
      client,
    });

    await set.execute(invoke('{"email":"a@b.c"}'));

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("polluted");
    expect(Object.prototype).not.toHaveProperty("$acalysEncrypted");
  });

  it("does not pollute from a model argument naming a prototype key", async () => {
    // JSON.parse really does create __proto__ as an own property.
    const { client, sent } = clientCapturing();
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    await set.execute(invoke('{"__proto__":{"polluted":"yes"},"constructor":{"polluted":"yes"},"email":"a@b.c"}'));

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if (sent.length > 0) expect(JSON.parse(sent[0]!.body ?? "{}").polluted).toBeUndefined();
  });
});

/**
 * Admission rejects an unknown top-level encrypted field for a strict Tool, but its published
 * schema is deliberately shallow and cannot prove nested paths. Execution is therefore the
 * final fail-closed boundary: a nested typo or omitted optional encrypted value must never let
 * an apparently successful request carry the intended field in plaintext.
 */
describe("an encrypted path the executor cannot match", () => {
  it("fails closed without sending the request", async () => {
    const { client, sent } = clientCapturing();
    // Constructed directly, bypassing the resolver -- the resolver would not produce this.
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        encryptedPaths: ["card.number"],
        credential: {
          id: "credential_bearer",
          kind: "bearer",
          secret: "SYNTHETIC-SECRET-abc123",
          encryptionEnabled: true,
          tokenUrl: null,
          clientId: null,
          scope: null,
        },
      })],
      client,
    });

    const outcome = await set.execute(invoke('{"cardNumber":"4111111111111111"}'));

    expect(outcome).toEqual({
      output: "The lookup_customer tool could not encrypt its configured request fields.",
      isError: true,
    });
    expect(sent).toHaveLength(0);
  });
});
