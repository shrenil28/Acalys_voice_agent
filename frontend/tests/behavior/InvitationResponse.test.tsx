import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "@/lib/api/auth";

/**
 * Answering an invitation.
 *
 * Two properties matter here and are easy to get wrong. Accepting must not move the session: joining and
 * switching are different acts, and silently relocating someone loses the place they were working in.
 * And a refusal must not be narrated into something more specific than the server said -- it answers an
 * expired link, a withdrawn one and one addressed to somebody else identically, on purpose.
 */

const mocks = vi.hoisted(() => ({ acceptInvitation: vi.fn(), declineInvitation: vi.fn() }));
const search = vi.hoisted(() => ({ current: new URLSearchParams() }));
const navigation = vi.hoisted(() => ({ replace: vi.fn() }));
const authState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/invitations/accept",
  useSearchParams: () => search.current,
}));
vi.mock("@/lib/api/organization", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/organization")>();
  return { ...original, organizationApi: { ...original.organizationApi, ...mocks } };
});
vi.mock("@/features/auth/AuthProvider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/auth/AuthProvider")>();
  return { ...original, useAuth: () => authState.current! };
});

import { InvitationResponseView } from "@/features/settings/InvitationResponseView";

const TOKEN = "inv_0123456789abcdef0123456789abcdef";

const session: SessionInfo = {
  user: { id: "usr_9", email: "invitee@example.com", firstName: "In", lastName: "Vitee", emailVerified: true },
  organization: { id: "org_1", name: "Home Org", slug: "home" },
  role: "owner",
  permissions: ["*"],
  organizations: [{ id: "org_1", name: "Home Org", slug: "home", role: "owner" }],
  session: { id: "sess_01abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z", idleExpiresAt: "2030-01-01T00:00:00.000Z" },
};

function auth(overrides: Record<string, unknown> = {}) {
  authState.current = {
    status: "authenticated",
    session,
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
    switchOrganization: vi.fn().mockResolvedValue(session),
    ...overrides,
  };
  return authState.current;
}

beforeEach(() => {
  search.current = new URLSearchParams(`token=${TOKEN}`);
  navigation.replace.mockReset();
  mocks.acceptInvitation.mockResolvedValue({ ok: true, organization: { id: "org_2", name: "New Team" }, role: "editor" });
  mocks.declineInvitation.mockResolvedValue({ ok: true });
  auth();
});

describe("accepting", () => {
  it("sends the token from the link and reports the organization joined", async () => {
    const user = userEvent.setup();
    render(<InvitationResponseView />);

    await user.click(screen.getByRole("button", { name: "Accept invitation" }));

    await waitFor(() => expect(mocks.acceptInvitation).toHaveBeenCalledWith(TOKEN));
    expect(screen.queryByText("You have joined New Team")).not.toBeNull();
    expect(screen.queryByText(/editor/)).not.toBeNull();
  });

  it("leaves the customer where they were working, and offers the move", async () => {
    const state = auth();
    const user = userEvent.setup();
    render(<InvitationResponseView />);

    await user.click(screen.getByRole("button", { name: "Accept invitation" }));
    await waitFor(() => expect(screen.queryByText("You have joined New Team")).not.toBeNull());

    // Joining does not switch: the session is re-read so the switcher lists the new organization, and
    // moving into it stays an explicit act.
    expect(state.switchOrganization).not.toHaveBeenCalled();
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(screen.queryByText(/still working in Home Org/)).not.toBeNull();
    expect(state.refresh).toHaveBeenCalled();
  });

  it("switches only when asked to", async () => {
    const state = auth();
    const user = userEvent.setup();
    render(<InvitationResponseView />);

    await user.click(screen.getByRole("button", { name: "Accept invitation" }));
    await user.click(await screen.findByRole("button", { name: "Switch to New Team" }));

    await waitFor(() => expect(state.switchOrganization).toHaveBeenCalledWith("org_2"));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
  });

  it("repeats the server's refusal without inventing a reason for it", async () => {
    mocks.acceptInvitation.mockRejectedValue(new Error("That invitation is no longer valid."));
    const user = userEvent.setup();
    render(<InvitationResponseView />);

    await user.click(screen.getByRole("button", { name: "Accept invitation" }));

    await waitFor(() => expect(screen.queryByText("That invitation is no longer valid.")).not.toBeNull());
    // It names the account signed in, because opening the link as the wrong person is the one cause the
    // customer can act on -- without claiming that is what happened.
    expect(screen.queryByText(/invitee@example.com/)).not.toBeNull();
  });
});

describe("declining", () => {
  it("tells the server and says the link is finished", async () => {
    const user = userEvent.setup();
    render(<InvitationResponseView />);

    await user.click(screen.getByRole("button", { name: "Decline" }));

    await waitFor(() => expect(mocks.declineInvitation).toHaveBeenCalledWith(TOKEN));
    expect(screen.queryByText("Invitation declined")).not.toBeNull();
    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
  });
});

describe("a link with no token", () => {
  it("explains rather than sending an empty answer", () => {
    search.current = new URLSearchParams();
    render(<InvitationResponseView />);

    expect(screen.queryByText(/link is incomplete/)).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Accept invitation" })).toBeNull();
    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
  });
});
