/**
 * When a Campaign may dial, in its own time zone (T7 slice 3b).
 *
 * The shape is Retell's batch-call `call_time_window` (owner decision: exact parity with Vapi and
 * Retell): half-open windows in minutes since local midnight, one IANA time zone per campaign, and
 * optional weekdays. Evaluated against the DATABASE's clock by the dispatcher, so a worker whose
 * clock drifted cannot dial outside it.
 *
 * This is the customer's schedule, not a compliance control. Acalys does not know each callee's
 * time zone, and neither Vapi nor Retell enforces calling-hour law; the customer remains
 * responsible for it (docs/TELEPHONY_EMERGENCY_AND_REGULATED_NUMBERS.md).
 */

export const CAMPAIGN_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export type CampaignWeekday = typeof CAMPAIGN_WEEKDAYS[number];

export type CampaignCallTimeWindow = {
  readonly windows: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly timezone: string;
  readonly days?: readonly CampaignWeekday[] | undefined;
};

/** Whether the runtime knows this IANA zone. A zone it cannot evaluate must be refused when saved. */
export function isKnownTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The weekday and minute of the day that `instant` is in `timezone`. */
export function localClock(instant: Date, timezone: string): { weekday: CampaignWeekday; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(instant);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const hour = Number(part("hour")) % 24;
  return { weekday: part("weekday") as CampaignWeekday, minute: (hour * 60) + Number(part("minute")) };
}

/**
 * Whether a campaign may dial at `instant`. No window means any time. An unevaluable zone means
 * never: the API refuses one, so it can only come from a runtime that lost it, and dialling on a
 * guess is the wrong way to fail.
 */
export function insideCallTimeWindow(window: CampaignCallTimeWindow | null | undefined, instant: Date): boolean {
  if (!window) return true;
  if (!isKnownTimeZone(window.timezone)) return false;
  const clock = localClock(instant, window.timezone);
  if (window.days && window.days.length > 0 && !window.days.includes(clock.weekday)) return false;
  return window.windows.some((range) => clock.minute >= range.start && clock.minute < range.end);
}
