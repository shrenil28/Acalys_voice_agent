import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

/**
 * Production readiness R5: a screen hidden until its server domain exists must be unreachable through
 * EVERY door, not only the sidebar.
 *
 * Every page under a hidden prefix has to call `hideIfUnbacked` with its own route, so a page added to a
 * hidden screen later cannot quietly render a fixture; and each navigation surface has to read the same
 * registry, so a link added to one of them cannot bypass it.
 */

const root = process.cwd();
const APP = path.join(root, "src/app");
const REGISTRY = fs.readFileSync(path.join(root, "src/lib/unbacked-routes.ts"), "utf8");
const PREFIXES = [...REGISTRY.matchAll(/prefix: "([^"]+)"/g)].map((match) => match[1]);

function pages(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return pages(full);
    return entry.name === "page.tsx" ? [full] : [];
  });
}

const routeOf = (file) => "/" + path.relative(APP, path.dirname(file)).split(path.sep).join("/");

/**
 * The screens still waiting for a server domain, named rather than counted.
 *
 * This list shrinks as screens are built -- `/settings/members` left it when R3 slice 7 gave it a real
 * organization behind it. It is spelled out because a count could drift down one screen at a time
 * without anyone noticing that a page had quietly started rendering fixtures again: removing an entry
 * has to be an edit here as well, next to the reason it is safe.
 */
const STILL_HIDDEN = [
  "/evals",
  "/monitoring",
  "/metrics",
  "/reporting",
  "/settings/billing",
  "/settings/integrations",
  "/settings/profile",
  "/simulations",
  "/voice-library",
];

test("the registry lists exactly the screens still waiting for a server domain", () => {
  assert.deepEqual([...PREFIXES].sort(), [...STILL_HIDDEN].sort());
});

test("every page under a hidden prefix hides itself with its own route", () => {
  const hiddenPages = pages(APP).filter((file) => {
    const route = routeOf(file);
    return PREFIXES.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));
  });
  assert.ok(hiddenPages.length >= PREFIXES.length, "every hidden prefix should have at least one page");
  for (const file of hiddenPages) {
    const source = fs.readFileSync(file, "utf8");
    const route = routeOf(file);
    assert.match(source, new RegExp(`hideIfUnbacked\\("${route.replace(/[[\]]/g, "\\$&")}"\\)`), `${route} must call hideIfUnbacked("${route}")`);
  }
});

test("no backed page calls hideIfUnbacked, so nothing is hidden by accident", () => {
  for (const file of pages(APP)) {
    const route = routeOf(file);
    const hidden = PREFIXES.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));
    if (!hidden) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /hideIfUnbacked/, `${route} is backed and must not be hidden`);
  }
});

test("every navigation surface reads the registry", () => {
  for (const file of ["src/features/shell/Sidebar.tsx", "src/components/dashboard/CommandPalette.tsx", "src/features/settings/SettingsShell.tsx"]) {
    assert.match(fs.readFileSync(path.join(root, file), "utf8"), /isUnbackedRoute/, `${file} must filter hidden screens`);
  }
});
