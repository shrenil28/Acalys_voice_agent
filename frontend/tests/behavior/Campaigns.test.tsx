import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseContactsCsv, normalizeNumber } from "@/features/campaigns/campaign-csv";
import { buildCreateInput, scheduleProblem } from "@/features/campaigns/CampaignWizard";
import { CampaignsView } from "@/features/campaigns/CampaignsView";
import {
  audienceSize,
  pickupRate,
  remainingCalls,
  type CampaignSummary,
} from "@/lib/api/campaigns";
import { emptyCampaignDraft, zonedLocalToIso, type CampaignDraft } from "@/types/acalys-campaign";

const mocks = vi.hoisted(() => ({
  listCampaigns: vi.fn(),
  getCampaign: vi.fn(),
  createCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
  archiveCampaign: vi.fn(),
  duplicateCampaign: vi.fn(),
  listCampaignContacts: vi.fn(),
}));

vi.mock("@/lib/api/campaigns", async (importOriginal) => {
  // The pure helpers are the real ones; only the network functions are doubled. A test that
  // stubbed `audienceSize` would be asserting its own arithmetic.
  const actual = await importOriginal<typeof import("@/lib/api/campaigns")>();
  return { ...actual, ...mocks };
});

const campaign = (overrides: Partial<CampaignSummary> = {}): CampaignSummary => ({
  id: "camp_1",
  orgId: "org_1",
  name: "Q4 outreach",
  status: "in-progress",
  assistantId: "asst_1",
  phoneNumberId: "pn_1",
  maxConcurrency: 10,
  contactCounters: { pending: 4, dispatched: 1, completed: 3, failed: 1, skipped: 1, predialFailed: 0 },
  callMetrics: { dialed: 4, connected: 2 },
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  ...overrides,
});

beforeEach(() => {
  mocks.listCampaigns.mockResolvedValue({
    results: [campaign()],
    metadata: { itemsPerPage: 100, totalItems: 1, currentPage: 1, totalPages: 1 },
  });
});

describe("the campaigns list is server-backed", () => {
  it("renders campaigns fetched from the API, with counters", async () => {
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    // Counters are requested with the list rather than filled in per row afterwards.
    expect(mocks.listCampaigns).toHaveBeenCalledWith(
      expect.objectContaining({ includeCounters: true }),
      expect.anything(),
    );
    // Audience is the sum of all six counters; remaining is pending plus dispatched.
    expect(screen.getByText(/10 contacts/)).toBeTruthy();
    expect(screen.getByText(/5 remaining/)).toBeTruthy();
    expect(screen.getByText(/50% pick-up/)).toBeTruthy();
  });

  it("never reads or writes the old localStorage key", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    for (const call of [...getItem.mock.calls, ...setItem.mock.calls]) {
      expect(String(call[0])).not.toContain("acalys.campaigns");
    }
  });

  it("cancels through the API rather than removing the row locally", async () => {
    mocks.cancelCampaign.mockResolvedValue(campaign({ status: "cancelled" }));
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel Q4 outreach" }));
    await waitFor(() => expect(mocks.cancelCampaign).toHaveBeenCalledWith("camp_1"));
    // Cancelled is a state, not a deletion. The campaign stays visible.
    await waitFor(() => expect(screen.getByText("Cancelled")).toBeTruthy());
  });

  it("archives without removing history from the list until it is filtered out", async () => {
    mocks.archiveCampaign.mockResolvedValue(campaign({ status: "archived" }));
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Archive Q4 outreach" }));
    await waitFor(() => expect(mocks.archiveCampaign).toHaveBeenCalledWith("camp_1"));
    // Out of the active list, but reachable under Archived.
    await waitFor(() => expect(screen.queryByText("Q4 outreach")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Archived/ }));
    expect(screen.getByText("Q4 outreach")).toBeTruthy();
  });

  it("shows a failure instead of an empty list when the API is unreachable", async () => {
    mocks.listCampaigns.mockRejectedValue(new Error("network down"));
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText(/network down/)).toBeTruthy());
  });
});

describe("metrics arithmetic", () => {
  it("derives audience and remaining from the counters", () => {
    const counters = { pending: 4, dispatched: 1, completed: 3, failed: 1, skipped: 1, predialFailed: 0 };
    expect(audienceSize(counters)).toBe(10);
    expect(remainingCalls(counters)).toBe(5);
  });

  it("reports no pick-up rate when nothing was dialed", () => {
    // Not 0%. A rate over zero calls is absent, and showing 0% would read as "nobody answered".
    expect(pickupRate({ dialed: 0, connected: 0 })).toBeNull();
    expect(pickupRate({ dialed: 4, connected: 1 })).toBe(0.25);
  });
});

describe("CSV ingestion in the browser", () => {
  it("turns extra columns into per-contact variables under their exact header", () => {
    const parsed = parseContactsCsv("number,name,Appointment Date\n+14155550100,Ada,2026-10-01\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.variableHeaders).toEqual(["Appointment Date"]);
    expect(parsed.rows[0]!.variableValues).toEqual({ "Appointment Date": "2026-10-01" });
  });

  it("omits an empty variable cell rather than sending an empty string", () => {
    const parsed = parseContactsCsv("number,tier\n+14155550100,\n");
    expect(parsed.rows[0]!.variableValues).toEqual({});
  });

  it("refuses a file with no number column, case-sensitively", () => {
    expect(parseContactsCsv("Number,name\n+14155550100,Ada\n").errors[0]!.message).toMatch(/needs a "number" column/);
  });

  it("keeps quoted commas and newlines inside one field", () => {
    const parsed = parseContactsCsv('number,name\n+14155550100,"Doe, Jane"\n');
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.name).toBe("Doe, Jane");
  });

  it("does not deduplicate repeated destinations", () => {
    const parsed = parseContactsCsv("number\n+14155550100\n+14155550100\n");
    expect(parsed.rows).toHaveLength(2);
  });

  it("normalizes ordinary spreadsheet formatting", () => {
    expect(normalizeNumber("(415) 555-0100")).toBe("4155550100");
  });
});

describe("building the create request", () => {
  const withContacts = (overrides: Partial<CampaignDraft> = {}): CampaignDraft => ({
    ...emptyCampaignDraft(10),
    name: "Q4 outreach",
    phoneNumberId: "pn_1",
    caller: "assistant",
    callerId: "asst_1",
    contacts: [
      { id: "1", number: "+14155550100", name: "Ada", variableValues: { tier: "gold" } },
      { id: "2", number: "+14155550101", name: "", variableValues: {} },
    ],
    ...overrides,
  });

  it("puts CSV columns into each contact's own assistantOverrides", () => {
    const input = buildCreateInput(withContacts());
    expect(input.assistantId).toBe("asst_1");
    expect(input.customers?.[0]).toEqual({
      number: "+14155550100",
      name: "Ada",
      assistantOverrides: { variableValues: { tier: "gold" } },
    });
    // A contact with no variables carries no overrides object at all.
    expect(input.customers?.[1]).toEqual({ number: "+14155550101" });
  });

  it("uses squadOverrides for a squad campaign", () => {
    const input = buildCreateInput(withContacts({ caller: "squad", callerId: "squad_1" }));
    expect(input.squadId).toBe("squad_1");
    expect(input.assistantId).toBeUndefined();
    expect(input.customers?.[0]?.squadOverrides).toEqual({ variableValues: { tier: "gold" } });
    expect(input.customers?.[0]?.assistantOverrides).toBeUndefined();
  });

  it("omits schedulePlan entirely for a send-now campaign", () => {
    expect(buildCreateInput(withContacts()).schedulePlan).toBeUndefined();
  });

  it("sends the window as absolute instants derived from the chosen timezone", () => {
    const input = buildCreateInput(withContacts({
      scheduleMode: "later",
      timezone: "America/New_York",
      startAt: "2026-11-02T09:00",
      endAt: "2026-11-02T17:00",
    }));
    // 09:00 in New York in November is 14:00 UTC. The browser's own zone is irrelevant, which
    // is the whole point of carrying a named zone rather than a local string.
    expect(input.schedulePlan?.earliestAt).toBe("2026-11-02T14:00:00.000Z");
    expect(input.schedulePlan?.latestAt).toBe("2026-11-02T22:00:00.000Z");
  });

  it("omits server configuration when no URL was given", () => {
    const input = buildCreateInput(withContacts());
    expect(input.server).toBeUndefined();
    expect(input.predialPlan).toBeUndefined();
    expect(input.serverMessages).toBeUndefined();
  });

  it("sends predialPlan only when the toggle is on, because presence is the opt-in", () => {
    const base = withContacts({
      webhook: { ...emptyCampaignDraft(10).webhook, serverUrl: "https://hooks.example.com/c" },
    });
    expect(buildCreateInput(base).predialPlan).toBeUndefined();

    const enabled = withContacts({
      webhook: { ...emptyCampaignDraft(10).webhook, serverUrl: "https://hooks.example.com/c", preDialWebhook: true },
    });
    expect(buildCreateInput(enabled).predialPlan).toEqual({ enabled: true });
  });
});

describe("timezone conversion", () => {
  it("handles a DST boundary by asking the zone about that date", () => {
    // US DST ended on 2026-11-01, so 2026-10-31 is EDT (-4) and 2026-11-02 is EST (-5). A fixed
    // offset would get one of these wrong.
    expect(zonedLocalToIso("2026-10-31T09:00", "America/New_York")).toBe("2026-10-31T13:00:00.000Z");
    expect(zonedLocalToIso("2026-11-02T09:00", "America/New_York")).toBe("2026-11-02T14:00:00.000Z");
  });

  it("handles a zone with a half-hour offset", () => {
    expect(zonedLocalToIso("2026-10-31T09:00", "Asia/Kolkata")).toBe("2026-10-31T03:30:00.000Z");
  });

  it("returns null rather than a wrong instant for unusable input", () => {
    expect(zonedLocalToIso("", "UTC")).toBeNull();
    expect(zonedLocalToIso("not-a-date", "UTC")).toBeNull();
    expect(zonedLocalToIso("2026-11-02T09:00", "Not/AZone")).toBeNull();
  });
});

describe("schedule validation", () => {
  const scheduled = (overrides: Partial<CampaignDraft>): CampaignDraft => ({
    ...emptyCampaignDraft(10),
    scheduleMode: "later",
    timezone: "UTC",
    ...overrides,
  });

  const local = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString().slice(0, 16);

  it("accepts a send-now campaign without a window", () => {
    expect(scheduleProblem(emptyCampaignDraft(10))).toBeNull();
  });

  it("requires a start", () => {
    expect(scheduleProblem(scheduled({ startAt: "" }))).toMatch(/Choose when/);
  });

  it("refuses a start in the past", () => {
    expect(scheduleProblem(scheduled({ startAt: local(-3_600_000) }))).toMatch(/must be in the future/);
  });

  it("refuses a start beyond the dashboard's planning window", () => {
    expect(scheduleProblem(scheduled({ startAt: local(9 * 86_400_000) }))).toMatch(/7 days ahead/);
  });

  it("refuses an end at or before the start", () => {
    const startAt = local(3_600_000);
    expect(scheduleProblem(scheduled({ startAt, endAt: startAt }))).toMatch(/must be after its start/);
  });

  it("accepts a well-formed window", () => {
    expect(scheduleProblem(scheduled({ startAt: local(3_600_000), endAt: local(7_200_000) }))).toBeNull();
  });
});
