import { notFound } from "next/navigation";

/**
 * Dashboard screens that have no server domain behind them yet (production readiness R5).
 *
 * Owner decision, 15 September 2026: hide until built. These screens ran on fixtures and browser-local
 * state, so a customer could not tell them from working features and lost what they entered with the
 * browser. Each one is removed from navigation and its routes return the not-found page.
 *
 * This list is the only switch. Restoring a screen when its domain exists means deleting its entry here:
 * its pages call `hideIfUnbacked` with their own route, which becomes a no-op, and navigation reads the
 * same list.
 */
export const UNBACKED_ROUTES: ReadonlyArray<{ readonly prefix: string; readonly reason: string }> = [
  { prefix: "/evals", reason: "No evaluation definitions, execution or results on the server." },
  { prefix: "/simulations", reason: "No simulation suites, runs or artifacts on the server." },
  { prefix: "/metrics", reason: "No metrics query or aggregation API." },
  { prefix: "/reporting", reason: "No reporting boards persistence or query API." },
  { prefix: "/monitoring", reason: "No issues, monitors, notifiers or rule evaluation on the server." },
  { prefix: "/voice-library", reason: "No provider voice synchronization or selection API." },
  { prefix: "/settings/billing", reason: "No billing, usage accounting or payment integration." },
  { prefix: "/settings/integrations", reason: "No integration connections stored on the server." },
  { prefix: "/settings/members", reason: "No member invitations, roles or removal on the server." },
  { prefix: "/settings/profile", reason: "Profile edits are not persisted by the server." },
];

/** Whether a dashboard href leads to a hidden screen. Query strings and fragments do not change the answer. */
export function isUnbackedRoute(href: string): boolean {
  const path = href.split(/[?#]/, 1)[0] ?? "";
  return UNBACKED_ROUTES.some(({ prefix }) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Called first by every page of a hidden screen, with that page's own route. While the route is listed
 * above the page renders the not-found page; once its entry is removed the call does nothing.
 * Server Components only, like `notFound` itself.
 */
export function hideIfUnbacked(route: string): void {
  if (isUnbackedRoute(route)) notFound();
}
