/**
 * Per-member cost and latency breakdowns. The dashboard shows fixed figures per
 * pipeline stage rather than deriving them from the assistant's providers, so
 * these mirror the numbers the live editor renders.
 */
export const COST_BREAKDOWN = [
  { label: "STT", amount: 0.01, className: "bg-blue-500" },
  { label: "LLM", amount: 0.02, className: "bg-orange-500" },
  { label: "TTS", amount: 0.01, className: "bg-teal-500" },
  { label: "Hosting", amount: 0.05, className: "bg-purple-500" },
];

export const LATENCY_BREAKDOWN = [
  { label: "STT", ms: 100, className: "bg-blue-500" },
  { label: "LLM", ms: 700, className: "bg-orange-500" },
  { label: "TTS", ms: 250, className: "bg-teal-500" },
];

export const TOTAL_COST = COST_BREAKDOWN.reduce((sum, s) => sum + s.amount, 0);
export const TOTAL_LATENCY_MS = LATENCY_BREAKDOWN.reduce((sum, s) => sum + s.ms, 0);

export const COST_LABEL = `$${TOTAL_COST.toFixed(2)}/min`;
export const LATENCY_LABEL = `${(TOTAL_LATENCY_MS / 1000).toFixed(1)}s`;
