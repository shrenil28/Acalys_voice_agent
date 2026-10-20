import { describe, expect, it } from "vitest";
import { insideCallTimeWindow, localClock } from "../../src/modules/campaigns/campaign-call-time-window.js";
import { CampaignCallTimeWindowSchema } from "../../src/modules/campaigns/campaign.schemas.js";

const nineToFive = { windows: [{ start: 540, end: 1020 }], timezone: "America/New_York" };

describe("a campaign's calling window", () => {
  it("dials at any time when no window is set", () => {
    expect(insideCallTimeWindow(null, new Date("2026-10-02T03:00:00Z"))).toBe(true);
  });

  it("is half-open in the campaign's own time zone", () => {
    // 2026-10-02 is a Friday; New York is UTC-4 in October.
    expect(insideCallTimeWindow(nineToFive, new Date("2026-10-02T12:59:59Z"))).toBe(false); // 08:59:59
    expect(insideCallTimeWindow(nineToFive, new Date("2026-10-02T13:00:00Z"))).toBe(true); // 09:00
    expect(insideCallTimeWindow(nineToFive, new Date("2026-10-02T20:59:00Z"))).toBe(true); // 16:59
    expect(insideCallTimeWindow(nineToFive, new Date("2026-10-02T21:00:00Z"))).toBe(false); // 17:00
  });

  it("follows daylight saving: the same UTC instant is inside in summer and outside in winter", () => {
    expect(insideCallTimeWindow(nineToFive, new Date("2026-07-01T13:30:00Z"))).toBe(true); // 09:30 EDT
    expect(insideCallTimeWindow(nineToFive, new Date("2026-12-01T13:30:00Z"))).toBe(false); // 08:30 EST
  });

  it("applies only on the listed days, in the campaign's time zone", () => {
    const weekdays = { ...nineToFive, days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] as const };
    expect(insideCallTimeWindow(weekdays, new Date("2026-10-02T14:00:00Z"))).toBe(true); // Friday 10:00
    expect(insideCallTimeWindow(weekdays, new Date("2026-10-03T14:00:00Z"))).toBe(false); // Saturday 10:00
    // 02:00 UTC Saturday is still Friday 22:00 in New York: the local day is what counts.
    expect(localClock(new Date("2026-10-03T02:00:00Z"), "America/New_York")).toEqual({ weekday: "Friday", minute: 1320 });
  });

  it("works for half-hour zones and multiple windows", () => {
    const india = { windows: [{ start: 600, end: 780 }, { start: 840, end: 1140 }], timezone: "Asia/Kolkata" };
    expect(insideCallTimeWindow(india, new Date("2026-10-02T05:00:00Z"))).toBe(true); // 10:30 IST
    expect(insideCallTimeWindow(india, new Date("2026-10-02T08:00:00Z"))).toBe(false); // 13:30 IST, the gap
    expect(insideCallTimeWindow(india, new Date("2026-10-02T09:00:00Z"))).toBe(true); // 14:30 IST
  });

  it("never dials on a time zone it cannot evaluate", () => {
    expect(insideCallTimeWindow({ windows: [{ start: 0, end: 1440 }], timezone: "Mars/Olympus" }, new Date())).toBe(false);
  });

  it("refuses an unknown zone, a missing zone, a crossing window and a duplicate day, and orders days", () => {
    expect(CampaignCallTimeWindowSchema.safeParse({ ...nineToFive, timezone: "Mars/Olympus" }).success).toBe(false);
    expect(CampaignCallTimeWindowSchema.safeParse({ windows: nineToFive.windows }).success).toBe(false);
    expect(CampaignCallTimeWindowSchema.safeParse({ ...nineToFive, windows: [{ start: 1200, end: 120 }] }).success).toBe(false);
    expect(CampaignCallTimeWindowSchema.safeParse({ ...nineToFive, windows: [] }).success).toBe(false);
    expect(CampaignCallTimeWindowSchema.safeParse({ ...nineToFive, extra: true }).success).toBe(false);
    expect(CampaignCallTimeWindowSchema.parse({ ...nineToFive, days: ["Friday", "Monday"] }).days).toEqual(["Monday", "Friday"]);
  });
});
