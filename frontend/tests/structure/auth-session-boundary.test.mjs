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

test("a login that stops at the second factor is never installed as a session", () => {
  // The server answers such a login with a challenge and NO cookie. Storing it as a session would
  // leave the dashboard "authenticated" with no user and no credential: every read 401s while the
  // shell insists someone is signed in, and there is no way back to the sign-in screen.
  const provider = read("src/features/auth/AuthProvider.tsx");
  const loginBlock = provider.slice(provider.indexOf("login: async"), provider.indexOf("completeMfaLogin: async"));
  assert.match(loginBlock, /if \(isMfaChallenge\(result\)\) return result;/);
  assert.ok(
    loginBlock.indexOf("isMfaChallenge") < loginBlock.indexOf("setSession"),
    "the challenge must be recognised before any session state is written",
  );
  assert.match(provider, /completeMfaLogin: async/);
});

test("screens reached from an emailed link render without a session", () => {
  // Confirming an address and choosing a new password are opened by someone who may have no session in
  // this browser -- and, after a reset, by someone whose sessions were just ended on purpose. Bouncing
  // them to sign in would break the only link they were given.
  const layout = read("src/features/shell/DashboardLayout.tsx");
  for (const route of ["/verify-email", "/reset-password", "/forgot-password"]) {
    assert.ok(layout.includes(`"${route}"`), `${route} is not exempt from the sign-in redirect`);
  }
  for (const page of ["src/app/verify-email/page.tsx", "src/app/reset-password/page.tsx", "src/app/forgot-password/page.tsx"]) {
    assert.ok(fs.existsSync(path.join(root, page)), `${page} is missing`);
  }
});

test("account recovery is server-backed rather than a reassuring message", () => {
  // The sign-in screen used to answer "Forgot your password?" with a toast claiming a link had been
  // sent, while nothing was sent and no route existed. Production readiness R5 removed that class of
  // fiction; this keeps the reset path real.
  const screen = read("src/features/auth/AuthScreen.tsx");
  assert.match(screen, /href="\/forgot-password"/);
  assert.doesNotMatch(screen, /handleForgotPasswordClick/);

  const client = read("src/lib/api/auth.ts");
  for (const route of [
    "/auth/verify-email",
    "/auth/verify-email/resend",
    "/auth/password-reset/request",
    "/auth/password-reset/confirm",
    "/auth/password/change",
    "/auth/mfa/verify",
    "/auth/mfa/enroll",
    "/auth/mfa/enroll/confirm",
    "/auth/mfa/disable",
  ]) {
    assert.ok(client.includes(`"${route}"`), `${route} is not reachable from the dashboard`);
  }
});

test("the account security screen is listed and not hidden as unbacked", () => {
  const shell = read("src/features/settings/SettingsShell.tsx");
  assert.match(shell, /href: "\/settings\/security"/);
  const unbacked = read("src/lib/unbacked-routes.ts");
  assert.doesNotMatch(unbacked, /prefix: "\/settings\/security"/);
  assert.ok(fs.existsSync(path.join(root, "src/app/settings/security/page.tsx")));
});

test("the members screen reads the organization from the server, not from the browser", () => {
  // What stood here was a localStorage roster seeded from the browser's own profile: the list was
  // fiction, an invitation added to it reached no inbox, and two browsers signed into one organization
  // disagreed about who belonged to it (production readiness R5 hid the screen; R3 slice 7 built it).
  const view = read("src/features/settings/MembersView.tsx");
  assert.match(view, /use-members/);
  assert.doesNotMatch(view, /useSettings/);

  const store = read("src/features/settings/use-settings.ts");
  // Gone rather than unused: the shape cannot be reintroduced by accident if no type describes it.
  assert.doesNotMatch(store, /members\s*:\s*persistedArray/);
  assert.doesNotMatch(store, /invitations\s*:\s*persistedArray/);
  assert.doesNotMatch(store, /export type Member\b/);
  assert.doesNotMatch(store, /export type Invitation\b/);

  const client = read("src/lib/api/organization.ts");
  for (const route of [
    "/organization/members",
    "/organization/invitations",
    "/organization/security",
    "/invitations/accept",
    "/invitations/decline",
  ]) {
    assert.ok(client.includes(`"${route}`), `${route} is not reachable from the dashboard`);
  }

  const unbacked = read("src/lib/unbacked-routes.ts");
  assert.doesNotMatch(unbacked, /prefix: "\/settings\/members"/);
});

test("answering an invitation requires a session", () => {
  // The invitee is not a member of that organization yet, but they are someone: the server identifies
  // them by the address their session holds, and the token alone is not authorization. Listing this
  // route as public would render an accept button for a visitor with no session at all.
  assert.ok(fs.existsSync(path.join(root, "src/app/invitations/accept/page.tsx")));
  const layout = read("src/features/shell/DashboardLayout.tsx");
  const publicRoutes = layout.slice(layout.indexOf("const PUBLIC_ROUTES"), layout.indexOf("function LoadingScreen"));
  assert.doesNotMatch(publicRoutes, /\/invitations/);
});
