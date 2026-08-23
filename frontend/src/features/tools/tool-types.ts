import {
  Calendar,
  CalendarDays,
  Grid3x3,
  Hash,
  MessageSquare,
  PenLine,
  PhoneForwarded,
  PhoneOff,
  Search,
  Send,
  Shuffle,
  SquareFunction,
  Table,
  Voicemail,
  Wrench,
  type LucideIcon,
} from "lucide-react";

/**
 * One entry per tool the dashboard can create. `apiType` is what the detail
 * pane keys off, and `name` is the name the product generates for a new tool.
 */
export type ToolTypeDef = {
  apiType: string;
  label: string;
  name: string;
  icon: LucideIcon;
  /** Badge background + border, matching the list rows. */
  badge: string;
};

export type ToolTypeGroup = {
  label: string;
  items: (ToolTypeDef | ToolTypeSubmenu)[];
};

/** An entry that opens a second panel instead of creating a tool directly. */
export type ToolTypeSubmenu = {
  label: string;
  icon: LucideIcon;
  badge: string;
  items: ToolTypeDef[];
};

export function isSubmenu(item: ToolTypeDef | ToolTypeSubmenu): item is ToolTypeSubmenu {
  return "items" in item;
}

const TRANSFER_CALL: ToolTypeDef = {
  apiType: "transferCall",
  label: "Transfer Call",
  name: "transfer_call_tool",
  icon: PhoneForwarded,
  badge: "bg-green-600 border-green-500",
};

export const TOOL_TYPE_GROUPS: ToolTypeGroup[] = [
  {
    label: "PHONE CALL TOOLS",
    items: [
      TRANSFER_CALL,
      {
        apiType: "endCall",
        label: "Hang Up",
        name: "end_call_tool",
        icon: PhoneOff,
        badge: "bg-red-600 border-red-500",
      },
      {
        apiType: "voicemail",
        label: "Leave Voicemail",
        name: "voicemail_tool",
        icon: Voicemail,
        badge: "bg-purple-600 border-purple-500",
      },
      {
        apiType: "dtmf",
        label: "DTMF",
        name: "dtmf_tool",
        icon: Grid3x3,
        badge: "bg-yellow-600 border-yellow-500",
      },
      {
        apiType: "sms",
        label: "Send Text",
        name: "send_text_tool",
        icon: MessageSquare,
        badge: "bg-teal-600 border-teal-500",
      },
      {
        apiType: "sipRequest",
        label: "SIP Request",
        name: "sip_request_tool",
        icon: PenLine,
        badge: "bg-blue-600 border-blue-500",
      },
    ],
  },
  {
    label: "ASSISTANT TOOLS",
    items: [
      {
        apiType: "handoff",
        label: "Handoff",
        name: "handoff_tool",
        icon: Shuffle,
        badge: "bg-yellow-950 border-yellow-700",
      },
      {
        apiType: "query",
        label: "Query",
        name: "query_tool",
        icon: Search,
        badge: "bg-blue-600 border-blue-500",
      },
    ],
  },
  {
    label: "INTEGRATIONS",
    items: [
      {
        apiType: "apiRequest",
        label: "API Request",
        name: "api_request_tool",
        icon: Send,
        badge: "bg-blue-600 border-blue-500",
      },
      {
        apiType: "mcp",
        label: "MCP",
        name: "mcp_tool",
        icon: PenLine,
        badge: "bg-rose-600 border-rose-500",
      },
      {
        apiType: "slack.message.send",
        label: "Slack",
        name: "slack_send_message_tool",
        icon: Hash,
        badge: "bg-fuchsia-950 border-fuchsia-800",
      },
      {
        apiType: "google.sheets.row.append",
        label: "Google Sheets",
        name: "google_sheets_tool",
        icon: Table,
        badge: "bg-green-600 border-green-500",
      },
      {
        label: "Google Calendar",
        icon: Calendar,
        badge: "bg-blue-600 border-blue-500",
        items: [
          {
            apiType: "google.calendar.event.create",
            label: "Create Event",
            name: "google_calendar_tool",
            icon: Calendar,
            badge: "bg-blue-600 border-blue-500",
          },
          {
            apiType: "google.calendar.availability.check",
            label: "Check Availability",
            name: "google_calendar_check_availability_tool",
            icon: Calendar,
            badge: "bg-cyan-600 border-cyan-500",
          },
        ],
      },
      {
        label: "GoHighLevel",
        icon: CalendarDays,
        badge: "bg-yellow-600 border-yellow-500",
        items: [
          {
            apiType: "gohighlevel.calendar.event.create",
            label: "Calendar Create Event",
            name: "ghl_calendar_create_event_tool",
            icon: CalendarDays,
            badge: "bg-yellow-600 border-yellow-500",
          },
          {
            apiType: "gohighlevel.calendar.availability.check",
            label: "Calendar Check Availability",
            name: "go_high_level_calendar_check_availability_tool",
            icon: CalendarDays,
            badge: "bg-yellow-600 border-yellow-500",
          },
          {
            apiType: "gohighlevel.contact.create",
            label: "Contact Create",
            name: "go_high_level_contact_create_tool",
            icon: CalendarDays,
            badge: "bg-yellow-600 border-yellow-500",
          },
          {
            apiType: "gohighlevel.contact.get",
            label: "Contact Get",
            name: "go_high_level_mcp_contact_get_tool",
            icon: CalendarDays,
            badge: "bg-yellow-600 border-yellow-500",
          },
        ],
      },
      {
        apiType: "function",
        label: "Custom Tool",
        name: "function_tool",
        icon: SquareFunction,
        badge: "bg-yellow-600 border-yellow-500",
      },
    ],
  },
];

/** Flattened lookup so list rows can find a type's icon and badge. */
const BY_API_TYPE = new Map<string, ToolTypeDef>();
for (const group of TOOL_TYPE_GROUPS) {
  for (const item of group.items) {
    if (isSubmenu(item)) for (const child of item.items) BY_API_TYPE.set(child.apiType, child);
    else BY_API_TYPE.set(item.apiType, item);
  }
}

export function toolTypeDef(apiType: string): ToolTypeDef {
  return (
    BY_API_TYPE.get(apiType) ?? {
      apiType,
      label: apiType,
      name: apiType,
      icon: Wrench,
      badge: "bg-zinc-700 border-zinc-600",
    }
  );
}
