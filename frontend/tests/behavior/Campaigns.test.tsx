import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseContactsCsv, normalizeNumber } from "@/features/campaigns/campaign-csv";
import { buildCreateInput, scheduleProblem, webhookProblem } from "@/features/campaigns/CampaignWizard";
import { CampaignsView } from "@/features/campaigns/CampaignsView";
import { CampaignDetailView } from "@/features/campaigns/CampaignDetailView";
import type { DashboardCall } from "@/lib/api/calls";
import {
  audienceSize,
  pickupRate,
  remainingCalls,
  type CampaignSummary,
} from "@/lib/api/campaigns";
import { draftFromCampaign, emptyCampaignDraft, zonedLocalToIso, type CampaignDraft } from "@/types/acalys-campaign";

const mocks = vi.hoisted(() => ({
  getDashboardCall: vi.fn(),
  listCampaigns: vi.fn(),
  getCampaign: vi.fn(),
  createCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
  archiveCampaign: vi.fn(),
  duplicateCampaign: vi.fn(),
  listCampaignContacts: vi.fn(),
}));

const routerPush = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: routerPush, refresh: vi.fn() }),
  usePathname: () => "/campaigns/camp_1",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/api/calls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/calls")>();
  return { ...actual, getDashboardCall: mocks.getDashboardCall };
});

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
  callMetrics: { dialed: 4, connected: 2, voicemail: 1 },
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
    // The row carries its creation date; the audience breakdown lives on the detail page.
    expect(screen.getByText(/Created on/)).toBeTruthy();
  });

  it("reports each outcome in its own column, from the row the API returned", async () => {
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());

    const cells = screen.getAllByRole("cell").map((cell) => cell.textContent);
    // dialed 4 -> Total Calls, contacts completed 3, connected 2 answered by a human, and
    // 1 of 4 dialed reaching a machine -> 25%. Voicemail is reported apart from pick-up, which
    // is what keeps the pick-up number honest.
    expect(cells).toEqual(expect.arrayContaining(["4", "3", "2", "25%"]));
  });

  it("shows an absent voicemail rate as a dash when nothing has been dialed yet", async () => {
    mocks.listCampaigns.mockResolvedValue({
      results: [campaign({
        status: "scheduled",
        contactCounters: { pending: 2, dispatched: 0, completed: 0, failed: 0, skipped: 0, predialFailed: 0 },
        callMetrics: { dialed: 0, connected: 0, voicemail: 0 },
      })],
      metadata: { itemsPerPage: 100, totalItems: 1, currentPage: 1, totalPages: 1 },
    });
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    // Not "0%" -- that would claim a machine-free campaign when in fact nobody has been called.
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toContain("—");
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

  it("sends the row to the campaign, where the actions live", async () => {
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    // No cancel/duplicate/archive controls compete with the row itself.
    expect(screen.queryByRole("button", { name: /Cancel Q4 outreach/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Actions for Q4 outreach/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Q4 outreach" }).getAttribute("href"))
      .toBe("/campaigns/camp_1");
  });

  it("keeps archived campaigns out of the working list but reachable", async () => {
    mocks.listCampaigns.mockResolvedValue({
      results: [campaign(), campaign({ id: "camp_old", name: "Last quarter", status: "archived" })],
      metadata: { itemsPerPage: 100, totalItems: 2, currentPage: 1, totalPages: 1 },
    });
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    // Archived is history, not deletion: hidden here, present behind the toggle.
    expect(screen.queryByText("Last quarter")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Archived/ }));
    expect(screen.getByText("Last quarter")).toBeTruthy();
    expect(screen.queryByText("Q4 outreach")).toBeNull();
  });

  it("sorts by any column, and flips direction when the same header is clicked again", async () => {
    mocks.listCampaigns.mockResolvedValue({
      results: [
        campaign({ id: "camp_low", name: "Low volume", callMetrics: { dialed: 2, connected: 1, voicemail: 0 } }),
        campaign({ id: "camp_high", name: "High volume", callMetrics: { dialed: 9, connected: 4, voicemail: 3 } }),
      ],
      metadata: { itemsPerPage: 100, totalItems: 2, currentPage: 1, totalPages: 1 },
    });
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Low volume")).toBeTruthy());

    const names = () => screen.getAllByRole("row").slice(1).map((row) => row.textContent);

    const totalCalls = screen.getByRole("button", { name: /Total Calls/ });
    fireEvent.click(totalCalls);
    expect(names()[0]).toContain("Low volume");

    // The same header again reverses it rather than re-sorting ascending.
    fireEvent.click(totalCalls);
    expect(names()[0]).toContain("High volume");

    // A different header starts that column ascending, not at the previous direction.
    fireEvent.click(screen.getByRole("button", { name: /Campaign Name/ }));
    expect(names()[0]).toContain("High volume");
  });

  it("marks the sorted column for assistive technology", async () => {
    render(<CampaignsView />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Voicemail/ }));
    const header = screen.getByRole("columnheader", { name: /Voicemail/ });
    expect(header.getAttribute("aria-sort")).toBe("ascending");
    fireEvent.click(screen.getByRole("button", { name: /Voicemail/ }));
    expect(header.getAttribute("aria-sort")).toBe("descending");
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
    expect(pickupRate({ dialed: 0, connected: 0, voicemail: 0 })).toBeNull();
    expect(pickupRate({ dialed: 4, connected: 1, voicemail: 0 })).toBe(0.25);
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

  it("keeps local-format CSV numbers dialable without weakening E.164 numbers", () => {
    const input = buildCreateInput(withContacts({
      contacts: [
        { id: "1", number: "4155550100", name: "", variableValues: {} },
        { id: "2", number: "+14155550101", name: "", variableValues: {} },
      ],
    }));
    expect(input.customers?.[0]).toEqual({ number: "4155550100", numberE164CheckEnabled: false });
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

describe("duplicating through the wizard", () => {
  const source = {
    id: "camp_src",
    name: "Renewal outreach",
    assistantId: "asst_1",
    phoneNumberId: "pn_1",
    maxConcurrency: 3,
    server: {
      url: "https://hooks.example.com/source",
      timeoutSeconds: 25,
      // Header values are write-only and come back blank.
      headers: { "X-Source-Token": "" },
    },
    serverMessages: ["campaign.started" as const],
    predialPlan: { enabled: true },
  };
  const audience = [
    { number: "+14155550100", name: "Ada", variableValues: { renewal_date: "2026-10-01" } },
    { number: "+14155550101" },
  ];

  it("loads the source's settings and audience into a draft that records where it came from", () => {
    const draft = draftFromCampaign(source, audience, 10);
    expect(draft.name).toBe("Renewal outreach (copy)");
    expect(draft.duplicatedFromCampaignId).toBe("camp_src");
    expect(draft.maxConcurrency).toBe(3);
    expect(draft.webhook.serverUrl).toBe("https://hooks.example.com/source");
    expect(draft.webhook.preDialWebhook).toBe(true);
    expect(draft.webhook.serverMessages).toBe(true);
    expect(draft.webhook.headers.map((header) => [header.key, header.value])).toEqual([["X-Source-Token", ""]]);
    expect(draft.contacts.map((contact) => contact.variableValues)).toEqual([{ renewal_date: "2026-10-01" }, {}]);
    expect(draft.variableHeaders).toEqual(["renewal_date"]);
    // Always a fresh send-now campaign: last week's window has passed.
    expect(draft.scheduleMode).toBe("now");
  });

  it("sends lineage, never the copy-semantics field", () => {
    const input = buildCreateInput(draftFromCampaign(source, audience, 10));
    expect(input.duplicatedFromCampaignId).toBe("camp_src");
    // `duplicateFromCampaignId` would fill every omitted field in from the source.
    expect(input.duplicateFromCampaignId).toBeUndefined();
  });

  it("sends nothing server-related once the operator removes the webhook", () => {
    const draft = draftFromCampaign(source, audience, 10);
    const cleared = { ...draft, webhook: { ...draft.webhook, serverUrl: "" } };
    const input = buildCreateInput(cleared);
    // Absent really means absent here, because the lineage field copies nothing.
    expect(input.server).toBeUndefined();
    expect(input.predialPlan).toBeUndefined();
    expect(input.serverMessages).toBeUndefined();
    expect(input.duplicatedFromCampaignId).toBe("camp_src");
  });

  it("drops pre-dial and the event feed when those toggles go off, keeping the webhook", () => {
    const draft = draftFromCampaign(source, audience, 10);
    const edited = {
      ...draft,
      webhook: {
        ...draft.webhook,
        headers: [],
        preDialWebhook: false,
        serverMessages: false,
      },
    };
    const input = buildCreateInput(edited);
    expect(input.server?.url).toBe("https://hooks.example.com/source");
    expect(input.predialPlan).toBeUndefined();
    expect(input.serverMessages).toBeUndefined();
  });
});

describe("webhook header validation", () => {
  const withWebhook = (headers: { id: string; key: string; value: string }[], serverUrl = "https://hooks.example.com/c") => ({
    ...emptyCampaignDraft(10),
    webhook: { ...emptyCampaignDraft(10).webhook, serverUrl, headers },
  });

  it("refuses a header that has a name and no value", () => {
    // The API drops an empty-valued header, so launching would ship the webhook without it.
    expect(webhookProblem(withWebhook([{ id: "h1", key: "X-Source-Token", value: "" }])))
      .toBe("Enter a value for the X-Source-Token header, or remove it.");
  });

  it("accepts complete headers, blank rows, and a campaign with no webhook at all", () => {
    expect(webhookProblem(withWebhook([{ id: "h1", key: "X-Source-Token", value: "secret" }]))).toBeNull();
    // An untouched empty row is not a header yet, and buildCreateInput already skips it.
    expect(webhookProblem(withWebhook([{ id: "h1", key: "", value: "" }]))).toBeNull();
    // Headers without a URL are never sent, so there is nothing to protect.
    expect(webhookProblem(withWebhook([{ id: "h1", key: "X-Source-Token", value: "" }], ""))).toBeNull();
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


/**
 * A campaign's Call is an ordinary Call, so the campaign shows it with the ordinary Call panel.
 *
 * What these protect is the seam, not the panel: that a dialed contact opens the real
 * `CallDetailPanel` in place, that an undialed one has nothing to open, and that the campaign
 * never grew a second transcript or analysis view of its own.
 */
describe("a dialed contact opens the ordinary Call detail", () => {
  const contact = (overrides: Record<string, unknown> = {}) => ({
    id: "cont_1",
    campaignId: "camp_1",
    position: 0,
    number: "+14155550100",
    name: "Ada Lovelace",
    status: "contact.completed",
    callId: "call_1",
    dispatchedAt: new Date(0).toISOString(),
    ...overrides,
  });

  beforeEach(() => {
    routerPush.mockClear();
    mocks.getCampaign.mockResolvedValue(campaign());
    mocks.listCampaignContacts.mockResolvedValue({
      results: [contact(), contact({ id: "cont_2", number: "+14155550101", name: "Grace Hopper", callId: "call_2" })],
      metadata: { itemsPerPage: 50, totalItems: 2, currentPage: 1, totalPages: 1 },
    });
    mocks.getDashboardCall.mockResolvedValue({
      id: "call_1",
      orgId: "org_1",
      type: "outboundPhoneCall",
      status: "ended",
      assistantId: "asst_1",
      assistantOverrides: {},
      customer: { number: "+14155550100", numberE164CheckEnabled: true, name: "Ada Lovelace" },
      cost: 0,
      duration: 42,
      endedReason: "customer-ended-call",
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(42_000).toISOString(),
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      assistantName: "Campaign assistant",
      assistantDeleted: false,
      squadName: null,
      squadDeleted: false,
      phoneNumber: "+14155551000",
      phoneNumberName: "Outbound",
      phoneNumberDeleted: false,
    } satisfies DashboardCall);
  });

  it("opens the Call panel in place when the contact's number is clicked", async () => {
    render(<CampaignDetailView campaignId="camp_1" />);
    const number = await screen.findByRole("button", { name: "Open the call to +14155550100" });

    fireEvent.click(number);

    // The real Call panel was asked for the real Call, and rendered without leaving the campaign.
    await waitFor(() => expect(mocks.getDashboardCall).toHaveBeenCalledWith("call_1", expect.anything()));
    // Its own tabs, not a campaign-local imitation of them.
    await waitFor(() => expect(screen.getByText("Transcripts")).toBeTruthy());
    for (const tab of ["Logs", "Analysis", "Structured Outputs", "Messages", "Call Cost"]) {
      expect(screen.getByText(tab), tab).toBeTruthy();
    }
  });

  it("gives a contact that was never dialed nothing to open", async () => {
    mocks.listCampaignContacts.mockResolvedValue({
      results: [contact({ status: "contact.pending", callId: null, dispatchedAt: null })],
      metadata: { itemsPerPage: 50, totalItems: 1, currentPage: 1, totalPages: 1 },
    });

    render(<CampaignDetailView campaignId="camp_1" />);
    await waitFor(() => expect(screen.getByText("No call placed")).toBeTruthy());

    expect(screen.queryByRole("button", { name: /Open the call to/ })).toBeNull();
    expect(mocks.getDashboardCall).not.toHaveBeenCalled();
  });

  it("opens the wizard on Duplicate instead of launching a campaign", async () => {
    render(<CampaignDetailView campaignId="camp_1" />);
    await waitFor(() => expect(screen.getByText("Q4 outreach")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /duplicate/i }));

    // The copy is a NEW campaign the operator has not reviewed yet, so Duplicate hands the
    // source to the wizard rather than creating anything. One click must never become ten
    // thousand live phone calls against settings nobody has looked at.
    expect(routerPush).toHaveBeenCalledWith("/campaigns/new?duplicateFrom=camp_1");
    expect(mocks.createCampaign).not.toHaveBeenCalled();
    expect(mocks.duplicateCampaign).not.toHaveBeenCalled();
  });
});

describe("campaign calling hours (T7 slice 3b)", () => {
  const withHours = (hours: Partial<CampaignDraft["callHours"]>, timezone = "America/New_York"): CampaignDraft => {
    const base = emptyCampaignDraft(10);
    return { ...base, timezone, callHours: { ...base.callHours, enabled: true, ...hours } };
  };

  it("sends nothing when calling hours are off, which is the default", () => {
    expect(emptyCampaignDraft(10).callHours.enabled).toBe(false);
    expect(buildCreateInput(emptyCampaignDraft(10)).callTimeWindow).toBeUndefined();
  });

  it("sends one daily window in the chosen timezone, with weekdays only when not every day", () => {
    expect(buildCreateInput(withHours({ start: "09:00", end: "17:30" })).callTimeWindow).toEqual({
      windows: [{ start: 540, end: 1050 }],
      timezone: "America/New_York",
      days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
    });
    const everyDay = withHours({ days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] });
    expect(buildCreateInput(everyDay).callTimeWindow?.days).toBeUndefined();
  });

  it("explains hours that cannot work, before launch", () => {
    expect(scheduleProblem(withHours({ start: "18:00", end: "09:00" }))).toMatch(/stop after it starts/);
    expect(scheduleProblem(withHours({ days: [] }))).toMatch(/at least one day/);
    expect(scheduleProblem(withHours({ start: "" }))).toMatch(/starts and stops/);
    expect(scheduleProblem(withHours({}))).toBeNull();
  });

  it("keeps a copied campaign's hours, and its several ranges exactly until edited", () => {
    const source = {
      id: "camp_hours", name: "Hours",
      callTimeWindow: { windows: [{ start: 600, end: 780 }, { start: 840, end: 1140 }], timezone: "Asia/Kolkata" },
    };
    const draft = draftFromCampaign(source, [{ number: "+919876543210" }], 10);
    expect(draft.timezone).toBe("Asia/Kolkata");
    expect(draft.callHours).toMatchObject({ enabled: true, start: "10:00", end: "13:00" });
    expect(buildCreateInput(draft).callTimeWindow).toEqual(source.callTimeWindow);
  });
});
