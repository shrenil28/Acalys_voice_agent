import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeResolutions, organizationCredentials, phoneNumbers, toolVersionHttpHeaders, toolVersions } from "../../src/common/db/schema.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { TOOL_CALLS_RUNTIME_MESSAGE, destinationUrlHash } from "../../src/modules/runtime/tool-call-routing.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * What the runtime is allowed to execute for one admitted Call.
 *
 * The rule this holds: the runtime executes the Tool version the CONTROL PLANE froze at
 * admission, never whatever is published now. Everything goes through the real Call flow
 * rather than seeded rows, because the database refuses fabricated resolutions -- and that
 * refusal is itself part of the guarantee.
 */

const PASSWORD = "correct-horse-battery-staple";
const BEARER_SECRET = "SYNTHETIC-TOOL-BEARER-7c8d9e0f";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("runtime tool resolution", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let resolver: RuntimeToolResolutionService;
  let cookie = "";
  let orgId = "";
  let foreignOrgId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function signup(email: string, organizationName: string) {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email, password: PASSWORD, organizationName },
    });
    expect(response.statusCode).toBe(201);
    return {
      cookie: sessionCookie(response.headers["set-cookie"]),
      orgId: json<any>(response).organization.id as string,
    };
  }

  /** Creates an organization credential of the given kind. */
  async function credential(name: string, kind: "bearer" | "oauth2" | "hmac", encryptionEnabled = false) {
    const payload = kind === "bearer"
      ? { kind, name, token: BEARER_SECRET, encryptionEnabled }
      : kind === "hmac"
        ? { kind, name, signingSecret: BEARER_SECRET, encryptionEnabled }
        : {
            kind,
            name,
            tokenUrl: "https://auth.example.com/token",
            clientId: "client",
            clientSecret: BEARER_SECRET,
            scope: "read:customers",
            encryptionEnabled,
          };
    const response = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload,
    });
    expect(response.statusCode).toBe(201);
    return json<any>(response).id as string;
  }

  /**
   * Creates a Tool, gives it a real endpoint, and publishes v1.
   *
   * A freshly created Tool has no request URL, which the resolver correctly refuses -- so a
   * fixture that skipped this would be testing the empty case while claiming to test the
   * configured one.
   */
  async function publishedTool(
    name: string,
    apiType = "function",
    staticBodyFields?: unknown[],
    credentialId?: string,
    fnOverrides: Record<string, unknown> = {},
    patchOverrides: Record<string, unknown> = {},
  ) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType },
    });
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);

    const configured = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {
        ...patchOverrides,
        fn: {
          requestUrl: `https://tools.example.com/${name}`,
          httpMethod: "POST",
          timeoutSec: 12,
          ...(staticBodyFields ? { staticBodyFields } : {}),
          ...(credentialId ? { credential: credentialId } : {}),
          ...fnOverrides,
        },
      },
    });
    expect(configured.statusCode).toBe(200);

    const published = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    // The publish response reports labels, not ids. The version list is where the identity
    // the runtime resolves against actually lives.
    const versions = await inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie },
    });
    expect(versions.statusCode).toBe(200);
    const current = json<any[]>(versions).find((version) => version.current) ?? json<any[]>(versions).at(-1);
    expect(current?.id).toBeTruthy();
    return { id: tool.id as string, versionId: current!.id as string };
  }

  /**
   * A published Assistant bound to `toolIds`, plus a Call that admits it.
   *
   * `configure` is PATCHed onto the Assistant before it is published, the way the dashboard saves
   * a Runtime Server and its signing secret; `phoneNumberId` places the Call outbound through that
   * number instead of on the web.
   */
  async function callUsing(
    toolIds: string[],
    assistantName: string,
    options: { configure?: Record<string, unknown>; phoneNumberId?: string } = {},
  ) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: assistantName },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    if (options.configure) {
      const configured = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
        headers: { cookie, "if-match": created.headers.etag as string }, payload: options.configure,
      });
      expect(configured.statusCode, configured.body).toBe(200);
    }

    const bindings = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`, headers: { cookie },
    });
    const replaced = await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`,
      headers: { cookie, "if-match": bindings.headers.etag as string },
      payload: { bindings: toolIds.map((toolId) => ({ toolId, versionMode: "latest", toolVersionId: null })) },
    });
    expect(replaced.statusCode).toBe(200);

    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
    });
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: options.phoneNumberId
        ? { assistantId: assistant.id, phoneNumberId: options.phoneNumberId, customer: { number: "+14155557001" } }
        : { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(call.statusCode).toBe(201);
    return json<any>(call).id as string;
  }

  /** The route admission froze for one Tool on one Call, read straight from the durable row. */
  async function frozenRoute(callId: string, toolId: string) {
    const [row] = await db.db.select({ toolVersions: callRuntimeResolutions.toolVersions })
      .from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)));
    return row!.toolVersions.find((entry) => entry.toolId === toolId)?.route;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    resolver = app.get(RuntimeToolResolutionService);
    const owner = await signup("runtime-tools@example.com", "Runtime Tools Org");
    cookie = owner.cookie;
    orgId = owner.orgId;
    foreignOrgId = (await signup("runtime-tools-foreign@example.com", "Foreign Tools Org")).orgId;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("returns nothing for a Call that admitted no Tools", async () => {
    const callId = await callUsing([], "No Tools Assistant");
    expect(await resolver.resolve(orgId, callId)).toEqual({ executable: [], voicemail: [], control: [], unresolvable: [] });
  });

  it("resolves the exact version the Call was admitted with", async () => {
    const tool = await publishedTool("lookup_customer");
    const callId = await callUsing([tool.id], "Lookup Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable).toHaveLength(1);
    expect(resolved.executable[0]).toMatchObject({
      toolId: tool.id,
      versionId: tool.versionId,
      method: "POST",
    });
    expect(resolved.executable[0]!.timeoutMs).toBeGreaterThan(0);
  });

  it("resolves an envelope Tool to its Server URL with its protocol and shared context, and a direct Tool as before", async () => {
    const shared = { customer: true, phoneNumber: false, conversation: true, variables: false };
    const envelope = await publishedTool("order_webhook", "function", undefined, undefined, {
      serverUrl: "https://hooks.example.com/tool-calls",
      protocol: "compatible-tool-call-envelope",
      sharedContext: shared,
    });
    const direct = await publishedTool("order_direct", "function", undefined, undefined, {
      serverUrl: "https://hooks.example.com/tool-calls",
    });
    const callId = await callUsing([envelope.id, direct.id], "Envelope Tool Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    const byName = new Map(resolved.executable.map((tool) => [tool.name, tool]));
    expect(byName.get("order_webhook")).toMatchObject({
      versionId: envelope.versionId,
      url: "https://hooks.example.com/tool-calls",
      protocol: "compatible-tool-call-envelope",
      sharedContext: shared,
    });
    // No protocol stored: the request URL still wins, and nothing is shared.
    expect(byName.get("order_direct")).toMatchObject({
      url: "https://tools.example.com/order_direct",
      protocol: "direct",
      sharedContext: { customer: false, phoneNumber: false, conversation: false, variables: false },
    });
  });

  it("inherits a subscribed Assistant Runtime Server, with that server's own headers and signing secret", async () => {
    const runtimeUrl = "https://runtime.example.com/acalys";
    const toolCredential = await credential("Envelope Tool Credential", "bearer");
    const tool = await publishedTool("inherits_runtime_server", "function", undefined, toolCredential, {
      serverUrl: "", protocol: "tool-call-envelope",
    });
    const callId = await callUsing([tool.id], "Runtime Server Destination Assistant", {
      configure: {
        runtimeServer: {
          url: runtimeUrl,
          messages: [TOOL_CALLS_RUNTIME_MESSAGE],
          headers: [{ name: "X-Runtime-Key", value: "SYNTHETIC-RUNTIME-HEADER-51" }],
        },
        advanced: { serverUrlSecret: "SYNTHETIC-RUNTIME-SIGNING-52" },
      },
    });

    // Frozen at admission as a destination kind and a hash: the URL itself is never recorded.
    const route = await frozenRoute(callId, tool.id);
    expect(route).toEqual({ destination: "assistant_runtime_server", urlHash: destinationUrlHash(runtimeUrl) });
    const [row] = await db.db.select({ toolVersions: callRuntimeResolutions.toolVersions }).from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, callId));
    expect(JSON.stringify(row)).not.toContain("runtime.example.com");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]).toMatchObject({
      url: runtimeUrl,
      destination: "assistant_runtime_server",
      headers: { "X-Runtime-Key": "SYNTHETIC-RUNTIME-HEADER-51" },
      signingSecret: "SYNTHETIC-RUNTIME-SIGNING-52",
      // Destination-scoped: the Tool's own credential never travels to the inherited server.
      credential: null,
    });
  });

  it("refuses encrypted request paths at an inherited destination, whose key the Tool does not own", async () => {
    const tool = await publishedTool("encrypted_inherits_runtime_server", "function", undefined, undefined, {
      serverUrl: "", protocol: "tool-call-envelope", encryptedPaths: ["id"],
    });
    const callId = await callUsing([tool.id], "Encrypted Inherited Destination Assistant", {
      configure: { runtimeServer: { url: "https://runtime.example.com/encrypted", messages: [TOOL_CALLS_RUNTIME_MESSAGE] } },
    });

    expect(await frozenRoute(callId, tool.id))
      .toEqual({ destination: "assistant_runtime_server", urlHash: destinationUrlHash("https://runtime.example.com/encrypted") });
    expect((await resolver.resolve(orgId, callId)).unresolvable).toEqual([
      { toolId: tool.id, versionId: tool.versionId, reason: "encrypted_paths_require_tool_server" },
    ]);
  });

  it("never inherits a Runtime Server that has not subscribed to tool calls", async () => {
    const tool = await publishedTool("unsubscribed_runtime_server", "function", undefined, undefined, {
      serverUrl: "", protocol: "compatible-tool-call-envelope",
    });
    const callId = await callUsing([tool.id], "Unsubscribed Runtime Server Assistant", {
      configure: { runtimeServer: { url: "https://runtime.example.com/unsubscribed", messages: [] } },
    });

    expect(await frozenRoute(callId, tool.id)).toBeUndefined();
    expect((await resolver.resolve(orgId, callId)).unresolvable).toEqual([
      { toolId: tool.id, versionId: tool.versionId, reason: "no_tool_call_destination" },
    ]);
  });

  it("refuses a routed Runtime Server whose URL has changed since the Call was admitted", async () => {
    const tool = await publishedTool("moved_runtime_server", "function", undefined, undefined, {
      serverUrl: "", protocol: "tool-call-envelope",
    });
    const assistantName = "Moved Runtime Server Assistant";
    const callId = await callUsing([tool.id], assistantName, {
      configure: {
        runtimeServer: { url: "https://runtime.example.com/before", messages: [TOOL_CALLS_RUNTIME_MESSAGE] },
        advanced: { serverUrlSecret: "SYNTHETIC-MOVED-SIGNING-53" },
      },
    });
    const [admitted] = await db.db.select({ assistantId: callRuntimeResolutions.assistantId })
      .from(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, callId));

    // The Assistant's Runtime Server moves and is republished while the Call is still queued.
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${admitted!.assistantId}`, headers: { cookie } });
    const moved = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${admitted!.assistantId}`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { runtimeServer: { url: "https://runtime.example.com/after" } },
    });
    expect(moved.statusCode).toBe(200);
    const republished = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${admitted!.assistantId}/publish`,
      headers: { cookie, "if-match": moved.headers.etag as string }, payload: {},
    });
    expect(republished.statusCode).toBe(200);

    // The current signing secret is never sent to the URL routing chose before the move.
    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable).toEqual([
      { toolId: tool.id, versionId: tool.versionId, reason: "tool_call_destination_changed" },
    ]);
  });

  it("falls back to the Call's subscribed phone number server last, and stops when it unsubscribes", async () => {
    const phoneNumberId = "pn_tool_destination";
    const phoneUrl = "https://phone.example.com/acalys";
    await db.db.insert(phoneNumbers).values({
      id: phoneNumberId, orgId, provider: "twilio", number: "+14155557000", name: "Tool Destination Number",
      server: { url: phoneUrl, timeoutSeconds: 90, headerNames: [], messages: [TOOL_CALLS_RUNTIME_MESSAGE], networkPolicy: { staticEgressEnabled: false } },
    });
    const tool = await publishedTool("inherits_phone_number_server", "function", undefined, undefined, {
      serverUrl: "", protocol: "compatible-tool-call-envelope",
    });
    const callId = await callUsing([tool.id], "Phone Number Destination Assistant", { phoneNumberId });

    expect(await frozenRoute(callId, tool.id))
      .toEqual({ destination: "phone_number_server", urlHash: destinationUrlHash(phoneUrl) });
    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]).toMatchObject({
      url: phoneUrl,
      destination: "phone_number_server",
      signingSecret: null,
      // A caller waits in silence for a synchronous Tool, whatever the number's server allows.
      timeoutMs: 60_000,
    });

    await db.db.update(phoneNumbers).set({
      server: { url: phoneUrl, timeoutSeconds: 90, headerNames: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
    }).where(eq(phoneNumbers.id, phoneNumberId));
    expect((await resolver.resolve(orgId, callId)).unresolvable).toEqual([
      { toolId: tool.id, versionId: tool.versionId, reason: "tool_call_destination_unsubscribed" },
    ]);
  });

  it("refuses to publish a synchronous Tool that waits over 60 seconds", async () => {
    for (const [name, fn, field] of [
      ["slow_sync", { requestUrl: "https://tools.example.com/slow", timeoutSec: 120 }, "fn.timeoutSec"],
    ] as const) {
      const created = await inject({ method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" } });
      expect(created.statusCode).toBe(201);
      const tool = json<any>(created);
      const configured = await inject({
        method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
        headers: { cookie, "if-match": created.headers.etag as string }, payload: { fn },
      });
      expect(configured.statusCode).toBe(200);
      const published = await inject({
        method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
        headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
      });
      expect(published.statusCode, name).toBeGreaterThanOrEqual(400);
      expect(published.statusCode, name).toBeLessThan(500);
      expect(published.body, name).toContain(field);
    }
  });

  it("refuses invalid or duplicate model-visible Tool names instead of dropping one", async () => {
    const invalid = await publishedTool("not callable");
    const invalidCall = await callUsing([invalid.id], "Invalid Tool Name Assistant");
    expect((await resolver.resolve(orgId, invalidCall)).unresolvable[0]!.reason)
      .toBe("invalid_model_tool_name");

    const first = await publishedTool("same_name");
    const second = await publishedTool("same_name");
    const duplicateCall = await callUsing([first.id, second.id], "Duplicate Tool Name Assistant");
    const duplicate = await resolver.resolve(orgId, duplicateCall);
    expect(duplicate.unresolvable.some((item) => item.reason === "duplicate_model_tool_name")).toBe(true);
  });

  it("converts editor enum text to the published JSON-Schema value types", async () => {
    const tool = await publishedTool("typed_parameters", "function", undefined, undefined, {}, {
      strict: true,
      parameters: {
        locked: true,
        properties: [
          { id: "p_1", name: "limit", type: "number", defaultValue: "", description: "Limit", enumValues: ["1", "5"], required: true },
          { id: "p_2", name: "enabled", type: "boolean", defaultValue: "", description: "Enabled", enumValues: ["true", "false"], required: true },
        ],
      },
    });
    const callId = await callUsing([tool.id], "Typed Parameters Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.parameters).toMatchObject({
      properties: {
        limit: { type: "number", enum: [1, 5] },
        enabled: { type: "boolean", enum: [true, false] },
      },
      required: ["limit", "enabled"],
      additionalProperties: false,
    });
  });

  /**
   * The point of freezing the resolution: republishing a Tool during a call must not change
   * what the assistant executes half way through a conversation.
   */
  it("keeps executing the admitted version after the Tool is republished", async () => {
    const tool = await publishedTool("stable_tool");
    const callId = await callUsing([tool.id], "Stable Assistant");

    const current = await inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie },
    });
    await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { description: "changed after admission" },
    });
    const reread = await inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie },
    });
    const republished = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": reread.headers.etag as string }, payload: {},
    });
    expect(republished.statusCode).toBe(200);
    expect(json<any>(republished).publishedVersionId).not.toBe(tool.versionId);

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable[0]!.versionId).toBe(tool.versionId);
  });

  it("coerces static body fields to their declared types", async () => {
    // Stored as text whatever the type says. Sending "3" where an endpoint expects 3 is the
    // kind of mismatch that fails silently at the far end.
    const tool = await publishedTool("typed_tool", "function", [
      { id: "sbf_1", key: "accountId", type: "String", value: "acct_1" },
      { id: "sbf_2", key: "limit", type: "Number", value: "25" },
      { id: "sbf_3", key: "dryRun", type: "Boolean", value: "false" },
      { id: "sbf_4", key: "meta", type: "Object", value: '{"source":"acalys"}' },
    ]);
    const callId = await callUsing([tool.id], "Typed Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable[0]!.staticFields).toEqual([
      { key: "accountId", type: "String", value: "acct_1" },
      { key: "limit", type: "Number", value: "25" },
      { key: "dryRun", type: "Boolean", value: "false" },
      { key: "meta", type: "Object", value: '{"source":"acalys"}' },
    ]);
  });

  it("refuses a static field whose value cannot satisfy its declared type", async () => {
    // Every request would carry a wrong value. Refusing at admission beats discovering it
    // when an endpoint rejects a live call.
    const tool = await publishedTool("bad_static_tool", "function", [
      { id: "sbf_1", key: "limit", type: "Number", value: "not a number" },
    ]);
    const callId = await callUsing([tool.id], "Bad Static Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]!.reason).toBe("invalid_static_body_field");
  });

  /** Every field a lifecycle message carries, as the editor sends it. */
  const toolMessage = (overrides: Record<string, unknown>) => ({
    id: `msg_${Math.random().toString(36).slice(2)}`,
    trigger: "request-start", option: "custom", variantMode: false, variants: [], waitForSpoken: false,
    content: "", aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000, conditions: [],
    ...overrides,
  });

  it("freezes the admitted version's lifecycle messages for the runtime to speak", async () => {
    const tool = await publishedTool("booking_with_messages", "function", undefined, undefined, {}, {
      messages: [
        toolMessage({
          content: "Checking that for you, {{name}}.", waitForSpoken: true,
          conditions: [{ id: "cond_1", parameter: "partySize", operator: ">", value: "4" }],
        }),
        toolMessage({ trigger: "request-response-delayed", option: "default", variants: ["Still checking."], timingMs: 4_000 }),
        toolMessage({ trigger: "request-complete", option: "default", content: "You're booked.", endCallAfterSpoken: true }),
      ],
    });
    const callId = await callUsing([tool.id], "Booking Messages Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.async).toBe(false);
    // Editor ids are gone; what the caller can hear is exactly what was published.
    expect(resolved.executable[0]!.messages).toEqual([
      {
        trigger: "request-start", option: "custom", variantMode: false, variants: [], waitForSpoken: true,
        content: "Checking that for you, {{name}}.", aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000,
        conditions: [{ parameter: "partySize", operator: ">", value: "4" }],
      },
      {
        trigger: "request-response-delayed", option: "default", variantMode: false, variants: ["Still checking."],
        waitForSpoken: false, content: "", aiGenerated: false, endCallAfterSpoken: false, timingMs: 4_000, conditions: [],
      },
      {
        trigger: "request-complete", option: "default", variantMode: false, variants: [], waitForSpoken: false,
        content: "You're booked.", aiGenerated: false, endCallAfterSpoken: true, timingMs: 1_000, conditions: [],
      },
    ]);
  });

  it("refuses a lifecycle message that would be spoken with broken Liquid", async () => {
    // A caller would hear the raw template. Refused where the Call can still not start.
    const tool = await publishedTool("broken_message_tool", "function", undefined, undefined, {}, {
      messages: [toolMessage({ trigger: "request-complete", content: "Booked for {% if %}" })],
    });
    const callId = await callUsing([tool.id], "Broken Message Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]!.reason).toBe("tool_message_template_invalid");
  });

  it("refuses array-shaped Objects and an oversized configured request before a live turn", async () => {
    const arrayTool = await publishedTool("array_static_tool", "function", [
      { id: "sbf_array", key: "record", type: "Object", value: "[]" },
    ]);
    const arrayCall = await callUsing([arrayTool.id], "Array Static Assistant");
    expect((await resolver.resolve(orgId, arrayCall)).unresolvable[0]!.reason)
      .toBe("invalid_static_body_field");

    const hugeFields = Array.from({ length: 9 }, (_, index) => ({
      id: `sbf_huge_${index}`,
      key: `field${index}`,
      type: "String",
      value: "x".repeat(30_000),
    }));
    const hugeTool = await publishedTool("huge_static_tool", "function", hugeFields);
    const hugeCall = await callUsing([hugeTool.id], "Huge Static Assistant");
    expect((await resolver.resolve(orgId, hugeCall)).unresolvable[0]!.reason)
      .toBe("static_body_fields_too_large");
  });

  /* ---- credentials ------------------------------------------------------- */

  it("resolves an attached bearer credential without leaking it into configured headers", async () => {
    const credentialId = await credential("tool-bearer", "bearer");
    const tool = await publishedTool("authed_tool", "function", undefined, credentialId);
    const callId = await callUsing([tool.id], "Authed Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.headers.authorization).toBeUndefined();
    expect(resolved.executable[0]!.credential).toMatchObject({
      id: credentialId,
      kind: "bearer",
      secret: BEARER_SECRET,
      encryptionEnabled: false,
    });
  });

  /**
   * The failure this prevents is the quiet one: an authenticated Tool whose requests go out
   * with no credential at all. That looks like a working integration while every call is
   * rejected -- or, against a permissive endpoint, succeeds as an anonymous caller.
   */
  it("resolves OAuth2 client-credentials metadata for the execution boundary", async () => {
    const credentialId = await credential("tool-oauth", "oauth2");
    const tool = await publishedTool("oauth_tool", "function", undefined, credentialId);
    const callId = await callUsing([tool.id], "OAuth Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.credential).toMatchObject({
      id: credentialId,
      kind: "oauth2",
      tokenUrl: "https://auth.example.com/token",
      clientId: "client",
      scope: "read:customers",
      secret: BEARER_SECRET,
    });
  });

  it("resolves HMAC credentials as signing material rather than a plaintext header", async () => {
    const credentialId = await credential("tool-hmac", "hmac");
    const tool = await publishedTool("signed_tool", "function", undefined, credentialId);
    const callId = await callUsing([tool.id], "Signed Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.headers).not.toHaveProperty("x-acalys-signature");
    expect(resolved.executable[0]!.credential).toMatchObject({
      id: credentialId,
      kind: "hmac",
      secret: BEARER_SECRET,
    });
  });

  it("refuses when the attached credential has been deleted", async () => {
    const credentialId = await credential("tool-deleted", "bearer");
    const tool = await publishedTool("orphan_tool", "function", undefined, credentialId);
    const callId = await callUsing([tool.id], "Orphan Assistant");

    // The public API correctly blocks deleting an in-use credential. Simulate the only states
    // this test cares about: an out-of-band/legacy row becoming deleted after Call admission.
    await db.db.update(organizationCredentials).set({ deletedAt: new Date() }).where(and(
      eq(organizationCredentials.orgId, orgId), eq(organizationCredentials.id, credentialId),
    ));

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable[0]!.reason).toBe("credential_missing");
  });

  it("never puts credential material into a refusal reason", async () => {
    const credentialId = await credential("tool-secret-leak", "bearer");
    const tool = await publishedTool("leak_tool", "function", undefined, credentialId, { staticIps: true });
    const callId = await callUsing([tool.id], "Leak Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(JSON.stringify(resolved.unresolvable)).not.toContain(BEARER_SECRET);
  });

  it("resolves response extraction and alias contracts without dropping their order", async () => {
    const tool = await publishedTool("response_contract", "function", undefined, undefined, {
      responseVariables: [
        { id: "rv_1", name: "customer.id", type: "String", required: true, description: "Stable id" },
        { id: "rv_2", name: "customer.tier", type: "String", required: false, description: "Tier" },
      ],
      aliases: [
        { id: "alias_1", from: "customer.id", to: "customerId" },
        { id: "alias_2", from: "customer.tier", to: "customerTier" },
      ],
    });
    const callId = await callUsing([tool.id], "Response Contract Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.responseVariables).toEqual([
      { name: "customer.id", type: "String", required: true },
      { name: "customer.tier", type: "String", required: false },
    ]);
    expect(resolved.executable[0]!.aliases).toEqual([
      { from: "customer.id", to: "customerId" },
      { from: "customer.tier", to: "customerTier" },
    ]);
  });

  it("normalizes JSONPath-style response sources into callable variable names", async () => {
    const tool = await publishedTool("normalized_response", "function", undefined, undefined, {
      responseVariables: [
        { id: "rv_jsonpath", name: "$.customer.id", type: "String", required: true, description: "id" },
      ],
      aliases: [{ id: "alias_jsonpath", from: "$.customer.tier", to: "customerTier" }],
    });
    const callId = await callUsing([tool.id], "Normalized Response Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.responseVariables[0]!.name).toBe("customer.id");
    expect(resolved.executable[0]!.aliases[0]!.from).toBe("customer.tier");
  });

  it("refuses response mappings that could overwrite runtime-owned or extracted variables", async () => {
    const reserved = await publishedTool("reserved_variable", "function", undefined, undefined, {
      aliases: [{ id: "alias_reserved", from: "customer.id", to: "call.id" }],
    });
    const reservedCall = await callUsing([reserved.id], "Reserved Variable Assistant");
    expect((await resolver.resolve(orgId, reservedCall)).unresolvable[0]!.reason)
      .toBe("invalid_response_aliases");

    const collision = await publishedTool("colliding_variable", "function", undefined, undefined, {
      responseVariables: [
        { id: "rv_collision", name: "customer.id", type: "String", required: true, description: "id" },
      ],
      aliases: [{ id: "alias_collision", from: "account.id", to: "customer.id" }],
    });
    const collisionCall = await callUsing([collision.id], "Collision Variable Assistant");
    expect((await resolver.resolve(orgId, collisionCall)).unresolvable[0]!.reason)
      .toBe("invalid_response_aliases");
  });

  it("publishes nested parameters and an alias expression, and resolves both for the runtime", async () => {
    const row = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
      id, name, type: "string", defaultValue: "", description: "", enumValues: [], required: false, ...overrides,
    });
    const tool = await publishedTool("nested_order", "function", undefined, undefined, {
      responseVariables: [
        { id: "rv_first", name: "first", type: "String", required: true, description: "" },
        { id: "rv_last", name: "last", type: "String", required: true, description: "" },
      ],
      aliases: [{ id: "alias_full", from: "", to: "fullName", expression: "{{ first }} {{ last }}" }],
    }, {
      // Strict closes every level: a strict Tool publishes additionalProperties false throughout.
      strict: true,
      parameters: {
        locked: true,
        properties: [row("p_order", "order", {
          type: "object", required: true,
          properties: [
            row("p_id", "id", { type: "integer", required: true }),
            row("p_lines", "lines", { type: "array", required: true, items: row("p_line", "line", { pattern: "^[A-Z]{3}$" }) }),
          ],
        })],
      },
    });
    const callId = await callUsing([tool.id], "Nested Order Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.parameters).toEqual({
      type: "object",
      properties: {
        order: {
          type: "object",
          properties: {
            id: { type: "integer" },
            lines: { type: "array", items: { type: "string", pattern: "^[A-Z]{3}$" } },
          },
          required: ["id", "lines"],
          additionalProperties: false,
        },
      },
      required: ["order"],
      additionalProperties: false,
    });
    expect(resolved.executable[0]!.aliases).toEqual([{ from: "", to: "fullName", expression: "{{ first }} {{ last }}" }]);
  });

  it("refuses to publish a pattern that cannot run in bounded time or an expression over other variables", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name: "unsafe_nested", apiType: "function" },
    });
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);
    const configured = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {
        parameters: {
          locked: false,
          properties: [{ id: "p_code", name: "code", type: "string", defaultValue: "", description: "", enumValues: [], required: false, pattern: "(a+)+$" }],
        },
        fn: {
          requestUrl: "https://tools.example.com/unsafe_nested", httpMethod: "POST", timeoutSec: 12,
          responseVariables: [{ id: "rv_first", name: "first", type: "String", required: true, description: "" }],
          aliases: [{ id: "alias_leak", from: "", to: "leak", expression: "{{ first }} {{ customer.number }}" }],
        },
      },
    });
    expect(configured.statusCode).toBe(200);

    const refused = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain("VALIDATION_ERROR");
    expect(refused.body).toContain("\"parameters\"");
    expect(refused.body).toContain("fn.aliases.0.expression");
  });

  it("publishes a rejection plan, freezes it for the runtime, and removes it with null", async () => {
    const plan = {
      mode: "on-condition",
      operator: "or",
      message: "I can't cancel that yet, {{ customer.name }}.",
      conditions: [
        { kind: "regex", pattern: "\\bcancel\\b", role: "user", position: -1, negate: false },
        { kind: "group", operator: "and", negate: true, conditions: [{ kind: "template", expression: "{% if messages.size > 2 %}true{% endif %}", negate: false }] },
      ],
    };
    const tool = await publishedTool("rejecting_tool", "function", undefined, undefined, {}, { rejectionPlan: plan });
    const callId = await callUsing([tool.id], "Rejecting Tool Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.rejectionPlan).toEqual(plan);

    const current = await inject({ method: "GET", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie } });
    expect(json<any>(current).rejectionPlan).toEqual(plan);
    const removed = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": current.headers.etag as string }, payload: { rejectionPlan: null },
    });
    expect(removed.statusCode).toBe(200);
    expect(json<any>(removed)).not.toHaveProperty("rejectionPlan");
  });

  it("refuses to publish a rejection plan the runtime could not enforce safely", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name: "unsafe_rejection", apiType: "function" },
    });
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);
    const configured = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {
        fn: { requestUrl: "https://tools.example.com/unsafe_rejection", httpMethod: "POST", timeoutSec: 12 },
        rejectionPlan: { mode: "on-condition", conditions: [{ kind: "regex", pattern: "(a+)+$" }] },
      },
    });
    expect(configured.statusCode).toBe(200);

    const refused = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain("rejectionPlan.conditions.0.pattern");
  });

  it("refuses headers owned by the transport instead of silently overwriting them", async () => {
    const tool = await publishedTool("reserved_header", "function", undefined, undefined, {
      headers: [{ id: "header_content_type", name: "Content-Type", value: "text/plain" }],
    });
    const callId = await callUsing([tool.id], "Reserved Header Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]!.reason).toBe("reserved_header");
  });

  it("requires an encryption-enabled credential for encrypted request paths", async () => {
    const disabledId = await credential("encryption-disabled", "bearer", false);
    const disabledTool = await publishedTool("cannot_encrypt", "function", undefined, disabledId, {
      encryptedPaths: ["customer.ssn"],
    });
    const disabledCallId = await callUsing([disabledTool.id], "Disabled Encryption Assistant");
    expect((await resolver.resolve(orgId, disabledCallId)).unresolvable[0]!.reason)
      .toBe("credential_encryption_disabled");

    const enabledId = await credential("encryption-enabled", "bearer", true);
    const enabledTool = await publishedTool("can_encrypt", "function", undefined, enabledId, {
      encryptedPaths: ["customer.ssn"],
    });
    const enabledCallId = await callUsing([enabledTool.id], "Enabled Encryption Assistant");
    const resolved = await resolver.resolve(orgId, enabledCallId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.encryptedPaths).toEqual(["customer.ssn"]);
    expect(resolved.executable[0]!.credential?.encryptionEnabled).toBe(true);
  });

  it("refuses overlapping encrypted paths whose application order would change meaning", async () => {
    const credentialId = await credential("overlap-encryption", "bearer", true);
    const tool = await publishedTool("overlap_encrypt", "function", undefined, credentialId, {
      encryptedPaths: ["customer", "customer.ssn"],
    });
    const callId = await callUsing([tool.id], "Overlap Encryption Assistant");

    expect((await resolver.resolve(orgId, callId)).unresolvable[0]!.reason)
      .toBe("invalid_encrypted_paths");
  });

  it("refuses a static-egress contract when the deployment has not asserted it", async () => {
    const tool = await publishedTool("fixed_egress", "function", undefined, undefined, { staticIps: true });
    const callId = await callUsing([tool.id], "Fixed Egress Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]!.reason).toBe("static_egress_unavailable");
  });

  /**
   * The quiet failure this prevents: a customer configures `encryptedPaths: ["card.number"]`,
   * mistypes it, and the field they meant to protect is transmitted in plaintext while the
   * configuration says it is encrypted. At runtime a typo and an optional argument the model
   * did not supply look identical -- both are just an absent path -- so admission is the only
   * place that can tell them apart.
   */
  it("refuses an encrypted path that names nothing the Tool can send", async () => {
    const credentialId = await credential("encrypt-typo", "bearer", true);
    const tool = await publishedTool(
      "typo_paths_tool", "function", undefined, credentialId,
      { encryptedPaths: ["card.numbr"] },
      { strict: true, parameters: { locked: true, properties: [
        { id: "prop_1", name: "cardNumber", type: "string", defaultValue: "", description: "", enumValues: [], required: true },
      ] } },
    );
    const callId = await callUsing([tool.id], "Typo Paths Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]!.reason).toContain("encrypted_path_not_declared");
    expect(resolved.unresolvable[0]!.reason).toContain("card.numbr");
  });

  /**
   * A non-strict Tool publishes `additionalProperties: true`, so the model may legitimately
   * send fields nobody enumerated. Refusing those to catch a typo would turn away valid
   * configurations, so the declaration check deliberately does not apply here.
   */
  it("leaves an encrypted path alone when the Tool's schema is open", async () => {
    const credentialId = await credential("encrypt-open", "bearer", true);
    const tool = await publishedTool(
      "open_paths_tool", "function", undefined, credentialId,
      { encryptedPaths: ["customer.ssn"] },
    );
    const callId = await callUsing([tool.id], "Open Paths Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.encryptedPaths).toEqual(["customer.ssn"]);
  });

  it("accepts an encrypted path naming a declared parameter", async () => {
    const credentialId = await credential("encrypt-ok", "bearer", true);
    const tool = await publishedTool(
      "typed_paths_tool", "function", undefined, credentialId,
      { encryptedPaths: ["cardNumber"] },
      { strict: true, parameters: { locked: true, properties: [
        { id: "prop_1", name: "cardNumber", type: "string", defaultValue: "", description: "", enumValues: [], required: true },
      ] } },
    );
    const callId = await callUsing([tool.id], "Typed Paths Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable[0]!.encryptedPaths).toEqual(["cardNumber"]);
  });

  it("does not resolve a Call belonging to another organization", async () => {
    const tool = await publishedTool("tenancy_tool");
    const callId = await callUsing([tool.id], "Tenancy Assistant");

    // The resolution row is org-scoped, so a foreign reader sees nothing at all rather than
    // another tenant's Tool configuration.
    expect(await resolver.resolve(foreignOrgId, callId)).toEqual({ executable: [], voicemail: [], control: [], unresolvable: [] });
  });

  it("refuses an api type this runtime cannot execute", async () => {
    const tool = await publishedTool("query_tool", "query");
    const callId = await callUsing([tool.id], "Query Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]).toMatchObject({
      toolId: tool.id,
      reason: "unsupported_api_type:query",
    });
  });

  it("resolves a published voicemail Tool into something the runtime performs", async () => {
    const tool = await publishedTool("leave_voicemail", "voicemail", undefined, undefined, {}, {
      voicemail: { mode: "custom", script: "Hi {{name}}, this is Acme.", beepDetection: false },
    });
    const callId = await callUsing([tool.id], "Voicemail Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable).toEqual([]);
    expect(resolved.voicemail).toEqual([{
      toolId: tool.id,
      versionId: tool.versionId,
      name: "leave_voicemail",
      description: expect.any(String),
      mode: "custom",
      // Frozen with the admitted version, rendered only when spoken.
      script: "Hi {{name}}, this is Acme.",
    }]);
  });

  it("resolves a reusable End Call Tool as an in-call control, with its published lifecycle messages", async () => {
    const hangUp = await publishedTool("hang_up", "endCall", undefined, undefined, {}, {
      messages: [{
        trigger: "request-start", option: "custom", variantMode: false, variants: [], waitForSpoken: true,
        content: "Thanks for calling, goodbye.", aiGenerated: false, endCallAfterSpoken: false, timingMs: 0, conditions: [],
      }],
    });
    const callId = await callUsing([hangUp.id], "Hang Up Assistant");
    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.executable).toEqual([]);
    expect(resolved.control).toEqual([expect.objectContaining({
      toolId: hangUp.id, name: "hang_up", control: { kind: "endCall" },
      messages: [expect.objectContaining({ trigger: "request-start", content: "Thanks for calling, goodbye." })],
    })]);
  });

  it("resolves an SMS Tool with a preset, templated or model-chosen recipient, and refuses malformed numbers (T7 4b)", async () => {
    const written = await publishedTool("send_text", "sms", undefined, undefined, {}, { sms: { fromNumber: "", toNumber: "", messageBody: "" } });
    const fixed = await publishedTool("send_address", "sms", undefined, undefined, {}, {
      sms: { fromNumber: "+14155550100", toNumber: "", messageBody: "Our address is {{address}}." },
    });
    const elsewhere = await publishedTool("text_someone", "sms", undefined, undefined, {}, { sms: { fromNumber: "", toNumber: "+14155550199", messageBody: "" } });
    const templated = await publishedTool("text_caller", "sms", undefined, undefined, {}, { sms: { fromNumber: "", toNumber: "{{customer.number}}", messageBody: "" } });
    const badTo = await publishedTool("text_bad_to", "sms", undefined, undefined, {}, { sms: { fromNumber: "", toNumber: "my manager", messageBody: "" } });
    const badFrom = await publishedTool("text_bad_from", "sms", undefined, undefined, {}, { sms: { fromNumber: "4155550100", toNumber: "", messageBody: "" } });
    const callId = await callUsing([written.id, fixed.id, elsewhere.id, templated.id, badTo.id, badFrom.id], "Texting Assistant");
    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.control).toEqual([
      expect.objectContaining({ toolId: written.id, control: { kind: "sms", fromNumber: null, recipientTemplate: null, messageTemplate: null } }),
      expect.objectContaining({ toolId: fixed.id, control: { kind: "sms", fromNumber: "+14155550100", recipientTemplate: null, messageTemplate: "Our address is {{address}}." } }),
      expect.objectContaining({ toolId: elsewhere.id, control: { kind: "sms", fromNumber: null, recipientTemplate: "+14155550199", messageTemplate: null } }),
      expect.objectContaining({ toolId: templated.id, control: { kind: "sms", fromNumber: null, recipientTemplate: "{{customer.number}}", messageTemplate: null } }),
    ]);
    expect(resolved.unresolvable).toEqual([
      expect.objectContaining({ toolId: badTo.id, reason: "sms_to_number_invalid" }),
      expect.objectContaining({ toolId: badFrom.id, reason: "sms_from_number_invalid" }),
    ]);
  });

  it("resolves a DTMF Tool, and refuses one that asks for SIP INFO the media plane cannot send", async () => {
    const keypad = await publishedTool("press_keys", "dtmf", undefined, undefined, {}, { dtmf: { sendViaSipInfo: false } });
    const info = await publishedTool("press_keys_info", "dtmf", undefined, undefined, {}, { dtmf: { sendViaSipInfo: true } });
    const callId = await callUsing([keypad.id, info.id], "Keypad Assistant");
    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.control).toEqual([expect.objectContaining({ toolId: keypad.id, name: "press_keys", control: { kind: "dtmf" } })]);
    expect(resolved.unresolvable).toEqual([
      expect.objectContaining({ toolId: info.id, reason: "dtmf_sip_info_unsupported" }),
    ]);
  });

  it("resolves a voicemail Tool with beep detection, which the runtime's own audio analysis honours", async () => {
    const withBeep = await publishedTool("vm_beep", "voicemail", undefined, undefined, {}, {
      voicemail: { mode: "custom", script: "Hi.", beepDetection: true },
    });
    const callId = await callUsing([withBeep.id], "Beep Voicemail Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.voicemail).toEqual([expect.objectContaining({ toolId: withBeep.id, beepDetection: true })]);
  });

  it("refuses a voicemail Tool that has nothing to leave", async () => {
    const blank = await publishedTool("vm_blank", "voicemail", undefined, undefined, {}, {
      voicemail: { mode: "custom", script: "   ", beepDetection: false },
    });
    const callId = await callUsing([blank.id], "Unrunnable Voicemail Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.voicemail).toEqual([]);
    expect(resolved.unresolvable).toEqual([
      expect.objectContaining({ toolId: blank.id, reason: "voicemail_script_empty" }),
    ]);
  });

  it("resolves an assistant-mode Tool, whose message only the Assistant snapshot knows", async () => {
    // Resolution sees Tools, not Assistants. Judging this mode here would mean guessing; the
    // Tool set refuses it at admission when the Assistant has authored no message.
    const fromAssistant = await publishedTool("vm_assistant_mode", "voicemail", undefined, undefined, {}, {
      voicemail: { mode: "assistant", script: "", beepDetection: false },
    });
    const callId = await callUsing([fromAssistant.id], "Assistant Voicemail Assistant");

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.unresolvable).toEqual([]);
    expect(resolved.voicemail).toEqual([expect.objectContaining({ toolId: fromAssistant.id, mode: "assistant", script: "" })]);
  });

  it("refuses rather than substituting when the admitted version is gone", async () => {
    // Falling back to another version would execute something this Call was never admitted
    // with -- the exact substitution the frozen resolution exists to prevent.
    const tool = await publishedTool("vanishing_tool");
    const callId = await callUsing([tool.id], "Vanishing Assistant");

    await db.db.delete(toolVersionHttpHeaders).where(and(
      eq(toolVersionHttpHeaders.orgId, orgId), eq(toolVersionHttpHeaders.versionId, tool.versionId),
    ));
    await db.db.delete(toolVersions).where(and(
      eq(toolVersions.orgId, orgId), eq(toolVersions.id, tool.versionId),
    ));

    const resolved = await resolver.resolve(orgId, callId);
    expect(resolved.executable).toEqual([]);
    expect(resolved.unresolvable[0]).toMatchObject({
      versionId: tool.versionId,
      reason: "admitted_version_missing",
    });
  });
});
