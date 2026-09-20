import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Losing and resetting a password.
 *
 * The screen carries one rule the server also enforces: asking for a link says the same thing about a
 * registered address, an unknown one and a disabled account. A screen that said "no account with that
 * address" would hand back the customer list the route deliberately withholds, so the wording is pinned
 * here rather than left to whoever edits the copy next.
 */

const mocks = vi.hoisted(() => ({
  requestPasswordReset: vi.fn(),
  confirmPasswordReset: vi.fn(),
}));
const search = vi.hoisted(() => ({ current: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/reset-password",
  useSearchParams: () => search.current,
}));
vi.mock("next/image", () => ({ default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} /> }));
vi.mock("@/lib/api/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/auth")>();
  return { ...original, authApi: { ...original.authApi, ...mocks } };
});

import { ForgotPasswordScreen } from "@/features/auth/ForgotPasswordScreen";
import { ResetPasswordScreen } from "@/features/auth/ResetPasswordScreen";

const TOKEN = "rst_0123456789abcdef0123456789abcdef";

beforeEach(() => {
  search.current = new URLSearchParams();
  mocks.requestPasswordReset.mockResolvedValue({ ok: true });
  mocks.confirmPasswordReset.mockResolvedValue({ ok: true });
});

describe("requesting a reset link", () => {
  it("answers the same way for any address it was given", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<ForgotPasswordScreen />);
    await user.type(screen.getByLabelText("Email"), "member@example.com");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    const registered = (await screen.findByRole("status")).textContent;
    unmount();

    render(<ForgotPasswordScreen />);
    await user.type(screen.getByLabelText("Email"), "nobody@example.com");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    const unknown = (await screen.findByRole("status")).textContent;

    expect(registered).toEqual(unknown);
    expect(registered).toContain("If that address has an Acalys account");
  });

  it("never claims the address was or was not found", async () => {
    const user = userEvent.setup();
    render(<ForgotPasswordScreen />);
    await user.type(screen.getByLabelText("Email"), "member@example.com");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));

    const body = (await screen.findByRole("status")).textContent ?? "";
    expect(body).not.toMatch(/not found|no account|unknown address|isn't registered/i);
  });

  it("reports a refusal, such as the rate limit, rather than claiming a link was sent", async () => {
    mocks.requestPasswordReset.mockRejectedValue(new Error("Too many requests. Try again later."));
    const user = userEvent.setup();
    render(<ForgotPasswordScreen />);
    await user.type(screen.getByLabelText("Email"), "member@example.com");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));

    await waitFor(() => expect(screen.queryByText("Too many requests. Try again later.")).not.toBeNull());
    expect(screen.queryByText(/reset link is on its way/)).toBeNull();
  });
});

describe("choosing a new password", () => {
  it("asks for a fresh link when the URL carries no token", () => {
    render(<ResetPasswordScreen />);
    expect(screen.queryByLabelText("New password")).toBeNull();
    expect(screen.queryByRole("link", { name: "Request a new link" })).not.toBeNull();
  });

  it("submits the token from the link with the new password", async () => {
    search.current = new URLSearchParams(`token=${TOKEN}`);
    const user = userEvent.setup();
    render(<ResetPasswordScreen />);
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-password");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() =>
      expect(mocks.confirmPasswordReset).toHaveBeenCalledWith({ token: TOKEN, password: "a-long-enough-password" }),
    );
  });

  it("says every session ended and sends the customer to sign in", async () => {
    search.current = new URLSearchParams(`token=${TOKEN}`);
    const user = userEvent.setup();
    render(<ResetPasswordScreen />);
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-password");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() => expect(screen.queryByText("Password changed")).not.toBeNull());
    expect(screen.queryByRole("link", { name: "Sign in" })).not.toBeNull();
  });

  it("does not spend the single-use token on a typo in the confirmation", async () => {
    search.current = new URLSearchParams(`token=${TOKEN}`);
    const user = userEvent.setup();
    render(<ResetPasswordScreen />);
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-passwore");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() => expect(screen.queryByText("Those two passwords do not match.")).not.toBeNull());
    expect(mocks.confirmPasswordReset).not.toHaveBeenCalled();
  });

  it("states the length rule before spending the token on a password the server would refuse", async () => {
    search.current = new URLSearchParams(`token=${TOKEN}`);
    const user = userEvent.setup();
    render(<ResetPasswordScreen />);
    await user.type(screen.getByLabelText("New password"), "short");
    await user.type(screen.getByLabelText("Confirm new password"), "short");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() => expect(screen.queryByText(/at least 12 characters/)).not.toBeNull());
    expect(mocks.confirmPasswordReset).not.toHaveBeenCalled();
  });

  it("never writes the new password or the token to browser storage", async () => {
    search.current = new URLSearchParams(`token=${TOKEN}`);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const user = userEvent.setup();
    render(<ResetPasswordScreen />);
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-password");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() => expect(screen.queryByText("Password changed")).not.toBeNull());
    const written = setItem.mock.calls.map(([, value]) => String(value)).join(" ");
    expect(written).not.toContain(TOKEN);
    expect(written).not.toContain("a-long-enough-password");
    setItem.mockRestore();
  });
});
