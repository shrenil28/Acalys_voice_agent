/**
 * Row shapes for the account-wide Logs page.
 *
 * A log row is always owned by either an assistant or a squad — that ownership
 * is what the new "Assistant / Squad" column renders and links from, and what
 * the new Assistants filter narrows on.
 */

export type LogOwner =
  | { kind: "assistant"; id: string; name: string; version: string }
  | { kind: "squad"; id: string; name: string; version: string };

export type CallLogType = "Inbound Phone Call" | "Outbound Phone Call" | "Web Call";

export const CALL_LOG_TYPES: CallLogType[] = [
  "Inbound Phone Call",
  "Outbound Phone Call",
  "Web Call",
];

export type CallLogRow = {
  id: string;
  shortId: string;
  owner: LogOwner;
  assistantPhone: string | null;
  customerPhone: string | null;
  type: CallLogType;
  /** Raw persisted `endedReason`; null until the Call actually ends. */
  endedReason: string | null;
  /** Actual provider/runtime start. Scheduled/queued Calls legitimately have no start yet. */
  startedAt: string | null;
  /** Terminal persisted duration in seconds; never fabricated from createdAt. */
  durationSec: number | null;
  cost: number;
  /** Real persistence time used by the Calls time-range filter. */
  createdAt?: string;
  status?: "scheduled" | "queued" | "ringing" | "in-progress" | "forwarding" | "ended";
};

export type ChatLogRow = {
  id: string;
  shortId: string;
  previousChatId: string | null;
  sessionId: string;
  owner: LogOwner;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  createdAt: string;
};

export type SessionStatus = "Active" | "Completed";

export type SessionLogRow = {
  id: string;
  shortId: string;
  name: string | null;
  status: SessionStatus;
  owner: LogOwner;
  type: "Web" | "Phone";
  customerPhone: string | null;
  assistantPhone: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WebhookLogRow = {
  id: string;
  shortId: string;
  type: string;
  owner: LogOwner;
  callId: string;
  callShortId: string;
  httpCode: number;
  latencyMs: number;
  createdAt: string;
};

export const API_METHODS = ["GET", "POST", "PATCH", "DELETE"] as const;

export type ApiMethod = (typeof API_METHODS)[number];

/** What the request was scoped to, as the live API log reports it. */
export const API_RESOURCES = ["Org", "Assistant", "Call", "Squad", "No Resource"] as const;

export type ApiResource = (typeof API_RESOURCES)[number];

export type ApiLogRow = {
  id: string;
  shortId: string;
  createdAt: string;
  resource: ApiResource;
  /** Request path, e.g. `/call/9f2c…`. */
  path: string;
  method: ApiMethod;
  status: number;
  /** Server time in seconds — the column the live table shows as `0.01`. */
  durationSec: number;
  requestBytes: number;
  responseBytes: number;
  /** Org-level requests aren't scoped to an assistant, so this can be null. */
  owner: LogOwner | null;
};

/** Which log stream a tab shows. */
export const LOG_TABS = ["Calls", "Chat", "Sessions", "Webhooks", "API"] as const;

export type LogTab = (typeof LOG_TABS)[number];
