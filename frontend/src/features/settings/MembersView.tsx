"use client";

/**
 * Settings → Members. The organization's roster, its invitations, and the rule about second factors.
 *
 * Server-backed since production readiness R3 slice 7. What stood here before was a `localStorage`
 * list seeded with the browser's own profile: the roster was fiction, an invitation "sent" from it
 * reached no inbox, and two browsers signed into the same organization disagreed about who was in it.
 *
 * The rules shown are the server's and are enforced there. They are reflected here so an administrator
 * is not surprised by a refusal -- the last owner cannot be demoted or removed, only an owner grants or
 * withdraws ownership, only an owner requires a second factor -- and every action is re-read from the
 * server afterwards rather than guessed at locally.
 */

import { useMemo, useState } from "react";
import { Loader2, PlusCircle, Search, ShieldCheck, Trash2, UserPlus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { useAuth } from "@/features/auth/AuthProvider";
import type { OrgRole } from "@/lib/api/auth";
import type { OrganizationInvitation, OrganizationMember } from "@/lib/api/organization";
import { SETTINGS_INPUT, SettingsHeader } from "./SettingsShell";
import { useOrganizationMembers } from "./use-members";

/** The five roles the server accepts. Ownership is offered only to someone who already holds it. */
const ROLE_OPTIONS = [
  { id: "owner", label: "Owner" },
  { id: "admin", label: "Admin" },
  { id: "editor", label: "Editor" },
  { id: "viewer", label: "Viewer" },
  { id: "billing", label: "Billing" },
] as const;

const INVITATION_STATE_LABEL: Record<OrganizationInvitation["state"], string> = {
  pending: "Pending",
  accepted: "Accepted",
  declined: "Declined",
  revoked: "Withdrawn",
  expired: "Expired",
};

function displayName(member: OrganizationMember): string {
  return `${member.firstName} ${member.lastName}`.trim() || member.email;
}

export function MembersView() {
  const auth = useAuth();
  const organization = useOrganizationMembers();
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState<OrganizationMember | null>(null);

  const permissions = auth.session?.permissions ?? [];
  const canWrite = permissions.includes("*") || permissions.includes("member:write");
  const isOwner = auth.session?.role === "owner";
  const currentUserId = auth.session?.user.id ?? null;

  const owners = organization.members.filter((member) => member.role === "owner").length;
  const q = query.trim().toLowerCase();
  const matches = useMemo(() => (
    q
      ? organization.members.filter((member) =>
          member.email.toLowerCase().includes(q) || displayName(member).toLowerCase().includes(q))
      : organization.members
  ), [organization.members, q]);

  const pending = organization.invitations.filter((invitation) => invitation.state === "pending");
  const answered = organization.invitations.filter((invitation) => invitation.state !== "pending");

  if (organization.status.kind === "forbidden") {
    return (
      <>
        <SettingsHeader title="Members" />
        <div className="grow p-4">
          <p className="rounded-lg border border-zinc-800 bg-neutral-900/40 p-6 text-sm text-white/60">
            Managing members is limited to owners and admins. Ask one of them if you need someone added or
            their role changed.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <SettingsHeader title="Members" />

      <div className="hide-scrollbar grow overflow-y-auto p-4">
        {organization.status.kind === "error" ? (
          <p role="alert" className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {organization.status.message}{" "}
            <button type="button" onClick={organization.reload} className="cursor-pointer underline underline-offset-2">
              Try again
            </button>
          </p>
        ) : null}

        {organization.actionError ? (
          <p role="alert" className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {organization.actionError}{" "}
            <button type="button" onClick={organization.clearActionError} className="cursor-pointer underline underline-offset-2">
              Dismiss
            </button>
          </p>
        ) : null}

        <div className="mb-4 flex items-center gap-3">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by email or name..."
              aria-label="Search members"
              className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 pl-9 pr-20 text-sm text-white outline-none transition-colors placeholder:text-white/40 focus:border-teal-500/60"
            />
          </div>
          {canWrite ? (
            <button
              type="button"
              onClick={() => setInviting(true)}
              className="flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <UserPlus className="h-4 w-4" />
              Add Member
            </button>
          ) : null}
        </div>

        <div className="grid grid-cols-[1fr_200px_150px_40px] border-b border-zinc-800 px-3 py-2.5 text-sm text-white/50">
          <span>Email</span>
          <span>Name</span>
          <span>Role</span>
          <span className="sr-only">Actions</span>
        </div>

        {organization.status.kind === "loading" ? (
          <p className="py-12 text-center text-sm text-white/40" role="status">Loading members…</p>
        ) : null}

        {organization.status.kind === "ready"
          ? matches.map((member) => {
              const self = member.userId === currentUserId;
              const lastOwner = member.role === "owner" && owners === 1;
              // Ownership is an owner's to give and to take away, and the organization must keep one.
              const mayEdit = canWrite && !self && !lastOwner && (isOwner || member.role !== "owner");
              return (
                <div
                  key={member.userId}
                  className="grid grid-cols-[1fr_200px_150px_40px] items-center border-b border-zinc-800/60 px-3 py-3 text-sm"
                >
                  <span className="truncate text-white/85">
                    {member.email}
                    {self ? <span className="ml-2 text-xs text-white/40">You</span> : null}
                  </span>
                  <span className="truncate text-white/85">{displayName(member)}</span>
                  {mayEdit ? (
                    <FilterSelect
                      value={member.role}
                      // An admin cannot hand out ownership, so it is not offered to them.
                      options={isOwner ? ROLE_OPTIONS : ROLE_OPTIONS.filter((role) => role.id !== "owner")}
                      // Named per row: several of these sit in one list, and "Role" three times over tells
                      // a screen reader nothing about which member is being changed.
                      placeholder={`Role for ${member.email}`}
                      clearable={false}
                      triggerClassName="h-8"
                      onChange={(next) => {
                        if (next && next !== member.role) void organization.changeRole(member.userId, next as OrgRole);
                      }}
                    />
                  ) : (
                    <span
                      className="capitalize text-white/85"
                      title={
                        lastOwner
                          ? "An organization keeps at least one owner."
                          : self
                            ? "Ask another owner to change your own role."
                            : undefined
                      }
                    >
                      {member.role}
                    </span>
                  )}
                  {mayEdit ? (
                    <button
                      type="button"
                      aria-label={`Remove ${member.email}`}
                      onClick={() => setConfirmRemoval(member)}
                      className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  ) : (
                    <span />
                  )}
                </div>
              );
            })
          : null}

        {organization.status.kind === "ready" && matches.length === 0 ? (
          <p className="py-12 text-center text-sm text-white/40">No members match your search.</p>
        ) : null}

        {pending.length > 0 ? (
          <div className="mt-8">
            <h2 className="mb-2 text-sm font-semibold text-white">Pending invitations</h2>
            <ul className="space-y-2">
              {pending.map((invitation) => (
                <li
                  key={invitation.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-white/85">{invitation.email}</span>
                  <span className="shrink-0 text-sm capitalize text-white/45">{invitation.role}</span>
                  <span className="shrink-0 text-xs text-white/35">
                    Expires {new Date(invitation.expiresAt).toLocaleDateString()}
                  </span>
                  {canWrite ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void organization.resendInvitation(invitation.id)}
                        disabled={organization.busy}
                        className="shrink-0 cursor-pointer rounded-md border border-zinc-700 px-2.5 py-1 text-xs font-medium text-white/80 transition-colors hover:bg-white/5 disabled:opacity-50"
                      >
                        Resend
                      </button>
                      <button
                        type="button"
                        aria-label={`Withdraw invitation for ${invitation.email}`}
                        onClick={() => void organization.revokeInvitation(invitation.id)}
                        disabled={organization.busy}
                        className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-50"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {answered.length > 0 ? (
          <div className="mt-8">
            <h2 className="mb-2 text-sm font-semibold text-white">Earlier invitations</h2>
            <ul className="space-y-1.5">
              {answered.map((invitation) => (
                <li key={invitation.id} className="flex items-center gap-3 px-1 text-sm text-white/45">
                  <span className="min-w-0 flex-1 truncate">{invitation.email}</span>
                  <span className="shrink-0 capitalize">{invitation.role}</span>
                  <span className="shrink-0 w-24 text-right">{INVITATION_STATE_LABEL[invitation.state]}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <SecondFactorRequirement
          requireMfa={organization.requireMfa}
          canChange={isOwner}
          busy={organization.busy}
          ready={organization.status.kind === "ready"}
          onChange={(next) => void organization.setRequireMfa(next)}
        />
      </div>

      {inviting ? (
        <InviteDialog
          isOwner={isOwner}
          busy={organization.busy}
          onClose={() => setInviting(false)}
          onInvite={organization.invite}
          pending={pending}
          onRevoke={organization.revokeInvitation}
        />
      ) : null}

      {confirmRemoval ? (
        <ConfirmRemoval
          member={confirmRemoval}
          busy={organization.busy}
          onCancel={() => setConfirmRemoval(null)}
          onConfirm={async () => {
            const removed = await organization.removeMember(confirmRemoval.userId);
            if (removed) setConfirmRemoval(null);
          }}
        />
      ) : null}
    </>
  );
}

function SecondFactorRequirement({
  requireMfa,
  canChange,
  busy,
  ready,
  onChange,
}: {
  requireMfa: boolean;
  canChange: boolean;
  busy: boolean;
  ready: boolean;
  onChange: (next: boolean) => void;
}) {
  if (!ready) return null;

  return (
    <section className="mt-8 rounded-lg border border-zinc-800 bg-neutral-900/40 p-6">
      <h2 className="flex items-center gap-2 text-base font-semibold text-white">
        <ShieldCheck className="h-4 w-4 text-teal-400" aria-hidden />
        Require two-factor authentication
      </h2>
      <p className="mt-1 text-sm text-white/45">
        Members without a second factor can still sign in and read, and are refused every change until they
        enrol. Losing both an authenticator app and every recovery code cannot be undone by an administrator,
        so tell your team before turning this on.
      </p>
      <div className="mt-4 flex items-center gap-3">
        {canChange ? (
          <button
            type="button"
            role="switch"
            aria-checked={requireMfa}
            aria-label="Require two-factor authentication"
            disabled={busy}
            onClick={() => onChange(!requireMfa)}
            className={cn(
              "relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50",
              requireMfa ? "bg-teal-600" : "bg-zinc-700",
            )}
          >
            <span
              className={cn(
                "absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all",
                requireMfa ? "left-[22px]" : "left-0.5",
              )}
            />
          </button>
        ) : null}
        <span className="text-sm text-white/70">
          {requireMfa ? "Required for every member." : "Not required."}
          {canChange ? "" : " Only an owner can change this."}
        </span>
      </div>
    </section>
  );
}

function ConfirmRemoval({
  member,
  busy,
  onCancel,
  onConfirm,
}: {
  member: OrganizationMember;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Remove member"
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in w-full max-w-[460px] rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        <h2 className="text-base font-semibold text-white">Remove {member.email}?</h2>
        <p className="mt-2 text-sm text-white/55">
          They lose access to this organization immediately, and any session they have open here ends. Their
          other organizations are untouched, and an invitation can bring them back.
        </p>
        <div className="mt-5 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 cursor-pointer rounded-md border border-zinc-700 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-rose-600 px-4 text-sm font-medium text-white transition-colors hover:bg-rose-500 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Remove member
          </button>
        </div>
      </div>
    </div>
  );
}

function InviteDialog({
  isOwner,
  busy,
  pending,
  onClose,
  onInvite,
  onRevoke,
}: {
  isOwner: boolean;
  busy: boolean;
  pending: OrganizationInvitation[];
  onClose: () => void;
  onInvite: (email: string, role: OrgRole) => Promise<boolean>;
  onRevoke: (invitationId: string) => Promise<boolean>;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>("admin");
  const [sent, setSent] = useState<string | null>(null);

  const add = async () => {
    const address = email.trim();
    if (address === "") return;
    if (await onInvite(address, role)) {
      // Cleared rather than kept: the next invitation is a new address, and the sent one is now in the
      // list below, where it can be withdrawn.
      setEmail("");
      setSent(address);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Invite Members"
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in flex max-h-full w-full max-w-[540px] flex-col rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-white">Invite Members</h2>
            <p className="mt-1 text-sm text-white/45">
              They receive a link that only works from the address you enter, and only until it expires.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 flex items-end gap-3">
          <div className="min-w-0 flex-1">
            <label htmlFor="invite-email" className="mb-2 block text-sm font-medium text-white">
              Invite Users
            </label>
            <input
              id="invite-email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void add();
                }
              }}
              type="email"
              placeholder="username@example.com"
              className={SETTINGS_INPUT}
            />
          </div>
          <div className="w-[130px] shrink-0">
            <span className="mb-2 block text-sm font-medium text-white">Role</span>
            <FilterSelect
              value={role}
              options={isOwner ? ROLE_OPTIONS : ROLE_OPTIONS.filter((option) => option.id !== "owner")}
              placeholder="Role"
              clearable={false}
              triggerClassName="h-10"
              onChange={(v) => v && setRole(v as OrgRole)}
            />
          </div>
          <button
            type="button"
            aria-label="Add invitation"
            disabled={busy}
            onClick={() => void add()}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <PlusCircle className="h-5 w-5" />}
          </button>
        </div>

        {sent ? (
          <p role="status" className="mt-3 text-sm text-teal-300">
            Invitation sent to {sent}.
          </p>
        ) : null}

        <p className="mt-6 text-sm font-semibold text-white">Pending</p>

        <div className="min-h-[120px] flex-1">
          {pending.length === 0 ? (
            <p className="py-10 text-center text-sm text-white/40">No Invitations Yet</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {pending.map((invitation) => (
                <li
                  key={invitation.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-3 py-2.5"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-white/85">{invitation.email}</span>
                  <span className="shrink-0 text-sm capitalize text-white/45">{invitation.role}</span>
                  <button
                    type="button"
                    aria-label={`Withdraw invitation for ${invitation.email}`}
                    onClick={() => void onRevoke(invitation.id)}
                    disabled={busy}
                    className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-9 cursor-pointer rounded-md border border-zinc-700 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
