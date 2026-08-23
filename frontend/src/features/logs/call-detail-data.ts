/**
 * Everything the call detail panel shows for one call: the recording waveform,
 * the transcript, the event log, the message list, the cost split and the
 * per-turn latency figures.
 *
 * All of it is derived from the call's own `CallRecord` with a seeded PRNG, so a
 * call always opens with the same events and numbers, and the totals agree with
 * the Logs table and the Metrics charts.
 */

import { hashString, mulberry32 } from "@/lib/seeded-random";
import { COST_CATEGORIES, callTotal, type CostCategory } from "@/types/acalys-metrics";
import { getCallRecords } from "../metrics/metrics-data";
import { assistantTargets } from "../evals/eval-targets";
import type { CallLogRow } from "@/types/acalys-logs";
import type { DashboardCall } from "@/lib/api/calls";

export function dashboardCallToLogRow(call: DashboardCall): CallLogRow {
  const typeMap: Record<string, "Web Call" | "Outbound Phone Call" | "Inbound Phone Call"> = {
    webCall: "Web Call",
    outboundPhoneCall: "Outbound Phone Call",
    inboundPhoneCall: "Inbound Phone Call",
  };
  return {
    id: call.id,
    shortId: call.id.slice(0, 8),
    startedAt: call.startedAt ?? call.createdAt,
    durationSec: call.duration ?? 0,
    type: typeMap[call.type] ?? "Web Call",
    status: call.status,
    cost: call.cost,
    endedReason: call.endedReason ?? "completed",
    customerPhone: call.customer?.number ?? "-",
    assistantPhone: call.phoneNumber ?? "-",
    owner: call.squadId
      ? {
          id: call.squadId,
          name: call.squadName ?? call.squadId,
          version: "—",
          kind: "squad",
        }
      : {
          id: call.assistantId,
          name: call.assistantName || "Assistant",
          version: call.resolvedAssistantVersion ?? call.assistantVersion ?? "v1",
          kind: "assistant",
        },
  };
}

export const LOG_LEVELS = ["Info", "Log", "Warning", "Error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_CATEGORIES = ["Transcriber", "Voice", "Model", "System", "Call"] as const;

export type LogCategory = (typeof LOG_CATEGORIES)[number];

export type CallLogEvent = {
  id: string;
  /** Epoch millis; the table renders it as `Aug 17, 03:07:59.848`. */
  at: number;
  level: LogLevel;
  category: LogCategory;
  body: string;
  /** Attributes rendered in the RAW DATA column and the Fields tab. */
  attributes: Record<string, string | number>;
  /** Numeric level, as the JSON tab shows it. */
  severityNumber: number;
};

export type CallMessage = {
  index: number;
  /** The transcript role; the JSON body calls the assistant `bot`. */
  role: "system" | "user" | "bot";
  at: number;
  endAt: number;
  message: string;
  durationMs: number;
  secondsFromStart: number;
};

export type TranscriptTurn = {
  id: string;
  role: "user" | "assistant";
  /** Who is speaking — the assistant's own name, or `User`. */
  speaker: string;
  text: string;
  at: number;
  endAt: number;
  secondsFromStart: number;
};

export type CostSlice = {
  key: CostCategory;
  label: string;
  /** Long-form label used in the breakdown list, e.g. `STT (Speech-to-Text)`. */
  longLabel: string;
  amount: number;
  share: number;
  quantity: number;
  quantityLabel: string;
  color: string;
  /** The per-category footnotes, e.g. `Prompt tokens: 109`. */
  details: string[];
};

/** One stage of the request pipeline, as the Latency Summary breaks it down. */
export const LATENCY_STAGES = [
  "fromTransport",
  "transcriber",
  "endpointing",
  "llm",
  "voice",
  "toTransport",
] as const;

export type LatencyStage = (typeof LATENCY_STAGES)[number];

export const LATENCY_STAGE_LABEL: Record<LatencyStage, string> = {
  fromTransport: "From Transport",
  transcriber: "Transcriber",
  endpointing: "Endpointing",
  llm: "LLM",
  voice: "Voice",
  toTransport: "To Transport",
};

/** Desaturated so a full row of chips and bars stays easy on the eye. */
export const LATENCY_STAGE_COLOR: Record<LatencyStage, string> = {
  fromTransport: "#8b6bb1",
  transcriber: "#b9743f",
  endpointing: "#4e8f63",
  llm: "#b09338",
  voice: "#4f7ba8",
  toTransport: "#a8724a",
};

export const LATENCY_STAGE_HINT: Record<LatencyStage, string> = {
  fromTransport: "Network time for audio travelling from the transport provider to Acalys.",
  transcriber: "Time for the transcriber to return the caller's final transcript.",
  endpointing: "Time spent deciding the caller had finished speaking.",
  llm: "Time from the model request to its first usable token.",
  voice: "Time for the voice provider to return the first audio chunk.",
  toTransport: "Network time for audio travelling from Acalys back to the transport provider.",
};

export type TurnLatency = Record<LatencyStage, number> & { turn: number; totalMs: number };

/** Peaks for the two-lane recording waveform, sampled across the call. */
export type Waveform = {
  /** One amplitude in 0…1 per sample, assistant lane. */
  assistant: number[];
  /** One amplitude in 0…1 per sample, caller lane. */
  user: number[];
};

export type CallDetail = {
  row: CallLogRow;
  orgId: string;
  /** Header line, e.g. `08/17/2026 03:17 webCall`. */
  title: string;
  callType: string;
  endedReasonLabel: string;
  /** The centred pill that closes the transcript, e.g. `Customer ended the call`. */
  endedLabel: string;
  endedAt: number;
  events: CallLogEvent[];
  messages: CallMessage[];
  transcript: TranscriptTurn[];
  waveform: Waveform;
  costs: CostSlice[];
  totalCost: number;
  turns: number;
  avgTurnMs: number;
  latencyPerTurn: TurnLatency[];
  avgLatency: Record<LatencyStage, number>;
  summary: string;
  successEvaluation: string;
};

const ORG_ID = "b683fc49-4d23-4a04-bff5-7b9311629dd2";

const COST_COLOR: Record<CostCategory, string> = {
  stt: "#4f7ba8",
  llm: "#3f8d72",
  tts: "#b09338",
  platform: "#b9743f",
};

const LONG_LABEL: Record<CostCategory, string> = {
  stt: "STT (Speech-to-Text)",
  llm: "LLM",
  tts: "TTS (Text-to-Speech)",
  platform: "Acalys Platform",
};

/** The order the breakdown list and the donut use. */
const COST_ORDER: CostCategory[] = ["stt", "llm", "tts", "platform"];

/** `assistant-did-not-receive-customer-audio` → `Assistant Did Not Receive Customer Audio`. */
export function titleCaseReason(reason: string): string {
  const tail = reason.split(".").pop() ?? reason;
  return tail
    .replace(/-/g, " ")
    .split(" ")
    .map((word) => (word.length <= 3 && word === word.toLowerCase() ? word : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}

function pad(n: number, width = 2): string {
  return n.toString().padStart(width, "0");
}

/** `08/17/2026 03:17` — the panel's heading format. */
function formatTitleTime(at: number): string {
  const d = new Date(at);
  return `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes(),
  )}`;
}

/** `Aug 17, 03:07:59.848` — the log table's TIME column. */
export function formatEventTime(at: number): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = new Date(at);
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(
    d.getUTCSeconds(),
  )}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/** `3:17:14 AM` — transcript and message timestamps. */
export function formatClockTime(at: number): string {
  const d = new Date(at);
  const hours = d.getUTCHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${hours < 12 ? "AM" : "PM"}`;
}

/** `3:18 AM` — the ended-call pill. */
export function formatShortClock(at: number): string {
  const d = new Date(at);
  const hours = d.getUTCHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${pad(hour12)}:${pad(d.getUTCMinutes())} ${hours < 12 ? "AM" : "PM"}`;
}

/** `+00:01.94` — the offset shown beside a transcript timestamp. */
export function formatOffset(seconds: number): string {
  const whole = Math.floor(seconds);
  const hundredths = Math.round((seconds - whole) * 100);
  return `+${pad(Math.floor(whole / 60))}:${pad(whole % 60)}.${pad(hundredths)}`;
}

/** `00:46` — the player's elapsed clock. */
export function formatPlayerClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}`;
}

/** The pipeline events a call emits, in the order the live log shows them. */
const EVENT_SCRIPT: { body: string; level: LogLevel; category: LogCategory; service?: string; event?: string }[] = [
  { body: "New turn started", level: "Log", category: "System" },
  { body: "acalys WebSocket connecting", level: "Info", category: "Voice", service: "call" },
  { body: "acalys WebSocket connecting", level: "Info", category: "Voice", service: "call" },
  { body: "call.queued", level: "Info", category: "Call", service: "call", event: "call.queued" },
  { body: "Deepgram WebSocket cleaning up", level: "Info", category: "Transcriber", service: "call" },
  {
    body: "Deepgram WebSocket cleaning up",
    level: "Info",
    category: "Transcriber",
    service: "call",
    event: "assistant.transcriber.cleanup",
  },
  { body: "Transcriber WebSocket status changed", level: "Info", category: "System", service: "call" },
  { body: "Transcriber WebSocket status changed", level: "Info", category: "System", service: "call" },
  {
    body: "Deepgram WebSocket opened",
    level: "Info",
    category: "Transcriber",
    service: "call",
    event: "assistant.transcriber.connectionOpened",
  },
  { body: "Deepgram first transcript received", level: "Info", category: "Transcriber", service: "call" },
  {
    body: "Deepgram first transcript received",
    level: "Info",
    category: "Transcriber",
    service: "call",
    event: "assistant.transcriber.requestSucceeded",
  },
  { body: "acalys WebSocket upgrade with trace ID", level: "Info", category: "Voice", service: "call" },
  {
    body: "acalys WebSocket opened",
    level: "Info",
    category: "Voice",
    service: "call",
    event: "assistant.voice.connectionOpened",
  },
  { body: "LLM request started", level: "Info", category: "Model", service: "call", event: "assistant.model.request" },
  { body: "LLM first token received", level: "Info", category: "Model", service: "call" },
  { body: "LLM stream clearing", level: "Info", category: "Model", service: "call" },
  { body: "LLM stream cleanup", level: "Info", category: "Model", service: "call" },
  { body: "acalys stream cleanup", level: "Info", category: "Voice", service: "call" },
  { body: "acalys WebSocket closed", level: "Info", category: "Voice", service: "call" },
  { body: "acalys WebSocket closed", level: "Info", category: "Voice", service: "call" },
  { body: "New turn started", level: "Log", category: "System" },
];

const SEVERITY_NUMBER: Record<LogLevel, number> = { Info: 9, Log: 5, Warning: 13, Error: 17 };

function buildEvents(row: CallLogRow, rand: () => number): CallLogEvent[] {
  const startedAt = row.startedAt ?? row.createdAt ?? new Date().toISOString();
  const durationSec = row.durationSec ?? 0;
  const endedReason = row.endedReason ?? "completed";
  const start = Date.parse(startedAt);
  const events: CallLogEvent[] = [];
  let at = start;
  // Two passes through the pipeline script, plus a failure tail when the call
  // ended badly — enough to look like a real call without inventing detail.
  const passes = durationSec > 90 ? 2 : 1;

  for (let pass = 0; pass < passes; pass += 1) {
    EVENT_SCRIPT.forEach((step, index) => {
      at += Math.round(rand() * 220) + (index === 0 ? 0 : 12);
      events.push({
        id: `log-${pass}-${index}`,
        at,
        level: step.level,
        category: step.category,
        body: step.body,
        severityNumber: SEVERITY_NUMBER[step.level],
        attributes: {
          category: step.category.toLowerCase(),
          ...(step.service ? { service: step.service } : {}),
          ...(step.event ? { event: step.event, eventStatus: "success" } : {}),
          callId: row.id,
          orgId: ORG_ID,
          turnStartTime: new Date(at).toISOString(),
        },
      });
    });
  }

  const failed = endedReason.includes("error") || endedReason.includes("pipeline");
  if (failed) {
    at += 400;
    events.push({
      id: "log-error",
      at,
      level: "Error",
      category: "System",
      body: titleCaseReason(endedReason),
      severityNumber: SEVERITY_NUMBER.Error,
      attributes: {
        category: "system",
        service: "call",
        event: endedReason,
        eventStatus: "failed",
        callId: row.id,
        orgId: ORG_ID,
      },
    });
  }

  return events;
}

const USER_LINES = [
  "Hi, I need to move my Thursday appointment to next week.",
  "Can you tell me what times you have on Tuesday?",
  "Two thirty works. Can you send me a confirmation?",
  "Actually, one more thing — do I need to bring anything?",
];

const ASSISTANT_LINES = [
  "Thank you for calling Wellness Partners. This is Riley, your scheduling assistant. How may I help you today?",
  "I can help with that. Let me pull up your appointment — I have you Thursday at ten with Dr. Chen.",
  "Next week I have Tuesday at two thirty or Wednesday at nine. Which works better?",
  "Perfect, you're booked for Tuesday at two thirty. Your confirmation number is 4-8-2-1.",
];

/** Roughly how long a line takes to speak, at ~14 characters a second. */
function speechMs(text: string): number {
  return Math.max(240, Math.round((text.length / 14) * 1000));
}

function buildTranscript(row: CallLogRow, rand: () => number): TranscriptTurn[] {
  const startedAt = row.startedAt ?? row.createdAt ?? new Date().toISOString();
  const durationSec = row.durationSec ?? 0;
  const start = Date.parse(startedAt);
  const count = Math.max(2, Math.min(8, Math.round(durationSec / 25)));
  const step = (durationSec * 1000) / (count + 1);

  return Array.from({ length: count }, (_, index) => {
    const assistant = index % 2 === 0;
    const lines = assistant ? ASSISTANT_LINES : USER_LINES;
    const text = lines[Math.floor(rand() * lines.length)];
    const at = start + Math.round(step * (index + 1) * 0.82);
    return {
      id: `turn-${index}`,
      role: assistant ? ("assistant" as const) : ("user" as const),
      speaker: assistant ? row.owner.name : "User",
      text,
      at,
      endAt: at + speechMs(text),
      secondsFromStart: Number(((at - start) / 1000).toFixed(2)),
    };
  });
}

function buildMessages(row: CallLogRow, transcript: TranscriptTurn[]): CallMessage[] {
  const startedAt = row.startedAt ?? row.createdAt ?? new Date().toISOString();
  const start = Date.parse(startedAt);
  const assistant = assistantTargets().find((target) => target.id === row.owner.id);
  const systemPrompt =
    assistant?.systemPrompt ??
    "You are a helpful voice assistant. Keep replies short, confirm details back to the caller, and hand off to a human when you can't help.";

  return [
    {
      index: 1,
      role: "system",
      at: start,
      endAt: start,
      message: systemPrompt,
      durationMs: 0,
      secondsFromStart: 0,
    },
    ...transcript.map((turn, index) => ({
      index: index + 2,
      role: turn.role === "assistant" ? ("bot" as const) : ("user" as const),
      at: turn.at,
      endAt: turn.endAt,
      message: turn.text,
      durationMs: turn.endAt - turn.at,
      secondsFromStart: turn.secondsFromStart,
    })),
  ];
}

const WAVE_SAMPLES = 320;

/**
 * Amplitudes for the two waveform lanes. Speech only shows up where that
 * speaker actually has a transcript turn, so the picture matches the transcript.
 */
function buildWaveform(row: CallLogRow, transcript: TranscriptTurn[], rand: () => number): Waveform {
  const startedAt = row.startedAt ?? row.createdAt ?? new Date().toISOString();
  const durationSec = row.durationSec ?? 0;
  const start = Date.parse(startedAt);
  const totalMs = Math.max(1000, durationSec * 1000);

  const lane = (role: "assistant" | "user") => {
    const turns = transcript.filter((turn) => turn.role === role);
    return Array.from({ length: WAVE_SAMPLES }, (_, index) => {
      const at = start + (index / WAVE_SAMPLES) * totalMs;
      const turn = turns.find((candidate) => at >= candidate.at && at <= candidate.endAt);
      if (!turn) return rand() * 0.02;
      // A syllable-ish envelope so the lane reads as speech rather than noise.
      const progress = (at - turn.at) / Math.max(1, turn.endAt - turn.at);
      const envelope = Math.sin(Math.PI * progress) ** 0.6;
      const syllable = 0.45 + 0.55 * Math.abs(Math.sin(progress * Math.PI * 9));
      return Math.min(1, envelope * syllable * (0.55 + rand() * 0.6));
    });
  };

  return { assistant: lane("assistant"), user: lane("user") };
}

function buildLatency(transcript: TranscriptTurn[], rand: () => number): TurnLatency[] {
  const userTurns = transcript.filter((turn) => turn.role === "user").length;
  return Array.from({ length: Math.max(1, userTurns) }, (_, index) => {
    const stages = {
      fromTransport: 12 + Math.round(rand() * 24),
      transcriber: 620 + Math.round(rand() * 480),
      endpointing: 1 + Math.round(rand() * 6),
      llm: 380 + Math.round(rand() * 420),
      voice: 240 + Math.round(rand() * 260),
      toTransport: 30 + Math.round(rand() * 40),
    };
    return {
      turn: index + 1,
      ...stages,
      totalMs: LATENCY_STAGES.reduce((sum, stage) => sum + stages[stage], 0),
    };
  });
}

/** Everything the detail panel needs for one row of the Calls table. */
export function buildCallDetail(row: CallLogRow): CallDetail {
  const rand = mulberry32(hashString(`detail:${row.id}`));
  const record = getCallRecords().find((call) => call.startedAt === row.startedAt && call.durationSec === row.durationSec);

  const transcript = buildTranscript(row, rand);
  const spokenChars = transcript
    .filter((turn) => turn.role === "assistant")
    .reduce((sum, turn) => sum + turn.text.length, 0);
  const promptTokens = 80 + Math.round(spokenChars / 3);
  const completionTokens = Math.max(1, Math.round(spokenChars / 4));

  const costTotal = record ? callTotal(record.cost) : row.cost;
  const durationSec = row.durationSec ?? 0;
  const minutes = Number((durationSec / 60).toFixed(3));
  const costs: CostSlice[] = COST_ORDER.filter((key) => COST_CATEGORIES.includes(key)).map((key) => {
    const amount = record ? record.cost[key] : row.cost / COST_CATEGORIES.length;
    const details =
      key === "llm"
        ? [`Prompt tokens: ${promptTokens}`, "Cached tokens: 0", `Completion tokens: ${completionTokens}`]
        : key === "tts"
          ? [`Characters: ${spokenChars}`]
          : ["No additional details available."];

    return {
      key,
      longLabel: LONG_LABEL[key],
      label: LONG_LABEL[key],
      amount,
      share: costTotal === 0 ? 0 : (amount / costTotal) * 100,
      // Minutes for the pipeline stages, one billed session for the platform fee.
      quantity: key === "platform" ? 1 : minutes,
      quantityLabel: key === "platform" ? "1 call" : `${minutes} min`,
      color: COST_COLOR[key],
      details,
    };
  });

  const latencyPerTurn = buildLatency(transcript, rand);
  const avgLatency = LATENCY_STAGES.reduce(
    (acc, stage) => {
      acc[stage] = Math.round(
        latencyPerTurn.reduce((sum, turn) => sum + turn[stage], 0) / Math.max(1, latencyPerTurn.length),
      );
      return acc;
    },
    {} as Record<LatencyStage, number>,
  );

  const startedAtStr = row.startedAt ?? row.createdAt ?? new Date().toISOString();
  const endedAt = Date.parse(startedAtStr) + durationSec * 1000;
  const reason = row.endedReason ?? "completed";
  const endedLabel = reason.includes("customer")
    ? "Customer ended the call"
    : reason.includes("assistant")
      ? "Assistant ended the call"
      : titleCaseReason(reason);

  return {
    row,
    orgId: ORG_ID,
    title: `${formatTitleTime(Date.parse(startedAtStr))} ${row.type === "Web Call" ? "webCall" : row.type === "Inbound Phone Call" ? "inboundPhoneCall" : "outboundPhoneCall"}`,
    callType: row.type,
    endedReasonLabel: titleCaseReason(reason),
    endedLabel,
    endedAt,
    events: buildEvents(row, rand),
    messages: buildMessages(row, transcript),
    transcript,
    waveform: buildWaveform(row, transcript, rand),
    costs,
    totalCost: costTotal,
    turns: latencyPerTurn.length,
    avgTurnMs: Math.round(
      latencyPerTurn.reduce((sum, turn) => sum + turn.totalMs, 0) / Math.max(1, latencyPerTurn.length),
    ),
    latencyPerTurn,
    avgLatency,
    summary:
      record?.evaluation === "Success"
        ? "The caller reached the assistant, stated their request, and the assistant completed it before the call ended."
        : record?.evaluation === "Failure"
          ? "The call ended before the caller's request was resolved."
          : "The conversation was short and the outcome could not be determined.",
    successEvaluation:
      record?.evaluation && record.evaluation !== "Unknown" ? record.evaluation : "No Success Evaluation Applicable",
  };
}
