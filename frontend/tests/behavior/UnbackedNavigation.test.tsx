import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/*
 * Production readiness R5 (owner decision, 15 September 2026): a screen hidden until its server domain exists
 * is unreachable from every navigation surface, not only the Settings tabs. The sidebar and the command palette
 * are rendered as a customer sees them; only the router hooks and the organization menu (which calls the API)
 * are replaced.
 */

vi.mock("next/navigation", () => ({
  usePathname: () => "/logs",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@/features/shell/OrgMenu", () => ({ OrgMenu: () => null }));

const { Sidebar } = await import("@/features/shell/Sidebar");
const { CommandPalette } = await import("@/components/dashboard/CommandPalette");

describe("the sidebar", () => {
  it("links every backed screen", () => {
    render(<Sidebar />);
    for (const label of ["Assistants", "Squads", "Tools", "Phone Numbers", "Outbound", "Logs", "Structured Outputs", "API Keys"]) {
      expect(screen.getByRole("link", { name: new RegExp(label) }), label).toBeTruthy();
    }
    // Resources keeps its flyout, because Files is backed.
    expect(screen.getByRole("button", { name: /Resources/ })).toBeTruthy();
  });

  it("offers no hidden screen, drops a flyout left empty, and drops a group left empty", () => {
    render(<Sidebar />);
    for (const label of [/^Evals$/, /^Metrics$/, /^Boards$/, /^Integrations$/]) {
      expect(screen.queryByRole("link", { name: label }), String(label)).toBeNull();
    }
    // Every child of these flyouts is hidden, so the rows themselves are gone.
    expect(screen.queryByRole("button", { name: /Simulations/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Monitoring/ })).toBeNull();
    // TEST held only Evals and Simulations.
    expect(screen.queryByText("TEST")).toBeNull();
    expect(screen.getByText("OBSERVE")).toBeTruthy();
  });
});

describe("the command palette", () => {
  it("lists backed screens and none of the hidden ones", () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    for (const label of ["Assistants", "Logs", "Structured Outputs", "API Keys", "Members", "Security"]) {
      expect(dialog.textContent, label).toContain(label);
    }
    for (const label of ["Evals", "Voice Library", "Metrics", "Boards", "Notifiers", "Monitors", "Billing", "Profile", "Integrations"]) {
      expect(dialog.textContent, label).not.toContain(label);
    }
  });
});
