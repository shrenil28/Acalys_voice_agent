import { describe, expect, it } from "vitest";
import { dashboardCallToLogRow } from "@/features/logs/call-detail-data";
import type { DashboardCall } from "@/lib/api/calls";

function dashboardCall(overrides: Partial<DashboardCall> = {}): DashboardCall {
  return {
    id: "call_01test",
    orgId: "org_a",
    type: "webCall",
    status: "ended",
    assistantId: "asst_entry",
    assistantVersion: "v3",
    resolvedAssistantVersion: "v7",
    assistantOverrides: {},
    cost: 0.02,
    duration: 42,
    endedReason: "customer-ended-call",
    startedAt: "2026-08-23T01:00:00.000Z",
    endedAt: "2026-08-23T01:00:42.000Z",
    createdAt: "2026-08-23T00:59:59.000Z",
    updatedAt: "2026-08-23T01:00:42.000Z",
    assistantName: "Entry Assistant",
    assistantDeleted: false,
    squadName: null,
    squadDeleted: false,
    phoneNumber: null,
    phoneNumberName: null,
    phoneNumberDeleted: false,
    ...overrides,
  };
}

describe("server-backed Call detail ownership", () => {
  it("preserves Squad ownership instead of degrading to the entry Assistant", () => {
    const row = dashboardCallToLogRow(dashboardCall({
      squadId: "sqd_primary",
      squadName: "Primary Squad",
    }));

    expect(row.owner).toEqual({
      kind: "squad",
      id: "sqd_primary",
      name: "Primary Squad",
      version: "—",
    });
  });

  it("falls back to the Squad id when a historical Squad label is unavailable", () => {
    const row = dashboardCallToLogRow(dashboardCall({
      squadId: "sqd_historical",
      squadName: null,
      squadDeleted: true,
    }));

    expect(row.owner).toEqual({
      kind: "squad",
      id: "sqd_historical",
      name: "sqd_historical",
      version: "—",
    });
  });

  it("keeps normal Assistant ownership and prefers the resolved version", () => {
    const row = dashboardCallToLogRow(dashboardCall());

    expect(row.owner).toEqual({
      kind: "assistant",
      id: "asst_entry",
      name: "Entry Assistant",
      version: "v7",
    });
  });
});
