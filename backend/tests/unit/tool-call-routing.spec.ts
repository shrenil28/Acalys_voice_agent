import { describe, expect, it } from "vitest";
import {
  TOOL_CALLS_RUNTIME_MESSAGE,
  destinationUrlHash,
  routeToolCall,
  usesToolCallEnvelope,
} from "../../src/modules/runtime/tool-call-routing.js";

/*
 * Function Tool destination precedence (owner decision, 15 September 2026):
 * Tool Server -> Assistant Runtime Server -> Call Phone Number Server -> refusal, with an
 * explicit tool-call subscription required for every inherited destination.
 */

const ASSISTANT = "https://assistant.example.com/runtime";
const PHONE = "https://phone.example.com/runtime";
const subscribedTo = (url: string) => ({ url, messages: ["runtime.call.session.started", TOOL_CALLS_RUNTIME_MESSAGE] });

function route(overrides: Partial<Parameters<typeof routeToolCall>[0]> = {}) {
  return routeToolCall({
    apiType: "function",
    protocol: "compatible-tool-call-envelope",
    toolServerUrl: "",
    assistantRuntimeServer: subscribedTo(ASSISTANT),
    phoneNumberServer: subscribedTo(PHONE),
    ...overrides,
  });
}

describe("routing a Function Tool's tool-call envelope", () => {
  it("uses the Tool's own Server URL before anything it could inherit", () => {
    expect(route({ toolServerUrl: "https://tool.example.com/calls" }))
      .toEqual({ destination: "tool", urlHash: destinationUrlHash("https://tool.example.com/calls") });
  });

  it("inherits the Assistant Runtime Server next, and the Call's phone number server last", () => {
    expect(route()).toEqual({ destination: "assistant_runtime_server", urlHash: destinationUrlHash(ASSISTANT) });
    expect(route({ assistantRuntimeServer: null }))
      .toEqual({ destination: "phone_number_server", urlHash: destinationUrlHash(PHONE) });
  });

  it("never inherits a destination that has not subscribed to tool calls", () => {
    const unsubscribed = { url: ASSISTANT, messages: ["runtime.call.session.started"] };
    expect(route({ assistantRuntimeServer: unsubscribed }))
      .toEqual({ destination: "phone_number_server", urlHash: destinationUrlHash(PHONE) });
    expect(route({ assistantRuntimeServer: unsubscribed, phoneNumberServer: { url: PHONE, messages: [] } })).toBeNull();
  });

  it("never inherits a subscription with no URL to deliver to", () => {
    expect(route({ assistantRuntimeServer: { url: "  ", messages: [TOOL_CALLS_RUNTIME_MESSAGE] }, phoneNumberServer: null })).toBeNull();
  });

  it("does not route a direct Tool or a non-Function Tool at all", () => {
    for (const input of [{ protocol: "direct" as const }, { protocol: undefined }, { apiType: "apiRequest" }]) {
      expect(route(input), JSON.stringify(input)).toBeNull();
    }
    expect(usesToolCallEnvelope("function", "tool-call-envelope")).toBe(true);
    expect(usesToolCallEnvelope("function", undefined)).toBe(false);
    expect(usesToolCallEnvelope("apiRequest", "tool-call-envelope")).toBe(false);
  });

  it("freezes a URL as a stable hash, never the URL itself", () => {
    const frozen = route()!;
    expect(frozen.urlHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(frozen)).not.toContain("assistant.example.com");
    expect(destinationUrlHash(` ${ASSISTANT} `)).toBe(destinationUrlHash(ASSISTANT));
    expect(destinationUrlHash(`${ASSISTANT}/other`)).not.toBe(destinationUrlHash(ASSISTANT));
  });
});
