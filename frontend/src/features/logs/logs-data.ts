/**
 * The account-wide log streams.
 *
 * Everything is derived from the same `CallRecord[]` the Metrics tab reports on,
 * so a spike on a metrics chart and the rows in this table are the same events —
 * and "View all in Logs" leads somewhere real. Log-only attributes (call type,
 * phone numbers, squad ownership, webhook deliveries) are folded in here from a
 * hash of each call id, which keeps the metrics dataset lean and keeps this
 * derivation deterministic on server and client alike.
 */

import { hashString, mulberry32, pickWeighted, shortenId, uuidFrom } from "@/lib/seeded-random";
import { callTotal } from "@/types/acalys-metrics";
import {
  CALL_LOG_TYPES,
  type ApiLogRow,
  type ApiMethod,
  type ApiResource,
  type CallLogRow,
  type CallLogType,
  type ChatLogRow,
  type LogOwner,
  type SessionLogRow,
  type WebhookLogRow,
} from "@/types/acalys-logs";
import { DATASET_END, METRICS_ASSISTANTS, getCallRecords } from "../metrics/metrics-data";

/** Squads that take calls alongside the individual assistants. */
export const LOG_SQUADS = [
  { id: "0fd41718-91c4-4b2e-9f77-1d0a3e6b8c25", name: "Support Escalation" },
  { id: "34b8bd23-7c58-4a19-8de2-6b0f9a4c1e73", name: "Sales Handoff" },
];

/** A stable outbound number per assistant, and per squad. */
const ASSISTANT_NUMBERS: Record<string, string> = Object.fromEntries(
  METRICS_ASSISTANTS.map((assistant, i) => [assistant.id, `+1 (415) 555-01${(i + 1).toString().padStart(2, "0")}`]),
);

const SQUAD_NUMBERS: Record<string, string> = Object.fromEntries(
  LOG_SQUADS.map((squad, i) => [squad.id, `+1 (628) 555-02${(i + 1).toString().padStart(2, "0")}`]),
);

/** Webhook events the platform actually delivers per call, most common first. */
const WEBHOOK_EVENTS = [
  "status-update",
  "end-of-call-report",
  "transcript",
  "conversation-update",
  "tool-calls",
  "speech-update",
  "hang",
];

/**
 * Every call belongs to an assistant, except a slice that ran under a squad.
 * Ownership is decided from the call id so it never changes between renders.
 */
function ownerFor(callId: string, assistantId: string, assistantName: string): LogOwner {
  const rand = mulberry32(hashString(`owner:${callId}`));
  const roll = rand();
  const version = rand() < 0.75 ? "v1" : "v2";

  if (roll < 0.14) {
    const squad = LOG_SQUADS[Math.floor(rand() * LOG_SQUADS.length)];
    return { kind: "squad", id: squad.id, name: squad.name, version };
  }
  return { kind: "assistant", id: assistantId, name: assistantName, version };
}

function typeFor(callId: string): CallLogType {
  const rand = mulberry32(hashString(`type:${callId}`));
  return pickWeighted(CALL_LOG_TYPES, [0.46, 0.3, 0.24], rand());
}

let callCache: CallLogRow[] | null = null;

/** Call logs, newest first — the order the table opens in. */
export function getCallLogs(): CallLogRow[] {
  if (callCache) return callCache;

  callCache = getCallRecords()
    .map((call) => {
      const owner = ownerFor(call.id, call.assistantId, call.assistantName);
      const type = typeFor(call.id);
      const id = uuidFrom(call.id);
      const ownerNumber =
        owner.kind === "squad" ? SQUAD_NUMBERS[owner.id] : ASSISTANT_NUMBERS[owner.id];

      return {
        id,
        shortId: shortenId(id),
        owner,
        // Web calls have no phone leg at all, which is why the live table shows "-".
        assistantPhone: type === "Web Call" ? null : (ownerNumber ?? null),
        customerPhone: type === "Web Call" ? null : call.customer,
        type,
        endedReason: call.endedReason,
        startedAt: call.startedAt,
        durationSec: call.durationSec,
        cost: callTotal(call.cost),
      } satisfies CallLogRow;
    })
    .reverse();

  return callCache;
}

let sessionCache: SessionLogRow[] | null = null;

/**
 * Sessions group the web-channel work. One in three calls opens a session, and
 * the newest one is still running so the Status column shows both states.
 */
export function getSessionLogs(): SessionLogRow[] {
  if (sessionCache) return sessionCache;

  const rows: SessionLogRow[] = [];
  const calls = getCallLogs();

  calls.forEach((call, index) => {
    if (index % 3 !== 0) return;
    const id = uuidFrom(`session:${call.id}`);
    const rand = mulberry32(hashString(`session:${call.id}`));
    const startedAtStr = call.startedAt ?? call.createdAt ?? new Date().toISOString();
    const created = Date.parse(startedAtStr);
    const durationSec = call.durationSec ?? 0;
    // Sessions stay open a while after the call that started them.
    const updated = created + durationSec * 1000 + Math.floor(rand() * 6 * 3_600_000);

    rows.push({
      id,
      shortId: shortenId(id),
      name: rand() < 0.25 ? `${call.owner.name} — web widget` : null,
      status: rows.length === 0 ? "Active" : "Completed",
      owner: call.owner,
      type: call.type === "Web Call" ? "Web" : "Phone",
      customerPhone: call.customerPhone,
      assistantPhone: call.assistantPhone,
      createdAt: startedAtStr,
      updatedAt: new Date(updated).toISOString(),
    });
  });

  sessionCache = rows;
  return rows;
}

let chatCache: ChatLogRow[] | null = null;

/** Chats hang off sessions — the same shape the Chat tab lists. */
export function getChatLogs(): ChatLogRow[] {
  if (chatCache) return chatCache;

  chatCache = getSessionLogs()
    .filter((_, index) => index % 2 === 0)
    .map((session, index, all) => {
      const id = uuidFrom(`session:${session.id}`);
      const rand = mulberry32(hashString(`chat:${session.id}`));
      const messageCount = 2 + Math.floor(rand() * 11);
      const inputTokens = messageCount * (40 + Math.floor(rand() * 120));
      const outputTokens = messageCount * (60 + Math.floor(rand() * 180));

      return {
        id,
        shortId: shortenId(id),
        // A chat that continues an earlier one points back at it.
        previousChatId: rand() < 0.35 && index + 1 < all.length ? uuidFrom(`chat:${all[index + 1].id}`) : null,
        sessionId: session.id,
        owner: session.owner,
        messageCount,
        inputTokens,
        outputTokens,
        cost: (inputTokens * 0.000003 + outputTokens * 0.000012) * 10,
        createdAt: session.createdAt,
      } satisfies ChatLogRow;
    });

  return chatCache;
}

let webhookCache: WebhookLogRow[] | null = null;

/** Webhook deliveries: one to three per call, a few of them failing. */
export function getWebhookLogs(): WebhookLogRow[] {
  if (webhookCache) return webhookCache;

  const rows: WebhookLogRow[] = [];

  for (const call of getCallLogs()) {
    const rand = mulberry32(hashString(`hook:${call.id}`));
    const deliveries = 1 + Math.floor(rand() * 3);
    const startedAtStr = call.startedAt ?? call.createdAt ?? new Date().toISOString();

    for (let n = 0; n < deliveries; n += 1) {
      const id = uuidFrom(`hook:${call.id}:${n}`);
      const failed = rand() < 0.07;
      rows.push({
        id,
        shortId: shortenId(id),
        type: WEBHOOK_EVENTS[Math.floor(rand() * WEBHOOK_EVENTS.length)],
        owner: call.owner,
        callId: call.id,
        callShortId: call.shortId,
        httpCode: failed ? (rand() < 0.5 ? 500 : 404) : 200,
        latencyMs: Math.round(40 + rand() * (failed ? 4000 : 700)),
        createdAt: new Date(Date.parse(startedAtStr) + n * 1500).toISOString(),
      });
    }
  }

  webhookCache = rows;
  return rows;
}

/* ------------------------------------------------------------------ */
/* API request logs                                                    */

/** Org-wide reads the dashboard itself makes while a page is open. */
const POLLING_ENDPOINTS: { path: string; resource: ApiResource }[] = [
  { path: "/log", resource: "Org" },
  { path: "/analytics", resource: "Org" },
  { path: "/call?limit=100", resource: "Org" },
  { path: "/assistant?limit=100", resource: "Org" },
  { path: "/session?limit=25", resource: "No Resource" },
  { path: "/chat?limit=25", resource: "No Resource" },
  { path: "/phone-number", resource: "No Resource" },
];

let apiCache: ApiLogRow[] | null = null;

/**
 * API request logs: the writes that created each call, plus the read traffic the
 * dashboard generates on its own. Both kinds carry the resource they touched, so
 * the Assistant / Squad column can link out of org-scoped noise.
 */
export function getApiLogs(): ApiLogRow[] {
  if (apiCache) return apiCache;

  const rows: ApiLogRow[] = [];

  const push = (
    seed: string,
    at: number,
    method: ApiMethod,
    path: string,
    resource: ApiResource,
    owner: LogOwner | null,
    status: number,
    durationSec: number,
  ) => {
    const id = uuidFrom(seed);
    const rand = mulberry32(hashString(`bytes:${seed}`));
    rows.push({
      id,
      shortId: shortenId(id),
      createdAt: new Date(at).toISOString(),
      resource,
      path,
      method,
      status,
      durationSec,
      requestBytes: method === "GET" ? 0 : 180 + Math.floor(rand() * 2400),
      responseBytes: 120 + Math.floor(rand() * 9000),
      owner,
    });
  };

  for (const call of getCallLogs()) {
    const rand = mulberry32(hashString(`api:${call.id}`));
    const startedAtStr = call.startedAt ?? call.createdAt ?? new Date().toISOString();
    const started = Date.parse(startedAtStr);
    const durationSec = call.durationSec ?? 0;
    const shortCall = call.id.slice(0, 8);

    // The request that placed the call, then the reads that followed it.
    push(
      `api:create:${call.id}`,
      started - 900,
      "POST",
      "/call",
      "Call",
      call.owner,
      call.type === "Web Call" ? 201 : 200,
      Number((0.05 + rand() * 0.4).toFixed(2)),
    );
    push(
      `api:get:${call.id}`,
      started + durationSec * 1000 + 1200,
      "GET",
      `/call/${shortCall}`,
      "Call",
      call.owner,
      200,
      Number((rand() * 0.03).toFixed(2)),
    );
    if (rand() < 0.4) {
      push(
        `api:assistant:${call.id}`,
        started - 2400,
        "GET",
        `/assistant/${call.owner.id.slice(0, 8)}`,
        call.owner.kind === "squad" ? "Squad" : "Assistant",
        call.owner,
        rand() < 0.04 ? 404 : 200,
        Number((rand() * 0.02).toFixed(2)),
      );
    }
  }

  /* Dashboard polling: a burst of reads every ten minutes over the last two
   * days, which is what fills the live API log with 200/GET rows. */
  const pollingEnd = Date.parse(getCallLogs()[0]?.startedAt ?? new Date(DATASET_END).toISOString());
  for (let tick = 0; tick < 288; tick += 1) {
    const at = pollingEnd - tick * 10 * 60_000;
    const rand = mulberry32(hashString(`poll:${tick}`));
    const bursts = 1 + Math.floor(rand() * 3);
    for (let n = 0; n < bursts; n += 1) {
      const endpoint = POLLING_ENDPOINTS[Math.floor(rand() * POLLING_ENDPOINTS.length)];
      const failed = rand() < 0.02;
      push(
        `poll:${tick}:${n}`,
        at + n * 1700,
        "GET",
        endpoint.path,
        endpoint.resource,
        null,
        failed ? (rand() < 0.5 ? 401 : 500) : 200,
        Number((rand() * 0.03).toFixed(2)),
      );
    }
  }

  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  apiCache = rows;
  return rows;
}

/** Options for the Assistants filter — assistants first, then squads. */
export function ownerFilterOptions(): { id: string; label: string }[] {
  return [
    ...METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name })),
    ...LOG_SQUADS.map((s) => ({ id: s.id, label: `${s.name} (squad)` })),
  ];
}
