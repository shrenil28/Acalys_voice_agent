import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MfaStatus, SessionInfo } from "@/lib/api/auth";

/**
 * The two states that refuse every change, said before the customer hits one.
 *
 * Both rules live in the session guard on the server, which answers `EMAIL_NOT_VERIFIED` or
 * `MFA_ENROLLMENT_REQUIRED` to any mutating request. Without these banners the first anyone learns of
 * either is a save that fails with their work still in the form.
 */

const mocks = vi.hoisted(() => ({ resendVerification: vi.fn(), mfaStatus: vi.fn() }));
const authState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/auth")>();
  return { ...original, authApi: { ...original.authApi, ...mocks } };
});
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { AccountBanners } from "@/features/shell/AccountBanners";

function session(emailVerified: boolean, organizationId = "org_1"): SessionInfo {
  return {
    user: { id: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", emailVerified },
    organization: { id: organizationId, name: "Primary", slug: "primary" },
    role: "owner",
    permissions: ["*"],
    organizations: [{ id: organizationId, name: "Primary", slug: "primary", role: "owner" }],
    session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
  };
}

function status(overrides: Partial<MfaStatus> = {}): MfaStatus {
  return { enrolled: false, verifiedAt: null, backupCodesRemaining: 0, organizationRequiresMfa: false, ...overrides };
}

function signedIn(emailVerified: boolean, organizationId = "org_1") {
  authState.current = {
    status: "authenticated",
    session: session(emailVerified, organizationId),
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  mocks.mfaStatus.mockResolvedValue(status());
  mocks.resendVerification.mockResolvedValue({ ok: true, alreadyVerified: false });
});

describe("unconfirmed email", () => {
  it("says which address needs confirming while the account can still be read", async () => {
    signedIn(false);
    render(<AccountBanners />);

    const banner = await screen.findByText(/Confirm/);
    expect(banner.textContent).toContain("owner@example.com");
  });

  it("stays out of the way once the address is confirmed", async () => {
    signedIn(true);
    render(<AccountBanners />);

    await waitFor(() => expect(mocks.mfaStatus).toHaveBeenCalled());
    expect(screen.queryByText(/Confirm/)).toBeNull();
  });

  it("sends a new link on request and says so", async () => {
    signedIn(false);
    const user = userEvent.setup();
    render(<AccountBanners />);

    await user.click(await screen.findByRole("button", { name: "Resend link" }));

    await waitFor(() => expect(mocks.resendVerification).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("New link sent — check your inbox.")).not.toBeNull();
  });
});

describe("an organization that requires a second factor", () => {
  it("tells an unenrolled member what to do, with a way to do it", async () => {
    signedIn(true);
    mocks.mfaStatus.mockResolvedValue(status({ organizationRequiresMfa: true, enrolled: false }));
    render(<AccountBanners />);

    await waitFor(() => expect(screen.queryByText(/requires two-factor authentication/)).not.toBeNull());
    expect(screen.getByRole("link", { name: "Set up now" }).getAttribute("href")).toBe("/settings/security");
  });

  it("says nothing to a member who has already enrolled", async () => {
    signedIn(true);
    mocks.mfaStatus.mockResolvedValue(status({ organizationRequiresMfa: true, enrolled: true }));
    render(<AccountBanners />);

    await waitFor(() => expect(mocks.mfaStatus).toHaveBeenCalled());
    expect(screen.queryByText(/requires two-factor authentication/)).toBeNull();
  });

  it("says nothing where the organization does not require one", async () => {
    signedIn(true);
    render(<AccountBanners />);

    await waitFor(() => expect(mocks.mfaStatus).toHaveBeenCalled());
    expect(screen.queryByText(/requires two-factor authentication/)).toBeNull();
  });

  it("does not leave the banner over an organization it was not asked about", async () => {
    // The answer belongs to the organization it was asked about. A reply that lands after the customer
    // has switched must not be shown over the organization they are now in.
    let settle!: (value: MfaStatus) => void;
    const pending = new Promise<MfaStatus>((resolve) => { settle = resolve; });
    mocks.mfaStatus.mockImplementationOnce(() => pending);
    signedIn(true, "org_1");
    const view = render(<AccountBanners />);

    signedIn(true, "org_2");
    mocks.mfaStatus.mockResolvedValue(status());
    view.rerender(<AccountBanners />);
    settle(status({ organizationRequiresMfa: true, enrolled: false }));

    await waitFor(() => expect(mocks.mfaStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/requires two-factor authentication/)).toBeNull();
  });

  it("stays quiet when the status cannot be read, since the server still enforces the rule", async () => {
    signedIn(true);
    mocks.mfaStatus.mockRejectedValue(new Error("The dashboard API did not respond in time."));
    render(<AccountBanners />);

    await waitFor(() => expect(mocks.mfaStatus).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/requires two-factor authentication/)).toBeNull();
  });
});
