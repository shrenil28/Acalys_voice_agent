/**
 * When a monitor last fired.
 *
 * Monitors watch the same `CallRecord[]` the Metrics tab charts and the Logs page
 * lists, so "Last Triggered" points at a call that actually happened rather than
 * being a decorative timestamp.
 */

import type { CallRecord } from "@/types/acalys-metrics";
import { getCallRecords } from "../metrics/metrics-data";
import type { Monitor } from "@/types/acalys-monitor";

/** The ended reasons each watched event corresponds to. */
export const EVENT_REASONS: Record<string, string[]> = {
  // Call lifecycle
  "Call Ended": [
    "customer-ended-call",
    "assistant-ended-call",
    "assistant-forwarded-call",
    "customer-did-not-answer",
    "silence-timed-out",
    "exceeded-max-duration",
    "pipeline-error-openai-llm-failed",
    "call.in-progress.error-assistant-did-not-receive-customer-audio",
  ],
  "Call Ended (Error)": [
    "pipeline-error-openai-llm-failed",
    "call.in-progress.error-assistant-did-not-receive-customer-audio",
  ],
  "Customer Did Not Answer": ["customer-did-not-answer"],
  "Exceeded Max Duration": ["exceeded-max-duration"],
  // Transfers and handoffs
  "Transfer Completed": ["assistant-forwarded-call"],
  "Transfer Failed": ["assistant-forwarded-call"],
  "Transfer Cancelled": ["customer-ended-call"],
  "Handoff Failed": ["pipeline-error-openai-llm-failed"],
  "Hook Failed": ["pipeline-error-openai-llm-failed"],
  // Pipeline stages
  "Voice Request Failed": ["call.in-progress.error-assistant-did-not-receive-customer-audio"],
  "Model Request Failed": ["pipeline-error-openai-llm-failed"],
  "Tool Failed": ["pipeline-error-openai-llm-failed"],
  "Transcriber Request Failed": ["call.in-progress.error-assistant-did-not-receive-customer-audio"],
  // Quality and compliance
  "Silence Timeout": ["silence-timed-out"],
  "Negative Sentiment": ["customer-ended-call"],
  "Recording Consent Missing": [],
  "Sensitive Data Spoken": [],
};

function matches(monitor: Monitor, call: CallRecord): boolean {
  const reasons = EVENT_REASONS[monitor.event];
  if (!reasons || !reasons.includes(call.endedReason)) return false;
  // An empty scope means every assistant.
  return monitor.assistantIds.length === 0 || monitor.assistantIds.includes(call.assistantId);
}

/** ISO timestamp of the most recent call this monitor would have fired on. */
export function lastTriggeredAt(monitor: Monitor): string | null {
  if (monitor.status !== "Active") return monitor.lastTriggeredAt;

  const calls = getCallRecords();
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (matches(monitor, calls[i])) return calls[i].startedAt;
  }
  return null;
}

/** How many calls in the history this monitor would have fired on. */
export function triggerCount(monitor: Monitor): number {
  return getCallRecords().filter((call) => matches(monitor, call)).length;
}
