import { describe, expect, it } from "vitest";
import { publishValidation } from "../../src/modules/tools/tool.service.js";

/*
 * Publishing a Function Tool (owner decisions, 15 September 2026): a synchronous Tool waits at most
 * 60 seconds because the caller waits in silence; a tool-call envelope is a Function Tool feature and
 * needs a server; the compatible envelope has no field for call variables.
 */

function entity(overrides: { apiType?: string; async?: boolean; fn?: Record<string, unknown> } = {}) {
  return {
    name: "lookup_order",
    apiType: overrides.apiType ?? "function",
    async: overrides.async ?? false,
    strict: false,
    parameters: { locked: false, properties: [] },
    sip: { headers: { properties: [] } },
    query: { knowledgeBases: [] },
    fn: {
      serverUrl: "https://tools.example.com/webhook", requestUrl: "https://tools.example.com/api", headers: [], timeoutSec: 20,
      responseVariables: [], aliases: [], ...overrides.fn,
    },
  };
}

describe("publishing a Function Tool's protocol and timeout", () => {
  it("caps a synchronous Tool at 60 seconds and lets an async Tool wait up to its limit", () => {
    expect(publishValidation(entity({ fn: { timeoutSec: 60 } }))["fn.timeoutSec"]).toBeUndefined();
    expect(publishValidation(entity({ fn: { timeoutSec: 61 } }))["fn.timeoutSec"]).toContain("60 seconds");
    expect(publishValidation(entity({ apiType: "apiRequest", fn: { timeoutSec: 120 } }))["fn.timeoutSec"]).toBeDefined();
    expect(publishValidation(entity({ async: true, fn: { timeoutSec: 300 } }))["fn.timeoutSec"]).toBeUndefined();
  });

  it("refuses a response contract on an async Tool, whose result never reaches the conversation", () => {
    const withContract = {
      responseVariables: [{ id: "v1", name: "status", type: "String", required: true }],
      aliases: [{ id: "a1", from: "status", to: "orderStatus" }],
    };
    const asyncIssues = publishValidation(entity({ async: true, fn: withContract }));
    expect(asyncIssues["fn.responseVariables"]).toContain("async");
    expect(asyncIssues["fn.aliases"]).toContain("async");
    expect(publishValidation(entity({ async: true }))).toEqual({});
    // A synchronous Tool keeps its contract.
    expect(publishValidation(entity({ fn: withContract }))).toEqual({});
  });

  it("accepts every protocol on a Function Tool with a server, and leaves an existing Tool with none untouched", () => {
    for (const protocol of [undefined, "direct", "tool-call-envelope", "compatible-tool-call-envelope"]) {
      expect(publishValidation(entity({ fn: { protocol } })), String(protocol)).toEqual({});
    }
  });

  it("refuses an envelope on a non-Function Tool", () => {
    expect(publishValidation(entity({ apiType: "apiRequest", fn: { protocol: "tool-call-envelope" } }))["fn.protocol"]).toBeDefined();
  });

  it("publishes an envelope Tool with no Server URL, whose destination the Call supplies", () => {
    // Routed at admission to a subscribed Assistant Runtime Server or phone number server.
    expect(publishValidation(entity({ fn: { protocol: "tool-call-envelope", serverUrl: "" } }))).toEqual({});
  });

  it("refuses sharing call variables through the compatible envelope, which has no field for them", () => {
    const shared = { customer: false, phoneNumber: false, conversation: false, variables: true };
    expect(publishValidation(entity({ fn: { protocol: "compatible-tool-call-envelope", sharedContext: shared } }))["fn.sharedContext.variables"]).toBeDefined();
    expect(publishValidation(entity({ fn: { protocol: "tool-call-envelope", sharedContext: shared } }))).toEqual({});
  });
});
