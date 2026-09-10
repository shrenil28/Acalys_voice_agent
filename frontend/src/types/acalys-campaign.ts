/**
 * The New Campaign wizard's working state.
 *
 * This is BROWSER form state and nothing else. It is not persisted anywhere, it has no id, and
 * it dies with the tab -- because a Campaign is an immutable, one-shot resource that comes into
 * existence complete, and a saved half-campaign would be a thing the platform has no way to
 * describe. The wizard collects all three steps and creates the Campaign in one request.
 *
 * The durable Campaign resource is `CampaignSummary` in `@/lib/api/campaigns`.
 */

import type { HttpHeader } from "@/features/settings/webhook-fields";
import type { ParsedContactRow } from "@/features/campaigns/campaign-csv";

export type CampaignCaller = "assistant" | "squad";

/** One row of the audience being assembled, from a CSV upload or typed by hand. */
export type CampaignContactDraft = {
  id: string;
  number: string;
  name: string;
  /** Extra CSV columns. Carried through to the contact's own variableValues at create time. */
  variableValues: Record<string, string>;
};

export type CampaignWebhook = {
  serverUrl: string;
  /** Seconds, 1-30 -- the wizard's ceiling is lower than the API's. */
  timeout: number;
  credentialId: string;
  headers: HttpHeader[];
  staticIps: boolean;
  preDialWebhook: boolean;
  serverMessages: boolean;
};

export type CampaignDraft = {
  name: string;
  phoneNumberId: string;
  caller: CampaignCaller;
  /** An assistant id or squad id, depending on `caller`. */
  callerId: string;
  maxConcurrency: number;
  webhook: CampaignWebhook;
  contacts: CampaignContactDraft[];
  /** Column headers seen in the upload, so the review step can say what will be sent. */
  variableHeaders: string[];
  /** "now" creates an immediately-running campaign; "later" uses the window below. */
  scheduleMode: string;
  /** An IANA zone name. Persisted by the API so this window can be shown back faithfully. */
  timezone: string;
  /** `datetime-local` values, interpreted in `timezone` when the campaign is created. */
  startAt: string;
  endAt: string;
};

export function emptyWebhook(): CampaignWebhook {
  return {
    serverUrl: "",
    timeout: 20,
    credentialId: "none",
    headers: [],
    staticIps: false,
    preDialWebhook: false,
    serverMessages: false,
  };
}

/** The browser's own zone, so "Schedule for later" starts somewhere sensible. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function emptyCampaignDraft(maxConcurrency: number): CampaignDraft {
  return {
    name: "",
    phoneNumberId: "",
    caller: "assistant",
    callerId: "",
    maxConcurrency,
    webhook: emptyWebhook(),
    contacts: [],
    variableHeaders: [],
    scheduleMode: "now",
    timezone: browserTimezone(),
    startAt: "",
    endAt: "",
  };
}

/** Step 1 needs a name, a number, and someone to place the calls. */
export function detailsComplete(draft: CampaignDraft): boolean {
  return draft.name.trim() !== "" && draft.phoneNumberId !== "" && draft.callerId !== "";
}

export function contactsFromCsv(rows: ParsedContactRow[]): CampaignContactDraft[] {
  return rows.map((row) => ({
    id: crypto.randomUUID(),
    number: row.number,
    name: row.name ?? "",
    variableValues: row.variableValues,
  }));
}

/**
 * How many days ahead the dashboard lets a campaign be scheduled.
 *
 * A display rule, not a platform limit. The backend accepts any future instant; this keeps the
 * picker honest about what the product supports.
 */
export const MAX_SCHEDULE_DAYS_AHEAD = 7;

/** Exactly what a `datetime-local` input produces. Nothing else is accepted. */
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/**
 * Turn a `datetime-local` value plus an IANA zone into an absolute instant.
 *
 * `datetime-local` has no zone, so `new Date(value)` would silently interpret it in the
 * BROWSER's zone -- which is wrong the moment an operator in London schedules a campaign for
 * a New York calling window. The offset is derived by formatting a candidate instant back into
 * the target zone and measuring the difference, which handles DST correctly because it asks
 * the zone about that specific date rather than assuming a fixed offset.
 *
 * The backend is the authority regardless: it stores the absolute instant this produces, and
 * every eligibility decision compares against the database clock.
 */
export function zonedLocalToIso(localValue: string, timezone: string): string | null {
  // Shape-checked before parsing, because `Date` parsing is lenient enough to turn genuinely
  // malformed input into a real instant rather than NaN -- `new Date("not-a-date:00Z")` yields
  // a date in some engines. A silent wrong instant is far worse here than a refusal: it would
  // schedule a campaign for a time nobody chose.
  if (!LOCAL_DATETIME.test(localValue)) return null;
  const naive = new Date(`${localValue}:00Z`);
  if (Number.isNaN(naive.getTime())) return null;
  try {
    const offsetMs = zoneOffsetMs(naive, timezone);
    return new Date(naive.getTime() - offsetMs).toISOString();
  } catch {
    return null;
  }
}

function zoneOffsetMs(instant: Date, timezone: string): number {
  // `Intl.DateTimeFormat` throws on an unknown zone, which the caller turns into null. Left to
  // throw deliberately rather than defaulting to UTC: silently using a different zone than the
  // operator picked is exactly the bug this function exists to prevent.
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(instant).filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;
  const asUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    // Intl renders midnight as "24" in some locales/engines; normalizing keeps the arithmetic
    // from jumping a day.
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
  );
  return asUtc - instant.getTime();
}

/** The zones the picker offers. A common, readable set rather than all ~600 IANA names. */
export const COMMON_TIMEZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Madrid",
  "Africa/Johannesburg",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];

export function timezoneOptions(current: string): { id: string; label: string }[] {
  // The browser's own zone is included even when it is not on the common list, so an operator
  // is never forced to pick somebody else's.
  const zones = COMMON_TIMEZONES.includes(current) ? COMMON_TIMEZONES : [current, ...COMMON_TIMEZONES];
  return zones.map((zone) => ({ id: zone, label: zone.replace(/_/g, " ") }));
}
