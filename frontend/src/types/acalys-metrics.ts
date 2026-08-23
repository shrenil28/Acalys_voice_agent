/**
 * Domain model behind the Metrics tab.
 *
 * Every panel on the page — the four summary cards and the Call Analysis grid —
 * is derived from a single flat list of `CallRecord`s, so adding a chart never
 * means adding a parallel data source. Aggregation lives in `metrics-aggregate.ts`.
 */

/** The `endedReason` values the dashboard charts. */
export const CALL_ENDED_REASONS = [
  "customer-ended-call",
  "assistant-ended-call",
  "assistant-forwarded-call",
  "customer-did-not-answer",
  "silence-timed-out",
  "exceeded-max-duration",
  "pipeline-error-openai-llm-failed",
  "call.in-progress.error-assistant-did-not-receive-customer-audio",
] as const;

export type CallEndedReason = (typeof CALL_ENDED_REASONS)[number];

/** Reasons that count as a failed call in the "Unsuccessful calls" panel. */
export const FAILURE_REASONS: readonly CallEndedReason[] = [
  "customer-did-not-answer",
  "silence-timed-out",
  "exceeded-max-duration",
  "pipeline-error-openai-llm-failed",
  "call.in-progress.error-assistant-did-not-receive-customer-audio",
];

export const SUCCESS_EVALUATIONS = ["Success", "Partial", "Failure", "Unknown"] as const;

export type SuccessEvaluation = (typeof SUCCESS_EVALUATIONS)[number];

/** Pipeline stages billed per call. `platform` is the Acalys platform fee. */
export const COST_CATEGORIES = ["llm", "stt", "tts", "platform"] as const;

export type CostCategory = (typeof COST_CATEGORIES)[number];

export const COST_CATEGORY_LABEL: Record<CostCategory, string> = {
  llm: "LLM",
  stt: "STT",
  tts: "TTS",
  platform: "ACALYS",
};

export type CallCost = Record<CostCategory, number>;

export type CallRecord = {
  id: string;
  assistantId: string;
  /** Denormalised so charts can label a bar without a second lookup. */
  assistantName: string;
  /** ISO-8601, UTC. */
  startedAt: string;
  durationSec: number;
  endedReason: CallEndedReason;
  evaluation: SuccessEvaluation;
  cost: CallCost;
  customer: string;
};

export type MetricsAssistant = {
  id: string;
  name: string;
};

/** Bucket width for every time series on the page. */
export type Granularity = "hour" | "day" | "week" | "month";

export const GRANULARITY_LABEL: Record<Granularity, string> = {
  hour: "Hours",
  day: "Days",
  week: "Weeks",
  month: "Months",
};

export type RangePresetKey =
  | "today"
  | "yesterday"
  | "7d"
  | "14d"
  | "30d"
  | "90d"
  | "month"
  | "all"
  /** Explicit start/end days chosen in the range picker. */
  | "custom";

export type RangePreset = {
  key: RangePresetKey;
  label: string;
  /** Days back from the end of the selected day. `null` for calendar presets. */
  days: number | null;
};

export type DateRange = {
  /** Inclusive, ISO-8601 UTC. */
  start: string;
  /** Exclusive, ISO-8601 UTC. */
  end: string;
};

export type MetricsFilterState = {
  preset: RangePresetKey;
  range: DateRange;
  granularity: Granularity;
  /** `"all"` or an assistant id. */
  assistantId: string;
};

/** Total billed amount for one call. */
export function callTotal(cost: CallCost): number {
  return COST_CATEGORIES.reduce((sum, key) => sum + cost[key], 0);
}
