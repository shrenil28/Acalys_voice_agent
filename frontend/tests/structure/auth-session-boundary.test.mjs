import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

test("dashboard authentication has a real session boundary and dedicated auth routes", () => {
  const layout = read("src/features/shell/DashboardLayout.tsx");
  const rootLayout = read("src/app/layout.tsx");
  assert.match(rootLayout, /<AuthProvider>/);
  assert.match(layout, /useAuth\(\)/);
  assert.match(layout, /\/login\?next=/);
  assert.match(layout, /auth\.status === "unavailable"/);
  assert.ok(fs.existsSync(path.join(root, "src/app/login/page.tsx")));
  assert.ok(fs.existsSync(path.join(root, "src/app/signup/page.tsx")));
});

test("organization menu is server-backed and contains no fake organizations or alert actions", () => {
  const menu = read("src/features/shell/OrgMenu.tsx");
  assert.doesNotMatch(menu, /const ORGANIZATIONS/);
  assert.doesNotMatch(menu, /alert\(/);
  assert.match(menu, /auth\.switchOrganization/);
  assert.match(menu, /auth\.logout/);
  assert.match(menu, /auth\.session!\.organizations/);
});

test("auth client never models or exposes a raw browser session token", () => {
  const client = read("src/lib/api/auth.ts");
  assert.match(client, /idleExpiresAt/);
  assert.doesNotMatch(client, /sessionToken/);
  assert.match(client, /\/auth\/switch-organization/);
  assert.match(client, /\/auth\/logout-all/);

  const provider = read("src/features/auth/AuthProvider.tsx");
  const logoutBlock = provider.slice(provider.indexOf("logout: async"), provider.indexOf("switchOrganization: async"));
  assert.doesNotMatch(logoutBlock, /finally/);
});

test("dashboard gateway authenticates trusted client-address metadata server-to-server", () => {
  const gateway = read("src/app/api/acalys/[...path]/route.ts");
  const envExample = read(".env.example");
  assert.match(gateway, /createHmac\("sha256", GATEWAY_SHARED_SECRET\)/);
  assert.match(gateway, /x-acalys-client-ip-signature/);
  assert.match(gateway, /GATEWAY_CLIENT_ADDRESS_UNAVAILABLE/);
  assert.match(gateway, /requestId, details/);
  assert.match(gateway, /"x-request-id": requestId/);
  assert.doesNotMatch(envExample, /NEXT_PUBLIC_ACALYS_DASHBOARD_GATEWAY_SHARED_SECRET/);
  assert.match(envExample, /ACALYS_DASHBOARD_GATEWAY_SHARED_SECRET=/);
  assert.match(envExample, /ACALYS_TRUSTED_CLIENT_IP_SOURCE_HEADER=/);
});
