import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MfaStatus } from "@/lib/api/auth";

/**
 * Settings → Security: the password and the second factor.
 *
 * Two things here are returned exactly once by the server and are unrecoverable afterwards -- the TOTP
 * secret and the recovery codes. The rule they impose on this screen is that neither may reach browser
 * storage: this origin's storage has already leaked secrets twice in this codebase, and a shared secret
 * any script can read is not a second factor.
 */

const mocks = vi.hoisted(() => ({
  changePassword: vi.fn(),
  mfaStatus: vi.fn(),
  beginMfaEnrollment: vi.fn(),
  confirmMfaEnrollment: vi.fn(),
  disableMfa: vi.fn(),
}));
const authState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("next/navigation", () => ({ usePathname: () => "/settings/security" }));
vi.mock("@/lib/api/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/auth")>();
  return { ...original, authApi: { ...original.authApi, ...mocks } };
});
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { SecurityView } from "@/features/settings/SecurityView";

const SECRET = "JBSWY3DPEHPK3PXPJBSW";
const BACKUP_CODES = ["AAAABBBBCC", "DDDDEEEEFF", "GGGGHHHHII"];

function status(overrides: Partial<MfaStatus> = {}): MfaStatus {
  return { enrolled: false, verifiedAt: null, backupCodesRemaining: 0, organizationRequiresMfa: false, ...overrides };
}

beforeEach(() => {
  authState.current = { status: "authenticated", session: null, error: null, refresh: vi.fn().mockResolvedValue(undefined) };
  mocks.mfaStatus.mockResolvedValue(status());
  mocks.beginMfaEnrollment.mockResolvedValue({ secret: SECRET, otpauthUri: `otpauth://totp/Acalys:owner@example.com?secret=${SECRET}&issuer=Acalys` });
  mocks.confirmMfaEnrollment.mockResolvedValue({ backupCodes: BACKUP_CODES });
  mocks.disableMfa.mockResolvedValue({ ok: true });
  mocks.changePassword.mockResolvedValue({ ok: true });
});

describe("changing a password", () => {
  it("sends the current password with the new one and clears the form", async () => {
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.type(screen.getByLabelText("Current password"), "old-password-here");
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-password");
    await user.click(screen.getByRole("button", { name: "Change password" }));

    await waitFor(() =>
      expect(mocks.changePassword).toHaveBeenCalledWith({
        currentPassword: "old-password-here",
        newPassword: "a-long-enough-password",
      }),
    );
    expect((screen.getByLabelText("Current password") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("New password") as HTMLInputElement).value).toBe("");
  });

  it("refuses a mismatched confirmation without sending the current password anywhere", async () => {
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.type(screen.getByLabelText("Current password"), "old-password-here");
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-passwore");
    await user.click(screen.getByRole("button", { name: "Change password" }));

    await waitFor(() => expect(screen.queryByText("Those two passwords do not match.")).not.toBeNull());
    expect(mocks.changePassword).not.toHaveBeenCalled();
  });

  it("says the other sessions were signed out, because they were", async () => {
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.type(screen.getByLabelText("Current password"), "old-password-here");
    await user.type(screen.getByLabelText("New password"), "a-long-enough-password");
    await user.type(screen.getByLabelText("Confirm new password"), "a-long-enough-password");
    await user.click(screen.getByRole("button", { name: "Change password" }));

    await waitFor(() => expect(screen.queryByText(/Other sessions were signed out/)).not.toBeNull());
  });
});

describe("enrolling a second factor", () => {
  it("shows the setup key only after the customer asks to enrol", async () => {
    const user = userEvent.setup();
    render(<SecurityView />);

    await waitFor(() => expect(screen.queryByText(/^Off\./)).not.toBeNull());
    expect(screen.queryByText(SECRET)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Set up two-factor" }));
    await waitFor(() => expect(screen.queryByText(SECRET)).not.toBeNull());
  });

  it("confirms with the code from the app and then shows the recovery codes once", async () => {
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.click(await screen.findByRole("button", { name: "Set up two-factor" }));
    await user.type(await screen.findByLabelText("Code from your app"), "123456");
    mocks.mfaStatus.mockResolvedValue(status({ enrolled: true, backupCodesRemaining: BACKUP_CODES.length }));
    await user.click(screen.getByRole("button", { name: "Turn on" }));

    await waitFor(() => expect(mocks.confirmMfaEnrollment).toHaveBeenCalledWith("123456"));
    for (const code of BACKUP_CODES) {
      expect(screen.queryByText(code)).not.toBeNull();
    }
    // The secret has done its job and is not left on screen next to the codes that replace it.
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it("never writes the secret or the recovery codes to browser storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.click(await screen.findByRole("button", { name: "Set up two-factor" }));
    await user.type(await screen.findByLabelText("Code from your app"), "123456");
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(mocks.confirmMfaEnrollment).toHaveBeenCalled());

    const written = setItem.mock.calls.map(([name, value]) => `${String(name)} ${String(value)}`).join(" ");
    expect(written).not.toContain(SECRET);
    for (const code of BACKUP_CODES) {
      expect(written).not.toContain(code);
    }
    setItem.mockRestore();
  });

  it("keeps the setup key on screen when the code is refused, so the attempt can be repeated", async () => {
    mocks.confirmMfaEnrollment.mockRejectedValue(new Error("That code is not valid."));
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.click(await screen.findByRole("button", { name: "Set up two-factor" }));
    await user.type(await screen.findByLabelText("Code from your app"), "000000");
    await user.click(screen.getByRole("button", { name: "Turn on" }));

    await waitFor(() => expect(screen.queryByText("That code is not valid.")).not.toBeNull());
    expect(screen.queryByText(SECRET)).not.toBeNull();
    expect(screen.queryByText(BACKUP_CODES[0])).toBeNull();
  });

  it("re-reads the session after enrolling so an organization requirement stops refusing changes", async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    authState.current = { status: "authenticated", session: null, error: null, refresh };
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.click(await screen.findByRole("button", { name: "Set up two-factor" }));
    await user.type(await screen.findByLabelText("Code from your app"), "123456");
    await user.click(screen.getByRole("button", { name: "Turn on" }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

describe("turning a second factor off", () => {
  it("reports how many recovery codes are left while it is on", async () => {
    mocks.mfaStatus.mockResolvedValue(status({ enrolled: true, backupCodesRemaining: 7 }));
    render(<SecurityView />);

    await waitFor(() => expect(screen.queryByText(/7 recovery codes left/)).not.toBeNull());
  });

  it("requires a code, and never offers to turn it off without one", async () => {
    mocks.mfaStatus.mockResolvedValue(status({ enrolled: true, backupCodesRemaining: 10 }));
    const user = userEvent.setup();
    render(<SecurityView />);

    await user.click(await screen.findByRole("button", { name: "Turn off two-factor" }));
    expect(mocks.disableMfa).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Code from your app"), "123456");
    await user.click(screen.getByRole("button", { name: "Turn off" }));

    await waitFor(() => expect(mocks.disableMfa).toHaveBeenCalledWith("123456"));
  });

  it("says the organization requires it, so the refusals that follow make sense", async () => {
    mocks.mfaStatus.mockResolvedValue(status({ organizationRequiresMfa: true }));
    render(<SecurityView />);

    await waitFor(() => expect(screen.queryByText(/Your organization requires it/)).not.toBeNull());
  });
});
