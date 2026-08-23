import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  organizationId: "org_a",
  list: vi.fn(),
  hydrate: vi.fn(),
}));

vi.mock("@/features/auth/AuthProvider", () => ({
  useAuth: () => ({
    session: { organization: { id: mocks.organizationId } },
  }),
}));

vi.mock("@/lib/api/calls", () => ({
  getDashboardCall: vi.fn(),
  listDashboardCalls: vi.fn(),
  listCallFilterOptions: mocks.list,
  hydrateCallFilterOptions: mocks.hydrate,
}));

import { useRemoteCallOptions } from "@/features/logs/CallsLogsPanel";

function Harness({ selected }: { selected: string[] }) {
  const options = useRemoteCallOptions("squad", selected);
  return (
    <div>
      <div data-testid="selected-labels">{options.selectedOptions.map((option) => option.label).join("|")}</div>
      <div data-testid="search-options">{options.options.map((option) => option.label).join("|")}</div>
      <button type="button" onClick={() => options.setQuery("Other Squad")}>Search other</button>
    </div>
  );
}

describe("Calls remote selected-option hydration", () => {
  beforeEach(() => {
    mocks.organizationId = "org_a";
    mocks.list.mockReset();
    mocks.hydrate.mockReset();
    mocks.list.mockResolvedValue({
      items: [{ id: "sqd_first_page", label: "First Page Squad" }],
      hasMore: false,
    });
  });

  it("hydrates a URL-selected label outside the first page and retains it while search changes", async () => {
    mocks.hydrate.mockResolvedValue([{ id: "sqd_selected", label: "Primary Squad" }]);
    mocks.list.mockImplementation(async (_kind: string, options: { q?: string }) => ({
      items: options.q === "Other Squad"
        ? [{ id: "sqd_other", label: "Other Squad" }]
        : [{ id: "sqd_first_page", label: "First Page Squad" }],
      hasMore: false,
    }));

    render(<Harness selected={["sqd_selected"]} />);

    await waitFor(() => expect(screen.getByTestId("selected-labels")).toHaveTextContent("Primary Squad"));
    expect(mocks.hydrate).toHaveBeenCalledTimes(1);
    expect(mocks.hydrate.mock.calls[0]?.[1]).toEqual(["sqd_selected"]);

    fireEvent.click(screen.getByRole("button", { name: "Search other" }));
    await waitFor(() => expect(screen.getByTestId("search-options")).toHaveTextContent("Other Squad"));
    expect(screen.getByTestId("selected-labels")).toHaveTextContent("Primary Squad");
  });

  it("retains the deleted marker for an authoritative selected resource", async () => {
    mocks.hydrate.mockResolvedValue([
      { id: "sqd_deleted", label: "Historical Support", deleted: true },
    ]);

    render(<Harness selected={["sqd_deleted"]} />);
    await waitFor(() => expect(screen.getByTestId("selected-labels")).toHaveTextContent("Historical Support (deleted)"));
  });

  it("does not disclose a foreign selected resource label when hydration omits it", async () => {
    mocks.hydrate.mockResolvedValue([]);

    render(<Harness selected={["sqd_foreign"]} />);
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalled());
    expect(screen.getByTestId("selected-labels")).toHaveTextContent("sqd_foreign");
    expect(screen.getByTestId("selected-labels")).not.toHaveTextContent("Foreign Secret Squad");
  });

  it("drops old-organization cached labels immediately and ignores stale hydration", async () => {
    let resolveOldHydration: ((value: Array<{ id: string; label: string }>) => void) | undefined;
    mocks.list.mockImplementation(async () => ({
      items: mocks.organizationId === "org_a"
        ? [{ id: "sqd_shared", label: "Org A Selected Squad" }]
        : [],
      hasMore: false,
    }));
    mocks.hydrate
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldHydration = resolve; }))
      .mockResolvedValueOnce([]);

    const view = render(<Harness selected={["sqd_shared"]} />);
    await waitFor(() => expect(screen.getByTestId("selected-labels")).toHaveTextContent("Org A Selected Squad"));
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(1));

    mocks.organizationId = "org_b";
    view.rerender(<Harness selected={["sqd_shared"]} />);
    expect(screen.getByTestId("selected-labels")).toHaveTextContent("sqd_shared");
    expect(screen.getByTestId("selected-labels")).not.toHaveTextContent("Org A Selected Squad");

    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveOldHydration?.([{ id: "sqd_shared", label: "Org A Stale Secret" }]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("selected-labels")).not.toHaveTextContent("Org A Stale Secret");
  });
});
