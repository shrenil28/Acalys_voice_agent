import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { LoginResult, SessionInfo } from "@/lib/api/auth";

/**
 * A login that stops at the second factor.
 *
 * The defect this pins is specific: the server answers such a login with a challenge and NO cookie,
 * and an earlier client typed the answer as a session. Storing it would have left the dashboard
 * "authenticated" with no user, no cookie and no way forward -- every read failing with 401 while the
 * shell insisted someone was signed in.
 */

const navigation = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn(), search: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: navigation.push, refresh: navigation.refresh }),
  usePathname: () => "/login",
  useSearchParams: () => navigation.search,
}));
vi.mock("next/image", () => ({ default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} /> }));

const authState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { AuthScreen } from "@/features/auth/AuthScreen";

const session: SessionInfo = {
  user: { id: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", emailVerified: true },
  organization: { id: "org_1", name: "Primary", slug: "primary" },
  role: "owner",
  permissions: ["*"],
  organizations: [{ id: "org_1", name: "Primary", slug: "primary", role: "owner" }],
  session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
};

const challenge: LoginResult = {
  mfaRequired: true,
  challengeToken: "chal_0123456789abcdef0123456789abcdef",
  expiresAt: "2030-01-01T00:00:00.000Z",
};

function mountLogin(overrides: Record<string, unknown> = {}) {
  const login = vi.fn().mockResolvedValue(challenge);
  const completeMfaLogin = vi.fn().mockResolvedValue(session);
  authState.current = {
    status: "unauthenticated",
    session: null,
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
    login,
    completeMfaLogin,
    signup: vi.fn(),
    logout: vi.fn(),
    logoutAll: vi.fn(),
    switchOrganization: vi.fn(),
    createOrganization: vi.fn(),
    ...overrides,
  };
  render(<AuthScreen mode="login" />);
  return { login, completeMfaLogin };
}

async function signIn() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), "owner@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse battery");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return user;
}

describe("second factor at sign in", () => {
  it("asks for a code instead of navigating when the server returns a challenge", async () => {
    navigation.replace.mockReset();
    mountLogin();
    await signIn();

    await waitFor(() => expect(screen.queryByLabelText("Authentication code")).not.toBeNull());
    // Nothing was navigated: there is no session yet.
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(screen.queryByText("Two-step verification")).not.toBeNull();
  });

  it("drops the password from the form once it has been accepted", async () => {
    mountLogin();
    await signIn();

    await waitFor(() => expect(screen.queryByLabelText("Authentication code")).not.toBeNull());
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("completes the sign in with the challenge the server issued", async () => {
    navigation.replace.mockReset();
    const { completeMfaLogin } = mountLogin();
    const user = await signIn();

    const field = await screen.findByLabelText("Authentication code");
    await user.type(field, "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(completeMfaLogin).toHaveBeenCalledWith(challenge.challengeToken, "123456"));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
  });

  it("keeps the customer on the code step when the code is wrong", async () => {
    navigation.replace.mockReset();
    mountLogin({ completeMfaLogin: vi.fn().mockRejectedValue(new Error("That code is not valid.")) });
    const user = await signIn();

    const field = await screen.findByLabelText("Authentication code");
    await user.type(field, "000000");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(screen.queryByText("That code is not valid.")).not.toBeNull());
    expect(navigation.replace).not.toHaveBeenCalled();
    // The rejected code is cleared so the next attempt starts from empty rather than editing a refusal.
    expect((screen.getByLabelText("Authentication code") as HTMLInputElement).value).toBe("");
  });

  it("never puts the challenge in the URL or in browser storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    mountLogin();
    await signIn();

    await screen.findByLabelText("Authentication code");
    const stored = setItem.mock.calls.map(([, value]) => String(value)).join(" ");
    expect(stored).not.toContain(challenge.challengeToken);
    expect(navigation.replace.mock.calls.flat().join(" ")).not.toContain(challenge.challengeToken);
    setItem.mockRestore();
  });

  it("can abandon the challenge and start again with a password", async () => {
    mountLogin();
    const user = await signIn();

    await screen.findByLabelText("Authentication code");
    await user.click(screen.getByRole("button", { name: "Back to sign in" }));

    await waitFor(() => expect(screen.queryByLabelText("Password")).not.toBeNull());
    expect(screen.queryByLabelText("Authentication code")).toBeNull();
  });

  it("still signs in directly when no second factor is enrolled", async () => {
    navigation.replace.mockReset();
    mountLogin({ login: vi.fn().mockResolvedValue(session) });
    await signIn();

    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
    expect(screen.queryByLabelText("Authentication code")).toBeNull();
  });
});
