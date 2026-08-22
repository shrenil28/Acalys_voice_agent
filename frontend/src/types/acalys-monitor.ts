/**
 * Monitors — standing watches on call events. Each one names the events it
 * watches, the assistants it covers, and the escalation thresholds that decide
 * when an issue is raised and who hears about it.
 */

export const MONITOR_CATEGORIES = ["Effectiveness", "Compliance", "Technical", "Infrastructure"] as const;

export type MonitorCategory = (typeof MONITOR_CATEGORIES)[number];

/** An event a monitor can watch, as the event picker groups and describes it. */
export type MonitorEvent = {
  event: string;
  group: string;
  description: string;
  category: MonitorCategory;
};

export const MONITOR_EVENTS: MonitorEvent[] = [
  { event: "Call Ended", group: "Call Lifecycle", description: "Fired on every call end", category: "Technical" },
  {
    event: "Call Ended (Error)",
    group: "Call Lifecycle",
    description: "Fired when a call ends on an error",
    category: "Technical",
  },
  {
    event: "Customer Did Not Answer",
    group: "Call Lifecycle",
    description: "Fired when an outbound call goes unanswered",
    category: "Effectiveness",
  },
  {
    event: "Exceeded Max Duration",
    group: "Call Lifecycle",
    description: "Fired when a call runs past its maximum duration",
    category: "Effectiveness",
  },
  {
    event: "Transfer Completed",
    group: "Call Transfer",
    description:
      "Fired when a transfer settles without an error. Filter on result — busy, no-answer, and unconfirmed outcomes also emit this event.",
    category: "Effectiveness",
  },
  {
    event: "Transfer Failed",
    group: "Call Transfer",
    description: "Fired when a call transfer fails",
    category: "Technical",
  },
  {
    event: "Transfer Cancelled",
    group: "Call Transfer",
    description: "Fired when a transfer is cancelled before it settles",
    category: "Effectiveness",
  },
  {
    event: "Handoff Failed",
    group: "Call Handoff",
    description: "Fired when a handoff to another assistant fails",
    category: "Technical",
  },
  { event: "Hook Failed", group: "Call Hooks", description: "Fired when an assistant hook fails", category: "Technical" },
  {
    event: "Voice Request Failed",
    group: "Voice Requests",
    description: "Fired when a voice TTS request fails",
    category: "Technical",
  },
  {
    event: "Model Request Failed",
    group: "Model Requests",
    description: "Fired when an LLM model request fails",
    category: "Technical",
  },
  {
    event: "Tool Failed",
    group: "Tool Execution",
    description: "Fired when a tool execution fails",
    category: "Technical",
  },
  {
    event: "Transcriber Request Failed",
    group: "Transcriber Requests",
    description: "Fired when a speech-to-text request fails",
    category: "Technical",
  },
  {
    event: "Silence Timeout",
    group: "Call Quality",
    description: "Fired when the caller goes silent past the timeout",
    category: "Effectiveness",
  },
  {
    event: "Negative Sentiment",
    group: "Call Quality",
    description: "Fired when a call is scored as negative sentiment",
    category: "Effectiveness",
  },
  {
    event: "Recording Consent Missing",
    group: "Compliance",
    description: "Fired when a call is recorded without captured consent",
    category: "Compliance",
  },
  {
    event: "Sensitive Data Spoken",
    group: "Compliance",
    description: "Fired when sensitive data is spoken on a call",
    category: "Compliance",
  },
];

export type MonitorStatus = "Active" | "Paused";

export type MonitorSeverity = "Critical" | "Warning" | "Info";

export const MONITOR_SEVERITIES: MonitorSeverity[] = ["Critical", "Warning", "Info"];

export const THRESHOLD_OPERATORS = [
  { value: "gt", label: "> greater than", phrase: "greater than" },
  { value: "gte", label: "≥ greater than or equal", phrase: "greater than or equal" },
  { value: "lt", label: "< less than", phrase: "less than" },
  { value: "lte", label: "≤ less than or equal", phrase: "less than or equal" },
  { value: "eq", label: "= equal to", phrase: "equal to" },
  { value: "neq", label: "≠ not equal to", phrase: "not equal to" },
] as const;

export type ThresholdOperator = (typeof THRESHOLD_OPERATORS)[number]["value"];

export const THRESHOLD_UNITS = [
  { value: "percent", label: "% Percent" },
  { value: "count", label: "# Count" },
] as const;

export type ThresholdUnit = (typeof THRESHOLD_UNITS)[number]["value"];

/** Check cadence; the shortest two are gated behind the Enterprise plan. */
export const CHECK_INTERVALS = [
  { value: "5m", label: "5 minutes", enterprise: true },
  { value: "15m", label: "15 minutes", enterprise: true },
  { value: "30m", label: "30 minutes", enterprise: false },
  { value: "1h", label: "1 hour", enterprise: false },
  { value: "2h", label: "2 hours", enterprise: false },
] as const;

export const LOOKBACK_WINDOWS = ["5m", "15m", "30m", "1h", "2h"] as const;

export type IntervalValue = (typeof CHECK_INTERVALS)[number]["value"];

export function intervalLabel(value: string): string {
  return CHECK_INTERVALS.find((entry) => entry.value === value)?.label ?? value;
}

export type MonitorThreshold = {
  id: string;
  severity: MonitorSeverity;
  operator: ThresholdOperator;
  value: number;
  unit: ThresholdUnit;
  /** How often the trigger is evaluated. */
  interval: IntervalValue;
  /** How far back each evaluation looks. */
  lookback: IntervalValue;
  notify: boolean;
  /** Notifier ids this threshold alerts. */
  notifiers: string[];
};

export type Monitor = {
  id: string;
  /** Monitor name, shown as the summary's headline. */
  name: string;
  description: string;
  /** The events this monitor watches; the first one drives issue derivation. */
  events: string[];
  /** Kept in step with `events[0]` so issue derivation stays single-event. */
  event: string;
  category: MonitorCategory;
  status: MonitorStatus;
  /** Notifier names; empty renders as "No notifiers". */
  notifiers: string[];
  /** `[]` covers every assistant; otherwise a list of assistant ids. */
  assistantIds: string[];
  thresholds: MonitorThreshold[];
  lastTriggeredAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MonitorDraft = Omit<Monitor, "id" | "lastTriggeredAt" | "createdAt" | "updatedAt">;

export function categoryOf(event: string): MonitorCategory {
  return MONITOR_EVENTS.find((entry) => entry.event === event)?.category ?? "Technical";
}

export function eventGroups(): { group: string; events: MonitorEvent[] }[] {
  const groups: { group: string; events: MonitorEvent[] }[] = [];
  for (const entry of MONITOR_EVENTS) {
    const existing = groups.find((group) => group.group === entry.group);
    if (existing) existing.events.push(entry);
    else groups.push({ group: entry.group, events: [entry] });
  }
  return groups;
}

/** The wording the product uses for a monitor's one-line description. */
export function describeEvent(event: string): string {
  return `Monitors when ${event.toLowerCase()} occurs`;
}

export function defaultThreshold(): MonitorThreshold {
  return {
    id: crypto.randomUUID(),
    severity: "Warning",
    operator: "gte",
    value: 1,
    unit: "count",
    interval: "1h",
    lookback: "1h",
    notify: false,
    notifiers: [],
  };
}

/** The sentence each threshold card restates its settings as. */
export function describeThreshold(threshold: MonitorThreshold): string {
  const operator = THRESHOLD_OPERATORS.find((entry) => entry.value === threshold.operator)?.phrase ?? "";
  const amount = threshold.unit === "percent" ? `${threshold.value}%` : `${threshold.value} calls`;
  return `Generate a ${threshold.severity.toLowerCase()}-severity issue if ${amount} are ${operator} the threshold. Check every ${intervalLabel(
    threshold.interval,
  )}, looking back ${intervalLabel(threshold.lookback)}.`;
}

export function emptyMonitorDraft(): MonitorDraft {
  return {
    name: "",
    description: "",
    events: [],
    event: "",
    category: "Technical",
    status: "Active",
    notifiers: [],
    assistantIds: [],
    thresholds: [defaultThreshold()],
  };
}

/** The set the "Enable Default Monitors for free" button turns on. */
export const DEFAULT_MONITOR_EVENTS = [
  "Tool Failed",
  "Call Ended (Error)",
  "Model Request Failed",
  "Voice Request Failed",
  "Transfer Failed",
  "Transcriber Request Failed",
];

export function defaultMonitorDrafts(): MonitorDraft[] {
  return DEFAULT_MONITOR_EVENTS.map((event) => ({
    name: event,
    description: describeEvent(event),
    events: [event],
    event,
    category: categoryOf(event),
    status: "Active" as const,
    notifiers: [],
    assistantIds: [],
    thresholds: [defaultThreshold()],
  }));
}
