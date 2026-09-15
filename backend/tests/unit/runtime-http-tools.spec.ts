import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/**
 * Reusable HTTP Tools, as the session sees them.
 *
 * The two things that must hold: the model gets to drive a real request, and the customer's
 * secrets never travel back into the model context with the answer.
 */

const SECRET = "Bearer SYNTHETIC-TOOL-TOKEN-4d5e6f";
const CREDENTIAL_SECRET = "SYNTHETIC-CREDENTIAL-SECRET-9a8b7c";

function snapshot(tools: AssistantVersionSnapshot["tools"] = []): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [], tools,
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
    parameters: { type: "object", properties: { email: { type: "string" } } },
    url: "https://tools.example.com/lookup",
    method: "POST",
    timeoutMs: 5_000,
    headers: { authorization: SECRET },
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

function credential(kind: "bearer" | "hmac" | "oauth2", overrides: Record<string, unknown> = {}) {
  return {
    id: `credential_${kind}`,
    kind,
    secret: CREDENTIAL_SECRET,
    encryptionEnabled: false,
    tokenUrl: kind === "oauth2" ? "https://identity.example.com/token" : null,
    clientId: kind === "oauth2" ? "client-id" : null,
    scope: kind === "oauth2" ? "tools.execute" : null,
    ...overrides,
  } as NonNullable<ResolvedRuntimeTool["credential"]>;
}

function clientReturning(result: RuntimeHttpToolResult) {
  const sent: RuntimeHttpToolRequest[] = [];
  return {
    sent,
    client: { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return result; }) },
  };
}

const ok = (body: string, statusCode = 200): RuntimeHttpToolResult => ({ outcome: "ok", statusCode, body, truncated: false });

const invoke = (name: string, args = "{}", callId = "c1") => ({ callId, name, arguments: args });

describe("reusable HTTP tools", () => {
  it("advertises a resolved Tool with its own parameter schema", () => {
    const { client } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });
    expect(set.definitions).toEqual([{
      name: "lookup_customer",
      description: "Look up a customer record.",
      parameters: { type: "object", properties: { email: { type: "string" } } },
    }]);
  });

  it("sends the model's arguments as a JSON body and returns the response", async () => {
    const { client, sent } = clientReturning(ok('{"tier":"gold"}'));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    const outcome = await set.execute(invoke("lookup_customer", '{"email":"a@example.com"}'));
    expect(sent[0]).toMatchObject({
      url: "https://tools.example.com/lookup",
      method: "POST",
      body: '{"email":"a@example.com"}',
      headers: { authorization: SECRET, "content-type": "application/json" },
    });
    expect(outcome.isError).toBeUndefined();
    expect(outcome.output).toContain('{"tier":"gold"}');
  });

  it("keeps idempotency stable for one logical Tool call and distinct across calls", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved()],
      client,
      context: { callId: "call_1", sessionId: "session_1" },
    });

    await set.execute(invoke("lookup_customer", "{}", "tool_call_1"));
    await set.execute(invoke("lookup_customer", "{}", "tool_call_1"));
    await set.execute(invoke("lookup_customer", "{}", "tool_call_2"));
    expect(sent[0]!.headers["idempotency-key"]).toBe(sent[1]!.headers["idempotency-key"]);
    expect(sent[2]!.headers["idempotency-key"]).not.toBe(sent[0]!.headers["idempotency-key"]);
    expect(sent[0]!.headers["idempotency-key"]).not.toContain("call_1");
  });

  it("puts arguments in the query string for methods without a body", async () => {
    const { client, sent } = clientReturning(ok("[]"));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved({ method: "GET" })], client });

    await set.execute(invoke("lookup_customer", '{"email":"a b&x=1"}'));
    // Encoded, so a value cannot break out into another parameter or into the path.
    expect(sent[0]!.url).toBe("https://tools.example.com/lookup?email=a+b%26x%3D1");
    expect(sent[0]!.body).toBeUndefined();
  });

  /**
   * The result goes straight into a model context. A model that can read the request headers
   * back can be talked into repeating them to the caller.
   */
  it("never returns the request headers or URL to the model", async () => {
    const { client } = clientReturning(ok('{"ok":true}'));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    const outcome = await set.execute(invoke("lookup_customer"));
    expect(outcome.output).not.toContain(SECRET);
    expect(outcome.output).not.toContain("tools.example.com");
  });

  it("tells the model when the tool could not be reached, without dropping the call", async () => {
    const { client } = clientReturning({ outcome: "error", reason: "transport error (Error)" });
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    const outcome = await set.execute(invoke("lookup_customer"));
    expect(outcome.isError).toBe(true);
    expect(outcome.endsCall).toBeUndefined();
    expect(outcome.output).toContain("could not be reached");
  });

  it("marks a non-2xx response as an error the model can talk around", async () => {
    const { client } = clientReturning(ok("not found", 404));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    const outcome = await set.execute(invoke("lookup_customer"));
    expect(outcome.isError).toBe(true);
    expect(outcome.output).toContain("404");
  });

  it("refuses malformed arguments from the model without making a request", async () => {
    // The model writes this string, so it can be anything at all.
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    const outcome = await set.execute(invoke("lookup_customer", "not json at all"));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.output).toContain("published schema");
    expect(sent).toEqual([]);
  });

  it("refuses an oversized model argument object before parsing or HTTP", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });
    const outcome = await set.execute(invoke("lookup_customer", JSON.stringify({ value: "x".repeat(70_000) })));
    expect(outcome).toMatchObject({ isError: true });
    expect(sent).toEqual([]);
  });

  it("refuses missing required, wrong-type and unknown strict arguments before HTTP", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ parameters: {
        type: "object",
        properties: { email: { type: "string" }, limit: { type: "integer", enum: [1, 5, 10] } },
        required: ["email"],
        additionalProperties: false,
      } })],
      client,
    });

    for (const args of ['{"limit":5}', '{"email":4}', '{"email":"a@b.c","limit":3}', '{"email":"a@b.c","admin":true}']) {
      await expect(set.execute(invoke("lookup_customer", args))).resolves.toMatchObject({ isError: true });
    }
    expect(sent).toEqual([]);
  });

  it("drops prototype keys the model tries to send", async () => {
    // JSON.parse really does create __proto__ as an own property.
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    await set.execute(invoke("lookup_customer", '{"__proto__":{"polluted":1},"email":"a@b.c"}'));
    expect(sent[0]!.body).toBe('{"email":"a@b.c"}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("drops prototype keys nested inside model tool arguments", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ parameters: {
        type: "object", properties: { profile: { type: "object" } }, required: ["profile"], additionalProperties: false,
      } })],
      client,
    });
    await set.execute(invoke("lookup_customer", '{"profile":{"name":"Ada","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}}'));
    expect(JSON.parse(sent[0]!.body ?? "{}")).toEqual({ profile: { name: "Ada" } });
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  /**
   * Static fields are configuration the customer fixed. A model that could overwrite one by
   * naming it in its arguments would be changing an account id, a tenant key or a price by
   * asking -- a privilege escalation dressed up as a tool call.
   */
  it("does not let the model override a static field", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ staticFields: [
        { key: "accountId", type: "String", value: "acct_real" },
        { key: "tier", type: "Number", value: "2" },
      ] })],
      client,
    });

    await set.execute(invoke("lookup_customer", '{"accountId":"acct_attacker","email":"a@b.c"}'));
    expect(JSON.parse(sent[0]!.body!)).toEqual({
      accountId: "acct_real",
      tier: 2,
      email: "a@b.c",
    });
  });

  it("applies static fields to query parameters too", async () => {
    const { client, sent } = clientReturning(ok("[]"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        method: "GET",
        staticFields: [{ key: "accountId", type: "String", value: "acct_real" }],
      })],
      client,
    });

    await set.execute(invoke("lookup_customer", '{"accountId":"acct_attacker"}'));
    expect(new URL(sent[0]!.url).searchParams.get("accountId")).toBe("acct_real");
  });

  it("applies a bearer credential only at execution and never returns it to the model", async () => {
    const { client, sent } = clientReturning(ok('{"ok":true}'));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ headers: {}, credential: credential("bearer") })],
      client,
    });

    const outcome = await set.execute(invoke("lookup_customer"));
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${CREDENTIAL_SECRET}`);
    expect(outcome.output).not.toContain(CREDENTIAL_SECRET);
  });

  it("obtains and caches an OAuth2 client-credentials token before calling the Tool", async () => {
    const sent: RuntimeHttpToolRequest[] = [];
    const client = {
      send: vi.fn(async (request: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult> => {
        sent.push(request);
        return request.url.includes("identity.example.com")
          ? ok('{"access_token":"oauth-access-token","token_type":"Bearer","expires_in":60}')
          : ok('{"ok":true}');
      }),
    };
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ headers: {}, credential: credential("oauth2") })],
      client,
    });

    await set.execute(invoke("lookup_customer", "{}", "call_1"));
    await set.execute(invoke("lookup_customer", "{}", "call_2"));

    expect(sent.filter((request) => request.url.includes("identity.example.com"))).toHaveLength(1);
    const toolRequests = sent.filter((request) => request.url.includes("tools.example.com"));
    expect(toolRequests).toHaveLength(2);
    expect(toolRequests[0]!.headers.authorization).toBe("Bearer oauth-access-token");
    expect(sent[0]!.body).toContain("grant_type=client_credentials");
  });

  it("signs HMAC requests over method, path, body hash, timestamp and nonce", async () => {
    const { client, sent } = clientReturning(ok('{"ok":true}'));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ headers: {}, credential: credential("hmac") })],
      client,
    });
    await set.execute(invoke("lookup_customer", '{"accountId":"acct_1"}'));

    const request = sent[0]!;
    const url = new URL(request.url);
    const canonical = [
      request.method,
      `${url.pathname}${url.search}`,
      request.headers["x-acalys-content-sha256"],
      request.headers["x-acalys-timestamp"],
      request.headers["x-acalys-nonce"],
    ].join("\n");
    expect(request.headers["x-acalys-signature"]).toBe(
      `v1=${createHmac("sha256", CREDENTIAL_SECRET).update(canonical).digest("hex")}`,
    );
    expect(request.headers["x-acalys-signature-version"]).toBe("v1");
  });

  it("encrypts configured paths with a versioned authenticated envelope", async () => {
    const { client, sent } = clientReturning(ok('{"ok":true}'));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        headers: {},
        credential: credential("bearer", { encryptionEnabled: true }),
        encryptedPaths: ["customer.ssn"],
      })],
      client,
    });
    await set.execute(invoke("lookup_customer", '{"customer":{"ssn":"123-45-6789","name":"Ada"}}'));

    const body = JSON.parse(sent[0]!.body!);
    expect(body.customer.name).toBe("Ada");
    expect(JSON.stringify(body)).not.toContain("123-45-6789");
    const envelope = body.customer.ssn.$acalysEncrypted;
    expect(envelope).toMatchObject({ version: 1, algorithm: "A256GCM", keyId: "credential_bearer" });

    const key = Buffer.from(hkdfSync(
      "sha256",
      Buffer.from(CREDENTIAL_SECRET),
      Buffer.from("acalys-runtime-tool-field"),
      Buffer.from("v1"),
      32,
    ));
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64url"));
    decipher.setAAD(Buffer.from("customer.ssn"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
    expect(JSON.parse(plaintext)).toBe("123-45-6789");
  });

  it("extracts response aliases into the per-call bag for a later static field", async () => {
    const sent: RuntimeHttpToolRequest[] = [];
    const client = {
      send: vi.fn(async (request: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult> => {
        sent.push(request);
        return request.url.includes("/lookup")
          ? ok('{"data":{"accountId":"acct_from_server"}}')
          : ok('{"created":true}');
      }),
    };
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [
        resolved({ name: "lookup_customer", aliases: [{ from: "data.accountId", to: "accountId" }] }),
        resolved({
          toolId: "tool_2",
          versionId: "toolv_2",
          name: "create_order",
          url: "https://tools.example.com/order",
          staticFields: [{ key: "accountId", type: "String", value: "{{ accountId }}" }],
        }),
      ],
      client,
    });

    await set.execute(invoke("lookup_customer"));
    await set.execute({ callId: "c2", name: "create_order", arguments: '{"item":"book"}' });
    expect(JSON.parse(sent[1]!.body!)).toEqual({ item: "book", accountId: "acct_from_server" });
  });

  it("exposes only bounded runtime-owned context to static templates", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ staticFields: [
        { key: "callId", type: "String", value: "{{ call.id }}" },
        { key: "sessionId", type: "String", value: "session={{ runtime.sessionId }}" },
      ] })],
      client,
      context: { callId: "call_pinned", sessionId: "session_pinned" },
    });

    await set.execute(invoke("lookup_customer"));
    expect(JSON.parse(sent[0]!.body!)).toMatchObject({
      callId: "call_pinned",
      sessionId: "session=session_pinned",
    });
  });

  it("commits no response variables when any required extraction fails", async () => {
    const sent: RuntimeHttpToolRequest[] = [];
    const client = {
      send: vi.fn(async (request: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult> => {
        sent.push(request);
        return request.url.endsWith("/lookup")
          ? ok('{"customerId":"must-not-commit"}')
          : ok("{}");
      }),
    };
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [
        resolved({ responseVariables: [
          { name: "customerId", type: "String", required: true },
          { name: "tier", type: "String", required: true },
        ] }),
        resolved({
          toolId: "tool_2",
          versionId: "toolv_2",
          name: "create_order",
          url: "https://tools.example.com/order",
          staticFields: [{ key: "customerId", type: "String", value: "{{ customerId }}" }],
        }),
      ],
      client,
    });

    await expect(set.execute(invoke("lookup_customer"))).resolves.toMatchObject({ isError: true });
    await expect(set.execute(invoke("create_order"))).resolves.toMatchObject({ isError: true });
    expect(sent).toHaveLength(1);
  });

  it("never calls the Tool when OAuth token acquisition fails", async () => {
    const sent: RuntimeHttpToolRequest[] = [];
    const client = {
      send: vi.fn(async (request: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult> => {
        sent.push(request);
        return ok('{"access_token":"bad\\nheader","token_type":"Bearer"}');
      }),
    };
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ headers: {}, credential: credential("oauth2") })],
      client,
    });

    const outcome = await set.execute(invoke("lookup_customer"));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.output).not.toContain("bad");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain("identity.example.com");
  });

  it("fails a response contract when a required variable has the wrong type", async () => {
    const { client } = clientReturning(ok('{"accountId":42,"optional":"present"}'));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        responseVariables: [
          { name: "optional", type: "String", required: false },
          { name: "accountId", type: "String", required: true },
        ],
      })],
      client,
    });
    const outcome = await set.execute(invoke("lookup_customer"));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.output).toContain("wrong type");
  });

  it("does not treat an array as a declared Object response variable", async () => {
    const { client } = clientReturning(ok('{"record":[]}'));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ responseVariables: [{ name: "record", type: "Object", required: true }] })],
      client,
    });
    await expect(set.execute(invoke("lookup_customer"))).resolves.toMatchObject({ isError: true });
  });

  it("passes the static-egress requirement to the transport boundary", async () => {
    const { client, sent } = clientReturning(ok("{}"));
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ requireStaticEgress: true })],
      client,
    });
    await set.execute(invoke("lookup_customer"));
    expect(sent[0]!.requireStaticEgress).toBe(true);
  });

  it("reports truncation so the model knows the answer is partial", async () => {
    const { client } = clientReturning({ outcome: "ok", statusCode: 200, body: "x".repeat(50), truncated: true });
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client });

    expect((await set.execute(invoke("lookup_customer"))).output).toContain("truncated");
  });

  it("refuses an inline and reusable Tool claiming one model name", () => {
    const { client } = clientReturning(ok("{}"));
    expect(() => buildRuntimeToolSet(
      snapshot([{ type: "endCall", name: "End", description: "inline wins", enabled: true, functionName: "shared" }]),
      { tools: [resolved({ name: "shared" })], client },
    )).toThrow(/ambiguous/i);
  });
});
