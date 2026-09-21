import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/*
 * Production readiness R5 (owner decision, 15 September 2026): screens with no server domain behind them are
 * hidden until built -- removed from navigation, and their routes render the not-found page.
 */

const notFound = vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); });
vi.mock("next/navigation", () => ({
  notFound: () => notFound(),
  usePathname: () => "/settings/organization",
}));

const { UNBACKED_ROUTES, hideIfUnbacked, isUnbackedRoute } = await import("@/lib/unbacked-routes");
const { SettingsShell, VISIBLE_SETTINGS_GROUPS } = await import("@/features/settings/SettingsShell");

describe("which routes are hidden", () => {
  it("hides every screen the audit found without a server domain, and their sub-routes", () => {
    for (const href of [
      "/evals", "/evals/new", "/evals/eval_1/edit", "/simulations/suites", "/simulations/runs", "/metrics",
      "/reporting/boards", "/monitoring/issues/iss_1", "/voice-library", "/settings/billing", "/settings/integrations",
      "/settings/profile",
    ]) {
      expect(isUnbackedRoute(href), href).toBe(true);
    }
    expect(UNBACKED_ROUTES.every((entry) => entry.reason.length > 0)).toBe(true);
  });

  it("keeps every backed screen, and never matches a route that only shares a prefix", () => {
    for (const href of [
      "/", "/assistants", "/squads", "/tools", "/phone-numbers", "/campaigns", "/files", "/logs", "/structured-outputs",
      "/org/api-keys", "/settings/organization", "/settings/members", "/settings/security", "/metrics-export", "/evaluations",
    ]) {
      expect(isUnbackedRoute(href), href).toBe(false);
    }
  });

  it("ignores query strings and fragments", () => {
    expect(isUnbackedRoute("/metrics?tab=latency")).toBe(true);
    expect(isUnbackedRoute("/logs?tab=Calls")).toBe(false);
    expect(isUnbackedRoute("/monitoring/issues#open")).toBe(true);
  });

  it("renders not-found for a hidden page, and nothing for a backed one", () => {
    notFound.mockClear();
    expect(() => hideIfUnbacked("/metrics")).toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
    expect(() => hideIfUnbacked("/logs")).not.toThrow();
    expect(notFound).toHaveBeenCalledTimes(1);
  });
});

describe("the Settings navigation", () => {
  it("offers the screens with a server behind them, and none of the hidden ones", () => {
    // The account group came back when Security did (production readiness R3): it is dropped while
    // empty, not removed, so a backed screen restores it.
    expect(VISIBLE_SETTINGS_GROUPS.map((group) => [group.label, group.links.map((link) => link.label)])).toEqual([
      ["ORGANIZATION SETTINGS", ["General Settings", "Members"]],
      ["ACCOUNT SETTINGS", ["Security"]],
    ]);

    render(<SettingsShell><p>content</p></SettingsShell>);
    expect(screen.getByRole("link", { name: /General Settings/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Members/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Security/ })).toBeTruthy();
    for (const hidden of [/Billing/, /Integrations/, /Profile/]) {
      expect(screen.queryByRole("link", { name: hidden })).toBeNull();
    }
  });
});
