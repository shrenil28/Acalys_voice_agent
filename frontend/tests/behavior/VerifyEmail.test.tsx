import { StrictMode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The page the confirmation link lands on.
 *
 * The token is single-use, so the most damaging mistake available here is submitting it twice: the
 * second submission is refused, and a customer who followed a perfectly good link is told it is
 * invalid. React mounts effects twice in development, which makes that a default behaviour rather
 * than an unlucky one.
 */

const mocks = vi.hoisted(() => ({
  verifyEmail: vi.fn(),
  resendVerification: vi.fn(),
  verifyEmailForDevelopment: vi.fn(),
}));
const search = vi.hoisted(() => ({ current: new URLSearchParams() }));
const navigation = vi.hoisted(() => ({ replace: vi.fn() }));
const authState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/verify-email",
  useSearchParams: () => search.current,
}));
vi.mock("next/image", () => ({ default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} /> }));
vi.mock("@/lib/api/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/auth")>();
  return { ...original, authApi: { ...original.authApi, ...mocks } };
});
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { VerifyEmailScreen } from "@/features/auth/VerifyEmailScreen";

const TOKEN = "evt_0123456789abcdef0123456789abcdef";

function auth(
  status: string,
  refresh = vi.fn().mockResolvedValue(undefined),
  emailVerified = false,
  logout = vi.fn().mockResolvedValue(undefined),
) {
  authState.current = {
    status,
    session: status === "authenticated" ? { user: { email: "owner@example.com", emailVerified } } : null,
    error: null,
    refresh,
    logout,
  };
  return refresh;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  navigation.replace.mockReset();
  search.current = new URLSearchParams(`token=${TOKEN}`);
  mocks.verifyEmail.mockResolvedValue({ ok: true, alreadyVerified: false });
  mocks.resendVerification.mockResolvedValue({ ok: true, alreadyVerified: false });
  mocks.verifyEmailForDevelopment.mockResolvedValue({ ok: true, alreadyVerified: false });
  auth("unauthenticated");
});

describe("confirming an email address", () => {
  it("submits the token from the link exactly once", async () => {
    auth("authenticated");
    // Rendered the way development runs it: StrictMode mounts, unmounts and remounts, so an effect
    // without an explicit guard submits the single-use token twice and burns it.
    render(
      <StrictMode>
        <VerifyEmailScreen />
      </StrictMode>,
    );

    await waitFor(() => expect(screen.queryByText("Email confirmed")).not.toBeNull());
    expect(mocks.verifyEmail).toHaveBeenCalledTimes(1);
    expect(mocks.verifyEmail).toHaveBeenCalledWith(TOKEN);
  });

  it("re-reads the session so the banner and the refusals go away without signing in again", async () => {
    const refresh = auth("authenticated");
    render(<VerifyEmailScreen />);

    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("renders a dedicated second step for a signed-in unverified user", () => {
    search.current = new URLSearchParams({ next: "/assistants" });
    auth("authenticated");
    render(<VerifyEmailScreen />);

    expect(screen.getByRole("heading", { name: "Verify your email" })).toBeTruthy();
    expect(screen.getByText(/owner@example.com/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send me a new link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "I’ve verified my email" })).toBeTruthy();
  });

  it("signs out before returning an unverified user to sign in", async () => {
    search.current = new URLSearchParams({ next: "/assistants" });
    const logout = vi.fn().mockResolvedValue(undefined);
    auth("authenticated", undefined, false, logout);
    const user = userEvent.setup();
    render(<VerifyEmailScreen />);

    await user.click(screen.getByRole("button", { name: "Back to sign in" }));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
    expect(navigation.replace).toHaveBeenCalledWith("/login");
  });

  it("offers a simulated verify action instead of email delivery in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    search.current = new URLSearchParams({ next: "/assistants" });
    const refresh = auth("authenticated");
    const user = userEvent.setup();
    render(<VerifyEmailScreen />);

    expect(screen.getByText(/Development mode/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send me a new link" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Verify email" }));
    await waitFor(() => expect(mocks.verifyEmailForDevelopment).toHaveBeenCalledTimes(1));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("opens the requested dashboard destination when the session becomes verified", async () => {
    search.current = new URLSearchParams({ next: "/assistants" });
    auth("authenticated", undefined, true);
    render(<VerifyEmailScreen />);

    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/assistants"));
  });

  it("treats a second click on an already-confirmed link as confirmation, not failure", async () => {
    mocks.verifyEmail.mockResolvedValue({ ok: true, alreadyVerified: true });
    render(<VerifyEmailScreen />);

    await waitFor(() => expect(screen.queryByText("Email confirmed")).not.toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains an incomplete link instead of submitting nothing", () => {
    search.current = new URLSearchParams();
    render(<VerifyEmailScreen />);

    expect(mocks.verifyEmail).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeNull();
  });

  it("offers a new link to a signed-in customer whose link expired", async () => {
    mocks.verifyEmail.mockRejectedValue(new Error("That link is no longer valid."));
    auth("authenticated");
    const user = userEvent.setup();
    render(<VerifyEmailScreen />);

    const resend = await screen.findByRole("button", { name: "Send me a new link" });
    await user.click(resend);

    await waitFor(() => expect(mocks.resendVerification).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Check your inbox for the new link.")).not.toBeNull();
  });

  it("sends a signed-out customer to sign in, since a new link needs a session", async () => {
    mocks.verifyEmail.mockRejectedValue(new Error("That link is no longer valid."));
    render(<VerifyEmailScreen />);

    await waitFor(() => expect(screen.queryByText("That link did not work")).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Send me a new link" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign in to request a new link" })).not.toBeNull();
  });
});
