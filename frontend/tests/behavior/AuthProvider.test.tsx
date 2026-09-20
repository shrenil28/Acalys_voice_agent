import { useEffect } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcalysApiError } from "@/lib/api/client";
import type { SessionInfo } from "@/lib/api/auth";

const api = vi.hoisted(() => ({
  session: vi.fn(),
  login: vi.fn(),
  signup: vi.fn(),
  logout: vi.fn(),
  logoutAll: vi.fn(),
  switchOrganization: vi.fn(),
  createOrganization: vi.fn(),
  listSessions: vi.fn(),
  revokeSession: vi.fn(),
  completeMfaLogin: vi.fn(),
}));

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/auth")>();
  return { ...original, authApi: api };
});

import { AuthProvider, useAuth } from "@/features/auth/AuthProvider";

const primary: SessionInfo = {
  user: { id: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", emailVerified: true },
  organization: { id: "org_1", name: "Primary", slug: "primary" },
  role: "owner",
  permissions: ["*"],
  organizations: [
    { id: "org_1", name: "Primary", slug: "primary", role: "owner" },
    { id: "org_2", name: "Second", slug: "second", role: "admin" },
  ],
  session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
};

const rotated: SessionInfo = {
  ...primary,
  organization: { id: "org_2", name: "Second", slug: "second" },
  role: "admin",
  session: { ...primary.session, id: "sess_01bcdefghjkmnpqrstuvwxyz0" },
};

const createdOrg: SessionInfo = {
  ...primary,
  organization: { id: "org_3", name: "Created", slug: "created" },
  organizations: [...primary.organizations, { id: "org_3", name: "Created", slug: "created", role: "owner" }],
  session: { ...primary.session, id: "sess_01cdefghjkmnpqrstuvwxyz01" },
};

function Harness({ onAuth }: { onAuth?: (value: ReturnType<typeof useAuth>) => void }) {
  const auth = useAuth();
  useEffect(() => onAuth?.(auth), [auth, onAuth]);
  return (
    <div>
      <output data-testid="status">{auth.status}</output>
      <output data-testid="org">{auth.session?.organization.name ?? "none"}</output>
      <output data-testid="error">{auth.error ?? "none"}</output>
      <button onClick={() => void auth.refresh()}>refresh</button>
      <button onClick={() => void auth.login({ email: "owner@example.com", password: "password" })}>login</button>
      <button onClick={() => void auth.signup({ email: "new@example.com", password: "long-enough-password", firstName: "New", lastName: "Owner", organizationName: "New Org" })}>signup</button>
      <button onClick={() => void auth.logout()}>logout</button>
      <button onClick={() => void auth.logoutAll()}>logout all</button>
      <button onClick={() => void auth.switchOrganization("org_2")}>switch</button>
      <button onClick={() => void auth.createOrganization("Created")}>create</button>
    </div>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderProvider(onAuth?: (value: ReturnType<typeof useAuth>) => void) {
  return render(<AuthProvider><Harness onAuth={onAuth} /></AuthProvider>);
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

describe("AuthProvider", () => {
  it("keeps bootstrap loading until the initial session request resolves, then authenticates", async () => {
    const pending = deferred<SessionInfo>();
    api.session.mockReturnValueOnce(pending.promise);
    renderProvider();
    expect(screen.getByTestId("status").textContent).toBe("loading");
    await act(async () => pending.resolve(primary));
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    expect(screen.getByTestId("org").textContent).toBe("Primary");
  });

  it("maps bootstrap 401 to unauthenticated instead of unavailable", async () => {
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "Session expired"));
    renderProvider();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("unauthenticated"));
    expect(screen.getByTestId("error").textContent).toBe("none");
  });

  it("surfaces control-plane failure as unavailable and recovers through refresh", async () => {
    api.session.mockRejectedValueOnce(new Error("control plane down")).mockResolvedValueOnce(primary);
    const user = userEvent.setup();
    renderProvider();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("unavailable"));
    expect(screen.getByTestId("error").textContent).toBe("control plane down");
    await user.click(screen.getByRole("button", { name: "refresh" }));
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
  });

  it("invalidates local auth state immediately on the global session-invalidated event", async () => {
    api.session.mockResolvedValueOnce(primary);
    renderProvider();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    act(() => window.dispatchEvent(new Event("acalys:session-invalidated")));
    expect(screen.getByTestId("status").textContent).toBe("unauthenticated");
    expect(screen.getByTestId("org").textContent).toBe("none");
  });

  it("login success installs the returned authenticated context", async () => {
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "none"));
    api.login.mockResolvedValueOnce(primary);
    const user = userEvent.setup();
    renderProvider();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("unauthenticated"));
    await user.click(screen.getByRole("button", { name: "login" }));
    await waitFor(() => expect(screen.getByTestId("org").textContent).toBe("Primary"));
    expect(api.login).toHaveBeenCalledWith({ email: "owner@example.com", password: "password" });
  });

  it("a login that stops at the second factor installs no session", async () => {
    // The server set no cookie and issued no session: it answered with a challenge. Storing that as a
    // session leaves the dashboard "signed in" with no user and no credential -- every read 401s while
    // the shell refuses to show the sign-in screen.
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "none"));
    api.login.mockResolvedValueOnce({ mfaRequired: true, challengeToken: "chal_0123456789abcdef0123456789abcdef", expiresAt: "2030-01-01T00:00:00.000Z" });
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("unauthenticated"));

    let result!: Awaited<ReturnType<typeof current.login>>;
    // Inside act, so any state the provider DID write has been flushed before the assertions read it:
    // asserting on a stale render would let exactly the defect this pins go unnoticed.
    await act(async () => {
      result = await current.login({ email: "owner@example.com", password: "password" });
    });

    expect(result).toMatchObject({ mfaRequired: true });
    expect(current.status).toBe("unauthenticated");
    expect(current.session).toBeNull();
    expect(screen.getByTestId("status").textContent).toBe("unauthenticated");
  });

  it("the second step is what authenticates, once a code has been accepted", async () => {
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "none"));
    api.completeMfaLogin.mockResolvedValueOnce(primary);
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("unauthenticated"));

    await act(async () => {
      await current.completeMfaLogin("chal_0123456789abcdef0123456789abcdef", "123456");
    });

    expect(api.completeMfaLogin).toHaveBeenCalledWith({ challengeToken: "chal_0123456789abcdef0123456789abcdef", code: "123456" });
    await waitFor(() => expect(screen.getByTestId("org").textContent).toBe("Primary"));
  });

  it("login error rejects to the caller without inventing authenticated state", async () => {
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "none"));
    api.login.mockRejectedValueOnce(new AcalysApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect."));
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("unauthenticated"));
    await expect(current.login({ email: "owner@example.com", password: "wrong" })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(current.status).toBe("unauthenticated");
    expect(current.session).toBeNull();
  });

  it("signup success authenticates while signup error preserves the prior unauthenticated state", async () => {
    api.session.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "none"));
    api.signup.mockRejectedValueOnce(new AcalysApiError(409, "EMAIL_ALREADY_EXISTS", "Already exists")).mockResolvedValueOnce(primary);
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("unauthenticated"));
    const input = { email: "new@example.com", password: "long-enough-password", firstName: "New", lastName: "Owner", organizationName: "New Org" };
    await expect(current.signup(input)).rejects.toMatchObject({ code: "EMAIL_ALREADY_EXISTS" });
    expect(current.session).toBeNull();
    await act(async () => { await current.signup(input); });
    expect(current.status).toBe("authenticated");
  });

  it("logout clears the current session after the server acknowledges revocation", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.logout.mockResolvedValueOnce({ ok: true });
    const user = userEvent.setup();
    renderProvider();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    await user.click(screen.getByRole("button", { name: "logout" }));
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("unauthenticated"));
  });

  it("logout-all clears the current session only after account-wide revocation succeeds", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.logoutAll.mockResolvedValueOnce({ ok: true, revokedCount: 3 });
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("authenticated"));
    await act(async () => { await current.logoutAll(); });
    expect(current.status).toBe("unauthenticated");
    expect(current.session).toBeNull();
  });

  it("organization switch replaces frontend state with the rotated session", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.switchOrganization.mockResolvedValueOnce(rotated);
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("authenticated"));
    const oldSession = current.session!.session.id;
    await act(async () => { await current.switchOrganization("org_2"); });
    expect(current.session?.organization.id).toBe("org_2");
    expect(current.session?.session.id).not.toBe(oldSession);
  });

  it("organization switch failure never corrupts the current authenticated context", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.switchOrganization.mockRejectedValueOnce(new AcalysApiError(403, "FORBIDDEN", "Not a member"));
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("authenticated"));
    const before = current.session;
    await expect(current.switchOrganization("org_2")).rejects.toMatchObject({ status: 403 });
    expect(current.status).toBe("authenticated");
    expect(current.session).toEqual(before);
  });

  it("organization creation installs the server-rotated session and accessible organization", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.createOrganization.mockResolvedValueOnce(createdOrg);
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("authenticated"));
    await act(async () => { await current.createOrganization("Created"); });
    expect(current.session?.organization.id).toBe("org_3");
    expect(current.session?.organizations.map((org) => org.id)).toContain("org_3");
    expect(current.session?.session.id).toBe(createdOrg.session.id);
  });

  it("organization creation failure preserves the exact current session context", async () => {
    api.session.mockResolvedValueOnce(primary);
    api.createOrganization.mockRejectedValueOnce(new AcalysApiError(401, "UNAUTHORIZED", "Session expired"));
    let current!: ReturnType<typeof useAuth>;
    renderProvider((value) => { current = value; });
    await waitFor(() => expect(current.status).toBe("authenticated"));
    const before = current.session;
    await expect(current.createOrganization("Won't Exist")).rejects.toMatchObject({ status: 401 });
    expect(current.session).toEqual(before);
  });
});
