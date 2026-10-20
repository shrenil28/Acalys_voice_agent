import type { CampaignCallTimeWindow, CampaignWeekday } from "@/lib/api/campaigns";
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
  /**
   * Daily calling hours, in `timezone`. Off means the campaign dials at any time. `start` and
   * `end` are `HH:MM`. A copied campaign whose window has several ranges keeps them in `raw`
   * until the operator edits the hours here.
   */
  callHours: {
    enabled: boolean;
    start: string;
    end: string;
    days: CampaignWeekday[];
    raw?: CampaignCallTimeWindow;
  };
  /**
   * The campaign this one is a copy of, when the wizard was opened from Duplicate. Sent as
   * lineage only; the draft itself still describes the whole campaign.
   */
  duplicatedFromCampaignId?: string;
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
    callHours: { enabled: false, start: "09:00", end: "17:00", days: [...WEEKDAYS.slice(0, 5)] },
  };
}

export const WEEKDAYS: readonly CampaignWeekday[] = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** `HH:MM` for minutes since midnight; 1440 (the end of the day) reads as 24:00. */
export function minutesToClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Minutes since midnight for `HH:MM` (24:00 allowed as an end), or null. */
export function clockToMinutes(clock: string): number | null {
  const match = /^([01][0-9]|2[0-4]):([0-5][0-9])$/.exec(clock);
  if (!match) return null;
  const minutes = (Number(match[1]) * 60) + Number(match[2]);
  return minutes <= 1440 ? minutes : null;
}

/**
 * Rebuild a wizard draft from a campaign the operator asked to duplicate.
 *
 * A duplicate is a NEW campaign that happens to start from an old one's settings, so this
 * fills the form and stops. Nothing is created until Launch is pressed, which is the point:
 * the usual reason to copy a campaign is to change something in it, and that is exactly when
 * a one-click launch would be worst.
 *
 * Three things are deliberately NOT carried over:
 *
 *   the schedule   An absolute instant chosen for last week's campaign has passed. Inheriting
 *                  it would either be refused as a past window or produce a campaign whose
 *                  dispatch deadline expired before it began, so the copy starts at "now" and
 *                  the operator re-picks a window if they want one.
 *   outcomes       Statuses, call ids, dispatch times and ended reasons belong to the calls
 *                  that already happened. The copy has made none.
 *   header VALUES  They are write-only and a read never echoes one. The NAMES come back so
 *                  the operator can see what was configured, and the wizard will not launch
 *                  until each is given a value or removed -- the API drops an empty header,
 *                  so launching anyway would ship a webhook quietly missing its credential.
 */
export function draftFromCampaign(
  source: {
    id: string;
    name: string;
    assistantId?: string;
    squadId?: string;
    phoneNumberId?: string;
    maxConcurrency?: number;
    server?: { url?: string; timeoutSeconds?: number; credentialId?: string; staticIpAddressesEnabled?: boolean; headers?: Record<string, string> };
    serverMessages?: string[];
    predialPlan?: { enabled?: boolean };
    callTimeWindow?: CampaignCallTimeWindow;
  },
  contacts: Array<{ number: string; name?: string; variableValues?: Record<string, string> }>,
  fallbackConcurrency: number,
): CampaignDraft {
  const base = emptyCampaignDraft(fallbackConcurrency);
  const squad = Boolean(source.squadId);
  const rebuilt = contacts.map((contact) => ({
    // A fresh browser-local id. The source contact's id belongs to a row that already exists
    // and already has an outcome; reusing it would let the two be confused for one another.
    id: crypto.randomUUID(),
    number: contact.number,
    name: contact.name ?? "",
    variableValues: { ...(contact.variableValues ?? {}) },
  }));

  // Every column any contact carries, so the review step can say what will be sent even when
  // only some rows populate a given variable.
  const headers = [...new Set(rebuilt.flatMap((contact) => Object.keys(contact.variableValues)))];

  return {
    ...base,
    name: `${source.name} (copy)`,
    phoneNumberId: source.phoneNumberId ?? "",
    caller: squad ? "squad" : "assistant",
    callerId: (squad ? source.squadId : source.assistantId) ?? "",
    maxConcurrency: source.maxConcurrency ?? fallbackConcurrency,
    webhook: {
      serverUrl: source.server?.url ?? "",
      timeout: source.server?.timeoutSeconds ?? base.webhook.timeout,
      credentialId: source.server?.credentialId ?? "none",
      // Names only. The value is blank because a read never echoes one, and the editor shows
      // the name so the operator knows which secret to retype.
      headers: Object.keys(source.server?.headers ?? {}).map((key) => ({
        id: crypto.randomUUID(), key, value: "",
      })),
      staticIps: source.server?.staticIpAddressesEnabled ?? false,
      preDialWebhook: source.predialPlan?.enabled === true,
      serverMessages: (source.serverMessages?.length ?? 0) > 0,
    },
    contacts: rebuilt,
    variableHeaders: headers,
    // Unlike the schedule, the calling hours recur, so the copy keeps them (as the API does).
    ...(source.callTimeWindow
      ? {
          timezone: source.callTimeWindow.timezone,
          callHours: {
            enabled: true,
            start: minutesToClock(source.callTimeWindow.windows[0]!.start),
            end: minutesToClock(source.callTimeWindow.windows[0]!.end),
            days: source.callTimeWindow.days ?? [...WEEKDAYS],
            ...(source.callTimeWindow.windows.length > 1 ? { raw: source.callTimeWindow } : {}),
          },
        }
      : {}),
    duplicatedFromCampaignId: source.id,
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
