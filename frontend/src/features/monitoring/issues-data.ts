/**
 * Issues are what monitors produce.
 *
 * Each active monitor whose event actually occurred becomes an open issue, with
 * its counts, ages and frequency read off the same `CallRecord[]` the Metrics tab
 * charts — so an issue can be traced to the exact calls behind it rather than
 * being a decorative row.
 */

import { shortenId, uuidFrom } from "@/lib/seeded-random";
import { getCallRecords } from "../metrics/metrics-data";
import { DATASET_END } from "../metrics/metrics-data";
import type { Monitor, MonitorCategory } from "@/types/acalys-monitor";
import { EVENT_REASONS } from "./monitor-metrics";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type IssueSeverity = "Critical" | "Warning" | "Info";

export type IssueStatus = "New" | "Acknowledged" | "Resolved";

/** Which family a category belongs to on the overview card. */
export const ISSUE_CATEGORIES: MonitorCategory[] = ["Infrastructure", "Effectiveness", "Technical", "Compliance"];

/** A call this issue was raised from, addressed the way the Logs table shows it. */
export type ImpactedCall = { id: string; shortId: string; startedAt: string };

/** One bar of the frequency chart, with the time it covers. */
export type FrequencyBucket = { at: number; count: number };

export type Issue = {
  id: string;
  monitorId: string;
  /** Event name, shown as the summary. */
  summary: string;
  category: MonitorCategory;
  severity: IssueSeverity;
  status: IssueStatus;
  firstSeen: string;
  lastSeen: string;
  callsImpacted: number;
  /** Total calls in the same window, for the "/N (x%)" suffix. */
  callsInWindow: number;
  /** Bucket counts over the frequency window, oldest first. */
  frequency: number[];
  /** The same counts with their bucket times, for the detail chart. */
  buckets: FrequencyBucket[];
  /** Share of the calls the monitor evaluated that it flagged, 0–1. */
  impactRate: number;
  /** The calls behind the count, newest first. */
  calls: ImpactedCall[];
  windowStart: number;
  windowEnd: number;
};

/** Technical failures page someone; quality issues are warnings. */
function severityFor(category: MonitorCategory): IssueSeverity {
  if (category === "Technical") return "Critical";
  if (category === "Compliance") return "Critical";
  return "Warning";
}

export type FrequencyWindow = "24h" | "7d";

/** 24 hourly bars for a day, 7 daily bars for a week. */
function bucketPlan(window: FrequencyWindow): { size: number; count: number } {
  return window === "24h" ? { size: HOUR, count: 24 } : { size: DAY, count: 7 };
}

/** Buckets the matching calls into the window's bars, oldest first. */
function bucketsOf(times: number[], window: FrequencyWindow, now: number): FrequencyBucket[] {
  const { size, count } = bucketPlan(window);
  // Bars are anchored to the end of the window so the newest one ends at `now`.
  const start = now - count * size;
  const buckets: FrequencyBucket[] = Array.from({ length: count }, (_, index) => ({
    at: start + index * size,
    count: 0,
  }));
  for (const at of times) {
    const index = Math.floor((at - start) / size);
    if (index >= 0 && index < count) buckets[index].count += 1;
  }
  return buckets;
}

/**
 * Open issues for the given monitors. Only active monitors raise issues, which is
 * why pausing one clears its row.
 */
export function buildIssues(monitors: Monitor[], window: FrequencyWindow = "24h"): Issue[] {
  const calls = getCallRecords();
  // The dataset's "now" — the same anchor the metrics ranges use.
  const now = DATASET_END;
  const { size, count } = bucketPlan(window);
  const windowStart = now - count * size;

  const callsInWindow = calls.filter((call) => Date.parse(call.startedAt) >= windowStart).length;

  return monitors
    .filter((monitor) => monitor.status === "Active")
    .map((monitor): Issue | null => {
      const reasons = EVENT_REASONS[monitor.event] ?? [];
      const evaluated = calls.filter((call) => {
        if (monitor.assistantIds.length > 0 && !monitor.assistantIds.includes(call.assistantId)) return false;
        return Date.parse(call.startedAt) >= windowStart;
      });
      const matching = evaluated.filter((call) => reasons.includes(call.endedReason));

      if (matching.length === 0) return null;

      const times = matching.map((call) => Date.parse(call.startedAt));
      const buckets = bucketsOf(times, window, now);

      return {
        id: `${monitor.id}:${monitor.event}`,
        monitorId: monitor.id,
        summary: monitor.name,
        category: monitor.category,
        severity: severityFor(monitor.category),
        status: "New",
        firstSeen: new Date(Math.min(...times)).toISOString(),
        lastSeen: new Date(Math.max(...times)).toISOString(),
        callsImpacted: matching.length,
        callsInWindow,
        frequency: buckets.map((bucket) => bucket.count),
        buckets,
        impactRate: evaluated.length === 0 ? 0 : matching.length / evaluated.length,
        calls: matching
          .map((call) => {
            const id = uuidFrom(call.id);
            return { id, shortId: shortenId(id), startedAt: call.startedAt };
          })
          .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)),
        windowStart,
        windowEnd: now,
      };
    })
    .filter((issue): issue is Issue => issue !== null)
    .sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
}

/** The one issue a monitor is raising, or null when it is quiet. */
export function findIssue(
  monitors: Monitor[],
  monitorId: string,
  window: FrequencyWindow = "24h",
): Issue | null {
  return buildIssues(monitors, window).find((issue) => issue.monitorId === monitorId) ?? null;
}

/** `~16h ago`, `~3d ago` — the Last Seen and Age columns. */
export function formatAge(isoString: string, suffix = ""): string {
  const hours = Math.max(0, Math.round((DATASET_END - Date.parse(isoString)) / HOUR));
  if (hours < 1) return `just now${suffix}`;
  if (hours < 48) return `~${hours}h${suffix}`;
  return `~${Math.round(hours / 24)}d${suffix}`;
}

/** `17 hours, 23min` — the Open For / Age readouts on the detail page. */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}min`;
  if (hours < 48) return `${hours} hours, ${rest}min`;
  return `${Math.floor(hours / 24)} days, ${hours % 24} hours`;
}

/** `17 Hrs, 25 Min` — the MTTR readout on the overview card. */
export function formatMttr(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} Min`;
  return `${hours} Hrs, ${minutes % 60} Min`;
}

/** `Aug 17, 2026 3:36 AM` — timestamps in the detail rail. */
export function formatStamp(isoString: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = new Date(isoString);
  const hours = d.getUTCHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${hour12}:${d
    .getUTCMinutes()
    .toString()
    .padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

/** `Aug 17, 03:00 UTC` — the frequency chart's axis and tooltip. */
export function formatBucket(at: number, window: FrequencyWindow): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = new Date(at);
  const day = `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
  if (window === "7d") return day;
  return `${day}, ${d.getUTCHours().toString().padStart(2, "0")}:00 UTC`;
}

export type IssueTotals = {
  critical: number;
  warning: number;
  byCategory: Record<MonitorCategory, number>;
  callsImpacted: number;
  callsInWindow: number;
};

export function totalsFor(issues: Issue[]): IssueTotals {
  const byCategory = { Infrastructure: 0, Effectiveness: 0, Technical: 0, Compliance: 0 } satisfies Record<
    MonitorCategory,
    number
  >;
  for (const issue of issues) byCategory[issue.category] += 1;

  return {
    critical: issues.filter((issue) => issue.severity === "Critical").length,
    warning: issues.filter((issue) => issue.severity === "Warning").length,
    byCategory,
    callsImpacted: issues.reduce((sum, issue) => sum + issue.callsImpacted, 0),
    callsInWindow: issues[0]?.callsInWindow ?? 0,
  };
}
