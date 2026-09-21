import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "@/lib/api/auth";
import type { OrganizationInvitation, OrganizationMember } from "@/lib/api/organization";

/**
 * Settings → Members, against the server.
 *
 * What stood here before was a `localStorage` roster seeded from the browser's own profile: the list was
 * fiction, an invitation "sent" from it reached no inbox, and two browsers signed into the same
 * organization disagreed about who belonged to it. These tests pin that the screen now reports what the
 * server says, and reflects the rules the server enforces rather than inventing permissive ones.
 */

const mocks = vi.hoisted(() => ({
  listMembers: vi.fn(),
  listInvitations: vi.fn(),
  security: vi.fn(),
  invite: vi.fn(),
  resendInvitation: vi.fn(),
  revokeInvitation: vi.fn(),
  changeMemberRole: vi.fn(),
  removeMember: vi.fn(),
  setSecurity: vi.fn(),
}));
const authState = vi.hoisted(() => ({ current: null as { session: SessionInfo | null; status: string } | null }));

vi.mock("next/navigation", () => ({ usePathname: () => "/settings/members" }));
vi.mock("@/lib/api/organization", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/organization")>();
  return { ...original, organizationApi: { ...original.organizationApi, ...mocks } };
});
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { AcalysApiError } from "@/lib/api/client";
import { MembersView } from "@/features/settings/MembersView";

function member(overrides: Partial<OrganizationMember> = {}): OrganizationMember {
  return {
    userId: "usr_2",
    email: "member@example.com",
    firstName: "Mem",
    lastName: "Ber",
    role: "editor",
    joinedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function invitation(overrides: Partial<OrganizationInvitation> = {}): OrganizationInvitation {
  return {
    id: "inv_1",
    email: "invited@example.com",
    role: "viewer",
    state: "pending",
    invitedByUserId: "usr_1",
    expiresAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function signedIn(role: SessionInfo["role"], permissions: string[]) {
  authState.current = {
    status: "authenticated",
    session: {
      user: { id: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", emailVerified: true },
      organization: { id: "org_1", name: "Primary", slug: "primary" },
      role,
      permissions,
      organizations: [{ id: "org_1", name: "Primary", slug: "primary", role }],
      session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
    },
  };
}

const OWNER_ROW = member({ userId: "usr_1", email: "owner@example.com", firstName: "Owner", lastName: "One", role: "owner" });

beforeEach(() => {
  signedIn("owner", ["*"]);
  mocks.listMembers.mockResolvedValue([OWNER_ROW, member()]);
  mocks.listInvitations.mockResolvedValue([]);
  mocks.security.mockResolvedValue({ requireMfa: false });
  mocks.invite.mockResolvedValue({ id: "inv_new" });
  mocks.resendInvitation.mockResolvedValue({ id: "inv_1" });
  mocks.revokeInvitation.mockResolvedValue({ ok: true });
  mocks.changeMemberRole.mockResolvedValue({ ok: true });
  mocks.removeMember.mockResolvedValue({ ok: true, endedSessions: 2 });
  mocks.setSecurity.mockResolvedValue({ requireMfa: true });
});

describe("the roster", () => {
  it("shows the organization's members from the server", async () => {
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());
    expect(mocks.listMembers).toHaveBeenCalled();
    expect(screen.queryByText("Mem Ber")).not.toBeNull();
  });

  it("writes no part of the roster to browser storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());
    const written = setItem.mock.calls.map(([name, value]) => `${String(name)} ${String(value)}`).join(" ");
    expect(written).not.toContain("member@example.com");
    setItem.mockRestore();
  });

  it("explains itself to someone without the permission instead of showing an empty organization", async () => {
    signedIn("viewer", ["assistant:read"]);
    mocks.listMembers.mockRejectedValue(new AcalysApiError(403, "FORBIDDEN", "Forbidden"));
    render(<MembersView />);

    await waitFor(() => expect(screen.queryByText(/limited to owners and admins/)).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Add Member" })).toBeNull();
  });

  it("reports a failed read rather than an empty roster", async () => {
    mocks.listMembers.mockRejectedValue(new Error("The dashboard API did not respond in time."));
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText(/did not respond in time/)).not.toBeNull());
  });
});

describe("roles", () => {
  it("changes a role through the server and re-reads the roster", async () => {
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Role for member@example.com" }));
    await user.click(screen.getByRole("option", { name: "Admin" }));

    await waitFor(() => expect(mocks.changeMemberRole).toHaveBeenCalledWith("usr_2", "admin"));
    await waitFor(() => expect(mocks.listMembers).toHaveBeenCalledTimes(2));
  });

  it("offers no way to demote or remove the last owner", async () => {
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("owner@example.com")).not.toBeNull());

    expect(screen.queryByRole("button", { name: "Role for owner@example.com" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove owner@example.com" })).toBeNull();
  });

  it("does not offer an admin the ownership they cannot grant", async () => {
    signedIn("admin", ["member:read", "member:write"]);
    mocks.listMembers.mockResolvedValue([OWNER_ROW, member()]);
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Role for member@example.com" }));
    expect(screen.queryByRole("option", { name: "Owner" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Admin" })).not.toBeNull();
  });

  it("surfaces a refusal instead of leaving the row looking changed", async () => {
    mocks.changeMemberRole.mockRejectedValue(new Error("An organization keeps at least one owner."));
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Role for member@example.com" }));
    await user.click(screen.getByRole("option", { name: "Viewer" }));

    await waitFor(() => expect(screen.queryByText("An organization keeps at least one owner.")).not.toBeNull());
  });
});

describe("removing a member", () => {
  it("asks first, and says what removal does", async () => {
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Remove member@example.com" }));
    const dialog = screen.getByRole("dialog", { name: "Remove member" });
    expect(within(dialog).queryByText(/any session they have open here ends/i)).not.toBeNull();
    expect(mocks.removeMember).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Remove member" }));
    await waitFor(() => expect(mocks.removeMember).toHaveBeenCalledWith("usr_2"));
  });

  it("keeps the dialog open when the server refuses", async () => {
    mocks.removeMember.mockRejectedValue(new Error("An organization keeps at least one owner."));
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Remove member@example.com" }));
    await user.click(within(screen.getByRole("dialog", { name: "Remove member" })).getByRole("button", { name: "Remove member" }));

    await waitFor(() => expect(screen.queryByText("An organization keeps at least one owner.")).not.toBeNull());
    expect(screen.queryByRole("dialog", { name: "Remove member" })).not.toBeNull();
  });
});

describe("invitations", () => {
  it("sends an invitation through the server and says which address it went to", async () => {
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Add Member" }));
    await user.type(screen.getByLabelText("Invite Users"), "new@example.com");
    await user.click(screen.getByRole("button", { name: "Add invitation" }));

    await waitFor(() => expect(mocks.invite).toHaveBeenCalledWith({ email: "new@example.com", role: "admin" }));
    expect(screen.queryByText("Invitation sent to new@example.com.")).not.toBeNull();
  });

  it("does not claim an invitation was sent when the server refused", async () => {
    mocks.invite.mockRejectedValue(new Error("Too many invitations. Try again later."));
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("member@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Add Member" }));
    await user.type(screen.getByLabelText("Invite Users"), "new@example.com");
    await user.click(screen.getByRole("button", { name: "Add invitation" }));

    await waitFor(() => expect(screen.queryByText("Too many invitations. Try again later.")).not.toBeNull());
    expect(screen.queryByText(/Invitation sent to/)).toBeNull();
  });

  it("lists what is outstanding, and can resend or withdraw it", async () => {
    mocks.listInvitations.mockResolvedValue([invitation()]);
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("invited@example.com")).not.toBeNull());

    await user.click(screen.getByRole("button", { name: "Resend" }));
    await waitFor(() => expect(mocks.resendInvitation).toHaveBeenCalledWith("inv_1"));

    await user.click(screen.getByRole("button", { name: "Withdraw invitation for invited@example.com" }));
    await waitFor(() => expect(mocks.revokeInvitation).toHaveBeenCalledWith("inv_1"));
  });

  it("keeps answered invitations visible rather than letting rows vanish", async () => {
    mocks.listInvitations.mockResolvedValue([
      invitation({ id: "inv_2", email: "gone@example.com", state: "declined" }),
    ]);
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText("gone@example.com")).not.toBeNull());
    expect(screen.queryByText("Declined")).not.toBeNull();
    // Nothing to answer: an invitation that is over cannot be resent or withdrawn.
    expect(screen.queryByRole("button", { name: "Resend" })).toBeNull();
  });
});

describe("requiring a second factor", () => {
  it("is an owner's switch, and says what it does to members without one", async () => {
    const user = userEvent.setup();
    render(<MembersView />);
    await waitFor(() => expect(screen.queryByText(/Require two-factor authentication/)).not.toBeNull());
    expect(screen.queryByText(/refused every change until they enrol/)).not.toBeNull();

    await user.click(screen.getByRole("switch", { name: "Require two-factor authentication" }));
    await waitFor(() => expect(mocks.setSecurity).toHaveBeenCalledWith({ requireMfa: true }));
  });

  it("is reported to an admin without offering them the switch", async () => {
    signedIn("admin", ["member:read", "member:write"]);
    mocks.security.mockResolvedValue({ requireMfa: true });
    render(<MembersView />);

    await waitFor(() => expect(screen.queryByText(/Required for every member/)).not.toBeNull());
    expect(screen.queryByRole("switch", { name: "Require two-factor authentication" })).toBeNull();
    expect(screen.queryByText(/Only an owner can change this/)).not.toBeNull();
  });
});
