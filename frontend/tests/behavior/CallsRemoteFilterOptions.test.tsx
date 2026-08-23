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
import { MultiSelectFilter } from "@/features/logs/log-primitives";

function selectedLabels(): string {
  return screen.getByTestId("selected-labels").textContent ?? "";
}

function searchOptions(): string {
  return screen.getByTestId("search-options").textContent ?? "";
}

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

function FilterHarness({ selected }: { selected: string[] }) {
  const options = useRemoteCallOptions("squad", selected);
  return (
    <MultiSelectFilter
      label="Squads"
      options={options.options}
      selected={selected}
      selectedOptions={options.selectedOptions}
      onChange={() => undefined}
      searchPlaceholder="Search squads..."
      emptyText="No results found."
      remoteSearch
      onRemoteSearch={options.setQuery}
      loading={options.loading}
      error={options.error}
      onRetry={options.retry}
      hasMore={options.hasMore}
      onLoadMore={options.loadMore}
    />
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

    await waitFor(() => expect(selectedLabels()).toContain("Primary Squad"));
    expect(mocks.hydrate).toHaveBeenCalledTimes(1);
    expect(mocks.hydrate.mock.calls[0]?.[1]).toEqual(["sqd_selected"]);

    fireEvent.click(screen.getByRole("button", { name: "Search other" }));
    await waitFor(() => expect(searchOptions()).toContain("Other Squad"));
    expect(selectedLabels()).toContain("Primary Squad");
  });

  it("retains the deleted marker for an authoritative selected resource", async () => {
    mocks.hydrate.mockResolvedValue([
      { id: "sqd_deleted", label: "Historical Support", deleted: true },
    ]);

    render(<Harness selected={["sqd_deleted"]} />);
    await waitFor(() => expect(selectedLabels()).toContain("Historical Support (deleted)"));
  });

  it("does not disclose a foreign selected resource label when hydration omits it", async () => {
    mocks.hydrate.mockResolvedValue([]);

    render(<Harness selected={["sqd_foreign"]} />);
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalled());
    expect(selectedLabels()).toContain("sqd_foreign");
    expect(selectedLabels()).not.toContain("Foreign Secret Squad");
  });

  it("does not learn a same-org unused resource label when Calls-domain hydration omits it", async () => {
    mocks.hydrate.mockResolvedValue([]);

    render(<Harness selected={["sqd_same_org_unused"]} />);
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalled());
    expect(selectedLabels()).toContain("sqd_same_org_unused");
    expect(selectedLabels()).not.toContain("Unused Local Squad");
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
    await waitFor(() => expect(selectedLabels()).toContain("Org A Selected Squad"));
    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(1));

    mocks.organizationId = "org_b";
    view.rerender(<Harness selected={["sqd_shared"]} />);
    expect(selectedLabels()).toContain("sqd_shared");
    expect(selectedLabels()).not.toContain("Org A Selected Squad");

    await waitFor(() => expect(mocks.hydrate).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveOldHydration?.([{ id: "sqd_shared", label: "Org A Stale Secret" }]);
      await Promise.resolve();
    });
    expect(selectedLabels()).not.toContain("Org A Stale Secret");
  });

  it("keeps a retained deleted selection separate from an empty successful retry result", async () => {
    let recoverableAttempts = 0;
    mocks.hydrate.mockResolvedValue([
      { id: "sqd_deleted", label: "Historical Support", deleted: true },
    ]);
    mocks.list.mockImplementation(async (_kind: string, options: { q?: string }) => {
      if (options.q === "recoverable") {
        recoverableAttempts += 1;
        if (recoverableAttempts === 1) throw new Error("Temporary Squad option failure");
        return { items: [], hasMore: false };
      }
      return { items: [], hasMore: false };
    });

    render(<FilterHarness selected={["sqd_deleted"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Squads" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Historical Support (deleted)" })).toBeTruthy());
    const search = screen.getByLabelText("Search squads...");
    fireEvent.change(search, { target: { value: "recoverable" } });

    await waitFor(() => expect(screen.getByText("Temporary Squad option failure")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Historical Support (deleted)" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("No results found.")).toBeTruthy());

    expect(search.getAttribute("value")).toBe("recoverable");
    expect(screen.getByRole("button", { name: "Historical Support (deleted)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Select Loaded" })).toBeNull();
    expect(recoverableAttempts).toBe(2);
  });
});
