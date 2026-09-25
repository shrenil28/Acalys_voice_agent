import type { ReactNode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResult, SessionInfo } from "@/lib/api/auth";

type AuthState = {
  status: "loading" | "authenticated" | "unauthenticated" | "unavailable";
  session: SessionInfo | null;
  error: string | null;
  refresh: () => Promise<void>;
  login: (input: { email: string; password: string }) => Promise<LoginResult>;
  completeMfaLogin: (challengeToken: string, code: string) => Promise<SessionInfo>;
  signup: (input: { email: string; password: string; firstName: string; lastName: string; organizationName: string }) => Promise<SessionInfo>;
  logout: () => Promise<void>;
  logoutAll: () => Promise<number>;
  switchOrganization: (organizationId: string) => Promise<SessionInfo>;
  createOrganization: (name: string) => Promise<SessionInfo>;
};

const navigation = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  pathname: "/login",
  search: new URLSearchParams(),
}));
const authState = vi.hoisted(() => ({ current: null as AuthState | null }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: navigation.push, refresh: navigation.refresh }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => navigation.search,
}));
vi.mock("next/image", () => ({
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}));
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});
vi.mock("@/features/shell/Sidebar", () => ({ Sidebar: () => <aside>Sidebar</aside> }));
vi.mock("@/components/dashboard/CommandPalette", () => ({ CommandPalette: () => null }));

import { AuthScreen } from "@/features/auth/AuthScreen";
import { DashboardLayout } from "@/features/shell/DashboardLayout";

const session: SessionInfo = {
  user: { id: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", emailVerified: true },
  organization: { id: "org_1", name: "Primary", slug: "primary" },
  role: "owner",
  permissions: ["*"],
  organizations: [{ id: "org_1", name: "Primary", slug: "primary", role: "owner" }],
  session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
};

const unverifiedSession: SessionInfo = {
  ...session,
  user: { ...session.user, emailVerified: false },
};

function makeAuth(overrides: Partial<AuthState> = {}): AuthState {
  return {
    status: "unauthenticated",
    session: null,
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
    login: vi.fn().mockResolvedValue(session),
    completeMfaLogin: vi.fn().mockResolvedValue(session),
    signup: vi.fn().mockResolvedValue(session),
    logout: vi.fn().mockResolvedValue(undefined),
    logoutAll: vi.fn().mockResolvedValue(0),
    switchOrganization: vi.fn().mockResolvedValue(session),
    createOrganization: vi.fn().mockResolvedValue(session),
    ...overrides,
  };
}

function child(label = "Protected content"): ReactNode {
  return <div>{label}</div>;
}

beforeEach(() => {
  navigation.replace.mockReset();
  navigation.push.mockReset();
  navigation.refresh.mockReset();
  navigation.pathname = "/login";
  navigation.search = new URLSearchParams();
  authState.current = makeAuth();
  window.history.replaceState({}, "", "/");
});

describe("authentication UI behavior", () => {
  it("login restores a safe deep link including its query string", async () => {
    navigation.search = new URLSearchParams({ next: "/metrics?tab=latency" });
    const user = userEvent.setup();
    render(<AuthScreen mode="login" />);
    await user.type(screen.getByLabelText("Email"), "owner@example.com");
    await user.type(screen.getByLabelText("Password"), "password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(authState.current!.login).toHaveBeenCalledWith({ email: "owner@example.com", password: "password" });
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/metrics?tab=latency"));
  });

  it("login rejects an unsafe external-style next target and falls back to dashboard root", async () => {
    navigation.search = new URLSearchParams({ next: "//evil.example/steal" });
    const user = userEvent.setup();
    render(<AuthScreen mode="login" />);
    await user.type(screen.getByLabelText("Email"), "owner@example.com");
    await user.type(screen.getByLabelText("Password"), "password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
  });

  it("invalid credentials stay on login and render the existing authentication error treatment", async () => {
    authState.current = makeAuth({ login: vi.fn().mockRejectedValue(new Error("Email or password is incorrect.")) });
    const user = userEvent.setup();
    render(<AuthScreen mode="login" />);
    await user.type(screen.getByLabelText("Email"), "owner@example.com");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Email or password is incorrect.");
    expect(navigation.replace).not.toHaveBeenCalled();
  });

  it("signup submits user and organization identity then restores the requested deep link", async () => {
    navigation.search = new URLSearchParams({ next: "/assistants" });
    const user = userEvent.setup();
    render(<AuthScreen mode="signup" />);
    await user.type(screen.getByLabelText("First name"), "Ada");
    await user.type(screen.getByLabelText("Last name"), "Owner");
    await user.type(screen.getByLabelText("Organization"), "Acalys Test");
    await user.type(screen.getByLabelText("Work Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "correct-horse-battery-staple");
    await user.click(screen.getByRole("button", { name: "Sign Up" }));
    expect(authState.current!.signup).toHaveBeenCalledWith({
      email: "ada@example.com",
      password: "correct-horse-battery-staple",
      firstName: "Ada",
      lastName: "Owner",
      organizationName: "Acalys Test",
    });
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/assistants"));
  });

  it("sends a newly signed-up unverified user to the dedicated verification step", async () => {
    navigation.search = new URLSearchParams({ next: "/assistants" });
    authState.current = makeAuth({ signup: vi.fn().mockResolvedValue(unverifiedSession) });
    const user = userEvent.setup();
    render(<AuthScreen mode="signup" />);
    await user.type(screen.getByLabelText("Organization"), "Acalys Test");
    await user.type(screen.getByLabelText("Work Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "correct-horse-battery-staple");
    await user.click(screen.getByRole("button", { name: "Sign Up" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/verify-email?next=%2Fassistants"));
  });

  it("signup failure leaves the form visible and reports the server error", async () => {
    authState.current = makeAuth({ signup: vi.fn().mockRejectedValue(new Error("An account with this email already exists.")) });
    const user = userEvent.setup();
    render(<AuthScreen mode="signup" />);
    await user.type(screen.getByLabelText("Organization"), "Acalys Test");
    await user.type(screen.getByLabelText("Work Email"), "existing@example.com");
    await user.type(screen.getByLabelText("Password"), "correct-horse-battery-staple");
    await user.click(screen.getByRole("button", { name: "Sign Up" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already exists");
    expect(screen.getByRole("heading", { name: "Create your account" })).toBeTruthy();
  });

  it("already authenticated auth screens redirect without rendering a second dashboard shell", async () => {
    authState.current = makeAuth({ status: "authenticated", session });
    navigation.search = new URLSearchParams({ next: "/tools" });
    render(<AuthScreen mode="login" />);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/tools"));
  });

  it("dashboard gating preserves pathname and query in the login next parameter", async () => {
    authState.current = makeAuth({ status: "unauthenticated", session: null });
    navigation.pathname = "/assistants";
    window.history.replaceState({}, "", "/assistants?folder=priority");
    render(<DashboardLayout>{child()}</DashboardLayout>);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/login?next=%2Fassistants%3Ffolder%3Dpriority"));
    expect(screen.queryByText("Protected content")).toBeNull();
  });

  it("keeps an unverified session out of the dashboard and preserves its destination", async () => {
    authState.current = makeAuth({ status: "authenticated", session: unverifiedSession });
    navigation.pathname = "/assistants";
    window.history.replaceState({}, "", "/assistants?folder=priority");
    render(<DashboardLayout>{child()}</DashboardLayout>);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/verify-email?next=%2Fassistants%3Ffolder%3Dpriority"));
    expect(screen.queryByText("Protected content")).toBeNull();
    expect(screen.queryByText("Sidebar")).toBeNull();
  });

  it("control-plane unavailable state uses the existing Acalys recovery screen and Retry action", async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    authState.current = makeAuth({ status: "unavailable", error: "Backend unavailable", refresh });
    navigation.pathname = "/assistants";
    const user = userEvent.setup();
    render(<DashboardLayout>{child()}</DashboardLayout>);
    expect(screen.getByRole("heading", { name: "Acalys control plane is unavailable" })).toBeTruthy();
    expect(screen.getByText("Backend unavailable")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Retry connection/i }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("authenticated dashboard state renders the original shell and protected page", () => {
    authState.current = makeAuth({ status: "authenticated", session });
    navigation.pathname = "/assistants";
    render(<DashboardLayout>{child()}</DashboardLayout>);
    expect(screen.getByText("Sidebar")).toBeTruthy();
    expect(screen.getByText("Protected content")).toBeTruthy();
    expect(navigation.replace).not.toHaveBeenCalled();
  });
});
