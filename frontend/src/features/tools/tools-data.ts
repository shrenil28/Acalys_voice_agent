import { DEFAULT_DTMF,
  DEFAULT_FUNCTION,
  DEFAULT_INTEGRATION,
  DEFAULT_HANDOFF,
  DEFAULT_QUERY,
  EMPTY_SCHEMA,
  DEFAULT_SIP_REQUEST,
  DEFAULT_SMS,
  DEFAULT_VOICEMAIL, createMessage, type AcalysTool } from "@/types/acalys-tool";

/**
 * Each tool type carries its own badge colour in the list. Values are taken
 * from the live dashboard rather than assigned by us.
 */
const TYPE_BADGES: Record<string, string> = {
  function: "bg-yellow-600 border-yellow-500",
  dtmf: "bg-yellow-600 border-yellow-500",
  sipRequest: "bg-blue-600 border-blue-500",
  apiRequest: "bg-blue-600 border-blue-500",
  query: "bg-blue-600 border-blue-500",
  mcp: "bg-rose-600 border-rose-500",
  sms: "bg-teal-600 border-teal-500",
  voicemail: "bg-purple-600 border-purple-500",
  endCall: "bg-red-600 border-red-500",
  transferCall: "bg-green-600 border-green-500",
  handoff: "bg-yellow-950 border-yellow-700",
  "google.calendar.availability.check": "bg-cyan-600 border-cyan-500",
  "google.calendar.event.create": "bg-blue-600 border-blue-500",
  "google.sheets.row.append": "bg-green-600 border-green-500",
  "slack.message.send": "bg-fuchsia-950 border-fuchsia-800",
};

/** GoHighLevel tools all share the yellow badge. */
export function toolBadgeClasses(apiType: string) {
  if (apiType.startsWith("gohighlevel.")) return "bg-yellow-600 border-yellow-500";
  return TYPE_BADGES[apiType] ?? "bg-zinc-700 border-zinc-600";
}

/** Descriptions the product ships with for these tool types. */
const SEEDED_DESCRIPTIONS: Record<string, string> = {
  voicemail: "Leave a voicemail message when you determine the call reached voicemail.",
  sipRequest: "Send a SIP INFO/MESSAGE/NOTIFY request with optional headers and body.",
};

function tool(name: string, apiType: string): AcalysTool {
  return {
    id: crypto.randomUUID(),
    name,
    apiType,
    version: "v1",
    draft: false,
    description: SEEDED_DESCRIPTIONS[apiType] ?? "",
    destinations: [],
    async: false,
    strict: false,
    parameters: EMPTY_SCHEMA,
    voicemail: DEFAULT_VOICEMAIL,
    dtmf: DEFAULT_DTMF,
    sms: DEFAULT_SMS,
    sip: DEFAULT_SIP_REQUEST,
    handoff: DEFAULT_HANDOFF,
    query: DEFAULT_QUERY,
    fn: DEFAULT_FUNCTION,
    integration: DEFAULT_INTEGRATION,
    messages: [createMessage("request-start")],
    createdAt: new Date().toISOString(),
  };
}

/** The 22 tools the workspace ships with, in dashboard order. */
export function createInitialTools(): AcalysTool[] {
  return [
    tool("function_tool", "function"),
    tool("go_high_level_mcp_contact_get_tool", "gohighlevel.contact.get"),
    tool("go_high_level_contact_create_tool", "gohighlevel.contact.create"),
    tool("go_high_level_contact_create_tool", "gohighlevel.contact.create"),
    tool("go_high_level_calendar_check_availability_tool", "gohighlevel.calendar.availability.check"),
    tool("ghl_calendar_create_event_tool", "gohighlevel.calendar.event.create"),
    tool("google_calendar_check_availability_tool", "google.calendar.availability.check"),
    tool("google_calendar_tool", "google.calendar.event.create"),
    tool("google_sheets_tool", "google.sheets.row.append"),
    tool("slack_send_message_tool", "slack.message.send"),
    tool("mcp_tool", "mcp"),
    tool("api_request_tool", "apiRequest"),
    tool("query_tool", "query"),
    tool("handoff_tool", "handoff"),
    tool("handoff_tool", "handoff"),
    tool("sip_request_tool", "sipRequest"),
    tool("send_text_tool", "sms"),
    tool("dtmf_tool", "dtmf"),
    tool("voicemail_tool", "voicemail"),
    tool("end_call_tool", "endCall"),
    tool("transfer_call_tool", "transferCall"),
    tool("function_tool", "function"),
  ];
}
