import { newId } from "../../common/security/ids.js";
import type { ToolApiType, ToolDocument } from "./tool.schemas.js";

export const TOOL_SEEDED_DESCRIPTIONS: Partial<Record<ToolApiType, string>> = {
  voicemail: "Leave a voicemail message when you determine the call reached voicemail.",
  sipRequest: "Send a SIP INFO/MESSAGE/NOTIFY request with optional headers and body.",
};

export function defaultToolDocument(): ToolDocument {
  return {
    destinations: [],
    parameters: { properties: [], locked: false },
    voicemail: {
      mode: "custom",
      script: "Hi, this is {{company}}. {{message}}. Please call us back at {{phone}}.",
      beepDetection: false,
    },
    dtmf: { sendViaSipInfo: false },
    sms: { fromNumber: "", toNumber: "", messageBody: "" },
    sip: {
      verb: "INFO",
      headers: { properties: [], locked: false },
      bodyMode: "schema",
      bodyRaw: "",
      body: { properties: [], locked: false },
    },
    handoff: { destinations: [] },
    query: { knowledgeBases: [] },
    fn: {
      serverUrl: "",
      requestUrl: "",
      httpMethod: "GET",
      timeoutSec: 20,
      credential: "none",
      headers: [],
      staticIps: false,
      encryptedPaths: [],
      staticBodyFields: [],
      responseVariables: [],
      aliases: [],
    },
    integration: {
      mcpProtocol: "shttp",
      spreadsheetId: "",
      sheetRange: "",
      calendarId: "",
      timezone: "",
      useCustomerPhone: false,
    },
    messages: [{
      id: newId("toolPart"),
      trigger: "request-start",
      option: "default",
      variantMode: false,
      variants: [],
      waitForSpoken: false,
      content: "",
      aiGenerated: false,
      endCallAfterSpoken: false,
      timingMs: 1000,
      conditions: [],
    }],
  };
}
