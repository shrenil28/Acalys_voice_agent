import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { RuntimeSquadGraph } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { RuntimeDynamicDestinationService } from "../../src/modules/runtime/runtime-dynamic-destination.service.js";

/**
 * A routing server decides who a caller talks to next. The response arrives from outside, so
 * the cases that matter are the hostile and the malformed ones -- a body naming another
 * tenant, or nothing at all, must never route a caller anywhere.
 */

function snapshot(name: string): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name, reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "m", temperature: 0, systemPrompt: `${name} prompt`, firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

const graph: RuntimeSquadGraph = {
  squadId: "sqd_1",
  entryMemberName: "greeter",
  members: [
    { memberName: "greeter", assistantId: "asst_1", assistantVersionId: "astv_1", snapshot: snapshot("Greeter"), handoffTools: [], assistantOverrides: {} },
    { memberName: "billing", assistantId: "asst_2", assistantVersionId: "astv_2", snapshot: snapshot("Billing"), handoffTools: [], assistantOverrides: {} },
  ],
  overrides: {},
  policy: {},
};

function service(result: RuntimeHttpToolResult, resolveAssistant?: () => Promise<unknown>) {
  const sent: RuntimeHttpToolRequest[] = [];
  const client = { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return result; }) };
  const assistants = {
    resolve: vi.fn(resolveAssistant ?? (async () => { throw new Error("not found"); })),
  };
  return {
    sent,
    client,
    assistants,
    service: new RuntimeDynamicDestinationService(assistants as never, client),
  };
}

const ok = (body: unknown): RuntimeHttpToolResult =>
  ({ outcome: "ok", statusCode: 200, body: JSON.stringify(body), truncated: false });

const request = {
  orgId: "org_1",
  callId: "call_1",
  server: { url: "https://routing.example.com/decide" },
  parameters: { customerIntent: "refund" },
  graph,
  messages: [{ role: "user", content: "I want a refund" }],
};

describe("asking a routing server", () => {
  it("sends the model's parameters and the recent conversation", async () => {
    const h = service(ok({ assistantName: "billing" }));
    await h.service.resolve(request);

    const body = JSON.parse(h.sent[0]!.body!);
    expect(body).toMatchObject({
      type: "handoff-destination-request",
      callId: "call_1",
      parameters: { customerIntent: "refund" },
    });
    expect(body.messages).toHaveLength(1);
  });

  it("bounds how much conversation one request carries", async () => {
    // A long call must not grow the request without limit.
    const h = service(ok({ assistantName: "billing" }));
    await h.service.resolve({
      ...request,
      messages: Array.from({ length: 200 }, (_, index) => ({ role: "user", content: `m${index}` })),
    });
    expect(JSON.parse(h.sent[0]!.body!).messages).toHaveLength(20);
  });

  it("routes to a member of the Squad the caller is in", async () => {
    const h = service(ok({ assistantName: "billing" }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "resolved",
      target: { memberName: "billing", enteredSquad: false },
    });
  });

  /**
   * The response names who a caller talks to next. A member of some other Squad would be one
   * this Call was never admitted to.
   */
  it("refuses a member name that is not in the current Squad", async () => {
    const h = service(ok({ assistantName: "someone_elses_member" }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_destination_not_a_member",
    });
  });

  it("resolves an Assistant id org-scoped, never by id alone", async () => {
    const h = service(ok({ assistantId: "asst_9" }), async () => ({ snapshot: snapshot("Escalations") }));
    const outcome = await h.service.resolve(request);

    expect(h.assistants.resolve).toHaveBeenCalledWith("org_1", "asst_9", { source: "web" });
    expect(outcome).toMatchObject({ outcome: "resolved", target: { memberName: "Escalations" } });
  });

  it("routes nowhere when the named Assistant is not this organization's", async () => {
    // The org-scoped resolve throws; a foreign id must resolve to nothing, never to that
    // tenant's Assistant.
    const h = service(ok({ assistantId: "asst_other_tenant" }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_destination_unavailable",
    });
  });

  it("accepts an inline Assistant, validated as a published one would be", async () => {
    const h = service(ok({ assistant: snapshot("Overflow") }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "resolved", target: { memberName: "Overflow" },
    });
  });

  it("rejects an inline Assistant that is not a valid configuration", async () => {
    const h = service(ok({ assistant: { nonsense: true } }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
  });

  it("hands a Squad back for the directory to enter", async () => {
    // A routing server must not sidestep the nesting bound by naming a Squad directly.
    const h = service(ok({ squadId: "sqd_2", entryMemberName: "triage" }));
    await expect(h.service.resolve(request)).resolves.toEqual({
      outcome: "squad", squadId: "sqd_2", entryMemberName: "triage",
    });
  });

  it("treats a declining server as an answer, not a failure", async () => {
    const h = service(ok({ error: "No agent is available for refunds right now." }));
    await expect(h.service.resolve(request)).resolves.toEqual({
      outcome: "declined", message: "No agent is available for refunds right now.",
    });
  });

  /**
   * A body naming two destinations is ambiguous, and picking one would make the caller's
   * destination depend on field order.
   */
  it("refuses a response naming more than one destination", async () => {
    const h = service(ok({ assistantName: "billing", squadId: "sqd_2" }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
  });

  it("refuses a response naming none", async () => {
    const h = service(ok({}));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
  });

  it("refuses unknown fields rather than ignoring them", async () => {
    // A field nobody understands may be the one the customer thought was routing the call.
    const h = service(ok({ assistantName: "billing", transferMode: "warm" }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects a prototype key named %s in a routing response", async (key) => {
    const hostile = JSON.parse(`{"assistantName":"billing","${key}":{"polluted":true}}`);
    const h = service(ok(hostile));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("survives a server that answers with something other than JSON", async () => {
    const h = service({ outcome: "ok", statusCode: 200, body: "<html>down</html>", truncated: false });
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_unparseable",
    });
  });

  it("reports an unreachable server without dropping the call", async () => {
    const h = service({ outcome: "error", reason: "transport error (Error)" });
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_unreachable",
    });
  });

  it("reports a server error status", async () => {
    const h = service({ outcome: "ok", statusCode: 503, body: "{}", truncated: false });
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_status_503",
    });
  });

  it("refuses a header that could forge a second request line", async () => {
    const h = service(ok({ assistantName: "billing" }));
    await expect(h.service.resolve({
      ...request,
      server: { url: "https://routing.example.com/decide", headers: { "x-inject": "a\r\nb" } },
    })).resolves.toMatchObject({ outcome: "failed", reason: "routing_server_headers_invalid" });
    // Nothing was sent.
    expect(h.client.send).not.toHaveBeenCalled();
  });

  it("bounds the message a declining server can put in front of the model", async () => {
    // It reaches the model, so it is model-visible data and nothing more -- never a control
    // signal, and never unbounded.
    const h = service(ok({ error: "x".repeat(5_000) }));
    await expect(h.service.resolve(request)).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_response_invalid",
    });
  });

  /**
   * A foreign id and an id that never existed must be indistinguishable. Anything else lets a
   * routing server probe another tenant's Assistants by watching which reason comes back.
   */
  it("answers the same way for a foreign id as for one that does not exist", async () => {
    const foreign = await service(ok({ assistantId: "asst_other_tenant" })).service.resolve(request);
    const missing = await service(ok({ assistantId: "asst_never_existed" })).service.resolve(request);
    expect(foreign).toEqual(missing);
  });

  it("keeps the routing server's raw body out of the outcome", async () => {
    // The outcome travels into tool results and diagnostics. An upstream body can carry the
    // customer's own data, and an upstream error can carry their infrastructure detail.
    const h = service({
      outcome: "ok", statusCode: 500,
      body: JSON.stringify({ stack: "at InternalRouter.decide", apiKey: "SYNTHETIC-UPSTREAM-KEY" }),
      truncated: false,
    });
    const outcome = await h.service.resolve(request);
    const rendered = JSON.stringify(outcome);
    expect(rendered).not.toContain("SYNTHETIC-UPSTREAM-KEY");
    expect(rendered).not.toContain("InternalRouter");
  });

  it("keeps outbound auth headers out of the outcome", async () => {
    const h = service({ outcome: "error", reason: "transport error (Error)" });
    const outcome = await h.service.resolve({
      ...request,
      server: { url: "https://routing.example.com/decide", headers: { authorization: "Bearer SYNTHETIC-ROUTE-TOKEN" } },
    });
    expect(JSON.stringify(outcome)).not.toContain("SYNTHETIC-ROUTE-TOKEN");
  });

  it("sends the credential the customer configured, and only to the configured host", async () => {
    const h = service(ok({ assistantName: "billing" }));
    await h.service.resolve({
      ...request,
      server: { url: "https://routing.example.com/decide", headers: { authorization: "Bearer SYNTHETIC-ROUTE-TOKEN" } },
    });
    expect(h.sent[0]!.headers.authorization).toBe("Bearer SYNTHETIC-ROUTE-TOKEN");
    expect(h.sent[0]!.url).toBe("https://routing.example.com/decide");
  });

  it("leaves transport policy to the shared client rather than restating it", async () => {
    // Size, redirect and DNS-pinning behaviour belong to the one hardened client, so this only
    // checks the request is handed to it with a bounded deadline.
    const h = service(ok({ assistantName: "billing" }));
    await h.service.resolve({ ...request, server: { url: "https://routing.example.com/decide", timeoutSeconds: 3 } });
    expect(h.sent[0]!.timeoutMs).toBe(3_000);

    const unset = service(ok({ assistantName: "billing" }));
    await unset.service.resolve(request);
    expect(unset.sent[0]!.timeoutMs).toBeGreaterThan(0);
    expect(unset.sent[0]!.timeoutMs).toBeLessThanOrEqual(60_000);
  });

  it("refuses a destination with no usable server configuration", async () => {
    const h = service(ok({ assistantName: "billing" }));
    await expect(h.service.resolve({ ...request, server: {} })).resolves.toMatchObject({
      outcome: "failed", reason: "routing_server_misconfigured",
    });
    expect(h.client.send).not.toHaveBeenCalled();
  });
});
