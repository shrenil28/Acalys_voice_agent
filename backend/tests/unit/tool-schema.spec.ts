import { describe, expect, it } from "vitest";
import { defaultToolDocument, TOOL_SEEDED_DESCRIPTIONS } from "../../src/modules/tools/tool.defaults.js";
import { CreateToolSchema, PatchToolSchema, ToolApiTypeSchema, ToolDocumentSchema } from "../../src/modules/tools/tool.schemas.js";
import { publishValidation } from "../../src/modules/tools/tool.service.js";

describe("tool frontend-shape contract", () => {
  it("recognizes every createable apiType in the supplied tool picker", () => {
    for (const apiType of [
      "transferCall", "endCall", "voicemail", "dtmf", "sms", "sipRequest", "handoff", "query",
      "apiRequest", "mcp", "slack.message.send", "google.sheets.row.append",
      "google.calendar.event.create", "google.calendar.availability.check",
      "gohighlevel.calendar.event.create", "gohighlevel.calendar.availability.check",
      "gohighlevel.contact.create", "gohighlevel.contact.get", "function",
    ]) expect(ToolApiTypeSchema.parse(apiType)).toBe(apiType);
  });

  it("matches the current frontend tool defaults", () => {
    const document = ToolDocumentSchema.parse(defaultToolDocument());
    expect(document.parameters).toEqual({ properties: [], locked: false });
    expect(document.voicemail).toEqual({
      mode: "custom",
      script: "Hi, this is {{company}}. {{message}}. Please call us back at {{phone}}.",
      beepDetection: false,
    });
    expect(document.dtmf).toEqual({ sendViaSipInfo: false });
    expect(document.sms).toEqual({ fromNumber: "", toNumber: "", messageBody: "" });
    expect(document.sip).toMatchObject({ verb: "INFO", bodyMode: "schema", bodyRaw: "" });
    expect(document.fn).toMatchObject({ httpMethod: "GET", timeoutSec: 20, credential: "none", staticIps: false });
    expect(document.integration).toMatchObject({ mcpProtocol: "shttp", useCustomerPhone: false });
    expect(document.messages).toHaveLength(1);
    expect(document.messages[0]?.trigger).toBe("request-start");
    expect(TOOL_SEEDED_DESCRIPTIONS.voicemail).toContain("voicemail");
    expect(TOOL_SEEDED_DESCRIPTIONS.sipRequest).toContain("SIP");
  });

  it("accepts only name + apiType on create and refuses client-owned entity fields", () => {
    expect(CreateToolSchema.parse({ name: "api_request_tool", apiType: "apiRequest" })).toEqual({ name: "api_request_tool", apiType: "apiRequest" });
    expect(() => CreateToolSchema.parse({ name: "x", apiType: "function", id: "client-id" })).toThrow();
    expect(() => CreateToolSchema.parse({ name: "x", apiType: "unknown" })).toThrow();
  });

  it("allows incomplete draft edits but not backend-owned state mutation", () => {
    expect(PatchToolSchema.parse({ name: "" })).toEqual({ name: "" });
    expect(() => PatchToolSchema.parse({ draft: false })).toThrow();
    expect(() => PatchToolSchema.parse({ apiType: "query" })).toThrow();
    expect(() => PatchToolSchema.parse({ version: "v99" })).toThrow();
  });
});

describe("tool publish invariants", () => {
  const entity = (apiType = "function") => ({
    name: "tool",
    apiType,
    strict: false,
    ...defaultToolDocument(),
  });

  it("requires API Request URL only at publish time", () => {
    const invalid = entity("apiRequest");
    expect(publishValidation(invalid)).toHaveProperty("fn.requestUrl");
    invalid.fn.requestUrl = "https://api.example.com/v1/do";
    expect(publishValidation(invalid)).not.toHaveProperty("fn.requestUrl");
  });

  it("enforces the strict-schema rule described by the UI", () => {
    const strict = entity();
    strict.strict = true;
    strict.parameters = {
      locked: false,
      properties: [{ id: "x", name: "customer", type: "string", defaultValue: "", description: "", enumValues: [], required: false }],
    };
    expect(publishValidation(strict)).toMatchObject({ parameters: expect.any(String), strict: expect.any(String) });
    strict.parameters.locked = true;
    strict.parameters.properties[0]!.required = true;
    expect(publishValidation(strict)).toEqual({});
  });

  it("enforces the Query knowledge-base requirements already surfaced by the frontend", () => {
    const query = entity("query");
    query.query.knowledgeBases = [{ id: "x", name: "1bad-name", description: "", model: "Gemini 2.5 Flash", fileIds: [], textIds: [], websiteIds: [] }];
    const issues = publishValidation(query);
    expect(issues).toHaveProperty("query.knowledgeBases.0.name");
    expect(issues).toHaveProperty("query.knowledgeBases.0.description");
    expect(issues).toHaveProperty("query.knowledgeBases.0.fileIds");
  });

  it("accepts a Knowledge Base built entirely from website sources", () => {
    const query = entity("query");
    query.query.knowledgeBases = [{
      id: "x", name: "docs", description: "Product documentation",
      model: "Gemini 2.5 Flash", fileIds: [], textIds: [], websiteIds: ["file_web_1"],
    }];
    expect(publishValidation(query)).not.toHaveProperty("query.knowledgeBases.0.fileIds");
  });

  it("accepts a Knowledge Base built entirely from text sources", () => {
    // A Knowledge Base needs at least one SOURCE, not at least one FILE. Requiring a file
    // would make a Knowledge Base of pasted notes impossible to save.
    const query = entity("query");
    query.query.knowledgeBases = [{
      id: "x", name: "policies", description: "Company policies",
      model: "Gemini 2.5 Flash", fileIds: [], textIds: ["file_text_1"], websiteIds: [],
    }];
    expect(publishValidation(query)).not.toHaveProperty("query.knowledgeBases.0.fileIds");
  });

  it("still refuses a Knowledge Base with no sources of any kind", () => {
    const query = entity("query");
    query.query.knowledgeBases = [{
      id: "x", name: "empty", description: "Nothing here",
      model: "Gemini 2.5 Flash", fileIds: [], textIds: [], websiteIds: [],
    }];
    expect(publishValidation(query)).toHaveProperty("query.knowledgeBases.0.fileIds");
  });

  it("blocks literal-private outbound URLs and header injection at publish time", () => {
    const api = entity("apiRequest");
    api.fn.requestUrl = "https://169.254.169.254/latest/meta-data";
    api.fn.headers = [{ id: "h1", name: "X-Good", value: "ok\r\nX-Injected: yes" }];
    let issues = publishValidation(api);
    expect(issues).toHaveProperty("fn.requestUrl");
    expect(issues).toHaveProperty("fn.headers.0.value");

    api.fn.requestUrl = "https://api.example.com/v1";
    api.fn.headers = [{ id: "h1", name: "Bad Header", value: "ok" }];
    issues = publishValidation(api);
    expect(issues).not.toHaveProperty("fn.requestUrl");
    expect(issues).toHaveProperty("fn.headers.0.name");
  });

  it("validates SIP header schema field names before publication", () => {
    const sip = entity("sipRequest");
    sip.sip.headers.properties = [{
      id: "p1", name: "Bad Header", type: "string", defaultValue: "", description: "", enumValues: [], required: false,
    }];
    expect(publishValidation(sip)).toHaveProperty("sip.headers.properties.0.name");
  });
});
