/**
 * The call history the Metrics tab reports on.
 *
 * Records are generated from a fixed seed and a fixed end date rather than
 * `Math.random()` / `Date.now()`, so the server and the client build the exact
 * same dataset (no hydration mismatch) and screenshots stay reproducible.
 * Swapping this module for a real API is the only change needed to go live —
 * everything downstream consumes `CallRecord[]`.
 */

import {
  CALL_ENDED_REASONS,
  type CallEndedReason,
  type CallRecord,
  type MetricsAssistant,
  type SuccessEvaluation,
} from "@/types/acalys-metrics";
import { mulberry32, pickWeighted } from "@/lib/seeded-random";

/** Last day covered by the dataset (exclusive end is the next midnight). */
export const DATASET_END = Date.UTC(2026, 7, 18); // 2026-08-18T00:00:00Z
/** 120 days of history so the 90-day preset is fully populated. */
export const DATASET_START = DATASET_END - 120 * 86_400_000;

const DAY = 86_400_000;

/**
 * Riley shares the id used by the Assistants tab so a call opened from either
 * page refers to the same assistant.
 */
export const METRICS_ASSISTANTS: MetricsAssistant[] = [
  { id: "144bbc98-3cc6-4da0-8900-e888071e2c51", name: "Riley" },
  { id: "5f2c1a44-9d70-4f1e-9a23-7c19b0d3e551", name: "Mira — Outbound Sales" },
  { id: "9a71c0d2-3b48-4e6a-8f10-2d6e5c9b7a33", name: "Kai — Appointment Setter" },
  { id: "c4e08b19-6a2f-4d55-b7c8-1e93f0a2d764", name: "Nova — Billing Triage" },
  { id: "e83d5f77-0c91-4b2a-96de-58a7c14b0e29", name: "Echo — After Hours" },
];

/** Share of traffic per assistant, in the order above. */
const ASSISTANT_WEIGHTS = [0.34, 0.24, 0.18, 0.14, 0.1];

/** Ended reasons weighted the way a healthy deployment looks. */
const REASON_WEIGHTS: Record<CallEndedReason, number> = {
  "customer-ended-call": 0.44,
  "assistant-ended-call": 0.24,
  "assistant-forwarded-call": 0.09,
  "customer-did-not-answer": 0.05,
  "silence-timed-out": 0.05,
  "exceeded-max-duration": 0.03,
  "pipeline-error-openai-llm-failed": 0.015,
  "call.in-progress.error-assistant-did-not-receive-customer-audio": 0.01,
};

/** Per-minute rates used to bill each pipeline stage. */
const RATE_PER_MIN = { llm: 0.032, stt: 0.011, tts: 0.048, platform: 0.05 };

const CUSTOMER_AREA_CODES = ["415", "628", "212", "646", "312", "737", "206", "305"];

/**
 * Call volume for a given day: a slow upward trend, a weekday/weekend swing,
 * and a little noise — enough shape that grouping by week or month reads
 * differently from grouping by day.
 */
function callsForDay(dayIndex: number, totalDays: number, rand: () => number): number {
  const weekday = new Date(DATASET_START + dayIndex * DAY).getUTCDay();
  const weekendFactor = weekday === 0 || weekday === 6 ? 0.35 : 1;
  const trend = 0.6 + (dayIndex / totalDays) * 0.9;
  const base = 14 * trend * weekendFactor;
  return Math.max(0, Math.round(base + (rand() - 0.5) * base * 0.7));
}

/** Business-hours-weighted start time, in ms past midnight UTC. */
function startOffset(rand: () => number): number {
  const hour = 8 + Math.floor(Math.pow(rand(), 1.4) * 11); // 08:00–19:00, front-loaded
  return hour * 3_600_000 + Math.floor(rand() * 3_600_000);
}

/** Ended reasons that never produce a usable outcome. */
const HARD_FAILURES: readonly CallEndedReason[] = [
  "customer-did-not-answer",
  "pipeline-error-openai-llm-failed",
  "call.in-progress.error-assistant-did-not-receive-customer-audio",
];

function evaluate(reason: CallEndedReason, durationSec: number, r: number): SuccessEvaluation {
  if (HARD_FAILURES.includes(reason)) return "Failure";
  if (reason === "silence-timed-out" || reason === "exceeded-max-duration") {
    return r < 0.7 ? "Failure" : "Partial";
  }
  if (durationSec < 25) return r < 0.5 ? "Partial" : "Unknown";
  if (r < 0.78) return "Success";
  if (r < 0.9) return "Partial";
  return r < 0.985 ? "Unknown" : "Failure";
}

/** Log-normal-ish duration: most calls short, a long tail of real conversations. */
function durationFor(reason: CallEndedReason, rand: () => number): number {
  if (reason === "customer-did-not-answer") return Math.round(4 + rand() * 12);
  if (reason === "silence-timed-out") return Math.round(20 + rand() * 40);
  if (reason === "exceeded-max-duration") return Math.round(590 + rand() * 20);
  const base = Math.exp(3.4 + rand() * 1.5); // ~30s – 135s
  return Math.round(Math.min(540, base + rand() * 45));
}

let cache: CallRecord[] | null = null;

/** The full call history, built once per process. */
export function getCallRecords(): CallRecord[] {
  if (cache) return cache;

  const rand = mulberry32(0x5eed_1234);
  const totalDays = Math.round((DATASET_END - DATASET_START) / DAY);
  const records: CallRecord[] = [];

  for (let day = 0; day < totalDays; day += 1) {
    const midnight = DATASET_START + day * DAY;
    const count = callsForDay(day, totalDays, rand);

    for (let n = 0; n < count; n += 1) {
      const assistant = pickWeighted(METRICS_ASSISTANTS, ASSISTANT_WEIGHTS, rand());
      const reason = pickWeighted(
        CALL_ENDED_REASONS,
        CALL_ENDED_REASONS.map((key) => REASON_WEIGHTS[key]),
        rand(),
      );
      const durationSec = durationFor(reason, rand);
      const minutes = durationSec / 60;
      // Providers bill in fractional minutes; jitter keeps the cost chart alive.
      const jitter = 0.85 + rand() * 0.3;

      records.push({
        id: `call_${day.toString(36)}${n.toString(36).padStart(2, "0")}`,
        assistantId: assistant.id,
        assistantName: assistant.name,
        startedAt: new Date(midnight + startOffset(rand)).toISOString(),
        durationSec,
        endedReason: reason,
        evaluation: evaluate(reason, durationSec, rand()),
        cost: {
          llm: minutes * RATE_PER_MIN.llm * jitter,
          stt: minutes * RATE_PER_MIN.stt * jitter,
          tts: minutes * RATE_PER_MIN.tts * jitter,
          platform: minutes * RATE_PER_MIN.platform,
        },
        customer: `+1 (${CUSTOMER_AREA_CODES[Math.floor(rand() * CUSTOMER_AREA_CODES.length)]}) 555-${Math
          .floor(rand() * 10_000)
          .toString()
          .padStart(4, "0")}`,
      });
    }
  }

  records.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  cache = records;
  return records;
}
