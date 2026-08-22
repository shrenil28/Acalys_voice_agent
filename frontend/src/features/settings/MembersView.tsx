"use client";

/**
 * Settings → Members. The org roster plus the invite dialog.
 */

import { useState } from "react";
import { PlusCircle, Search, Trash2, UserPlus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { MEMBER_ROLES } from "./integrations-data";
import { SETTINGS_INPUT, SettingsHeader } from "./SettingsShell";
import { useSettings } from "@/features/settings/use-settings";

export function MembersView() {
  const { settings, hydrated, invite, revokeInvitation } = useSettings();
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(false);

  const q = query.trim().toLowerCase();
  const matches = q
    ? settings.members.filter(
        (m) => m.email.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
      )
    : settings.members;

  return (
    <>
      <SettingsHeader title="Members" />

      <div className="hide-scrollbar grow overflow-y-auto p-4">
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
            <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-1">
              <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-white/60">
                Ctrl
              </kbd>
              <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-white/60">
                F
              </kbd>
            </span>
          </div>
          <button
            type="button"
            onClick={() => setInviting(true)}
            className="flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <UserPlus className="h-4 w-4" />
            Add Member
          </button>
        </div>

        <div className="grid grid-cols-[1fr_240px_140px] border-b border-zinc-800 px-3 py-2.5 text-sm text-white/50">
          <span>Email</span>
          <span>Name</span>
          <span>Role</span>
        </div>

        {hydrated
          ? matches.map((member) => (
              <div
                key={member.id}
                className="grid grid-cols-[1fr_240px_140px] items-center px-3 py-3 text-sm"
              >
                <span className="truncate text-white/85">{member.email}</span>
                <span className="truncate text-white/85">{member.name}</span>
                <span className="capitalize text-white/85">{member.role}</span>
              </div>
            ))
          : null}

        {hydrated && matches.length === 0 ? (
          <p className="py-12 text-center text-sm text-white/40">No members match your search.</p>
        ) : null}

        {settings.invitations.length > 0 ? (
          <div className="mt-8">
            <h2 className="mb-2 text-sm font-semibold text-white">Pending invitations</h2>
            <ul className="space-y-2">
              {settings.invitations.map((invitation) => (
                <li
                  key={invitation.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-white/85">
                    {invitation.email}
                  </span>
                  <span className="shrink-0 text-sm capitalize text-white/45">{invitation.role}</span>
                  <button
                    type="button"
                    aria-label={`Revoke invitation for ${invitation.email}`}
                    onClick={() => revokeInvitation(invitation.id)}
                    className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {inviting ? (
        <InviteDialog
          invitations={settings.invitations}
          onClose={() => setInviting(false)}
          onInvite={invite}
          onRevoke={revokeInvitation}
        />
      ) : null}
    </>
  );
}

function InviteDialog({
  invitations,
  onClose,
  onInvite,
  onRevoke,
}: {
  invitations: { id: string; email: string; role: string }[];
  onClose: () => void;
  onInvite: (email: string, role: string) => void;
  onRevoke: (id: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("admin");

  const add = () => {
    if (email.trim() === "") return;
    onInvite(email.trim(), role);
    setEmail("");
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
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
              Add people to your organization and collaborate with them.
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
            <span className="mb-2 block text-sm font-medium text-white">Invite Users</span>
            <input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  add();
                }
              }}
              type="email"
              placeholder="username@example.com"
              aria-label="Invite Users"
              className={SETTINGS_INPUT}
            />
          </div>
          <div className="w-[130px] shrink-0">
            <span className="mb-2 block text-sm font-medium text-white">Role</span>
            <FilterSelect
              value={role}
              options={MEMBER_ROLES}
              placeholder="Role"
              clearable={false}
              triggerClassName="h-10"
              onChange={(v) => v && setRole(v)}
            />
          </div>
          <button
            type="button"
            aria-label="Add invitation"
            onClick={add}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
          >
            <PlusCircle className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-6 text-sm font-semibold text-white">All</p>

        <div className="min-h-[120px] flex-1">
          {invitations.length === 0 ? (
            <p className="py-10 text-center text-sm text-white/40">No Invitations Yet</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {invitations.map((invitation) => (
                <li
                  key={invitation.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-3 py-2.5"
                >
                  <span className="min-w-0 flex-1 truncate text-sm text-white/85">
                    {invitation.email}
                  </span>
                  <span className="shrink-0 text-sm capitalize text-white/45">{invitation.role}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${invitation.email}`}
                    onClick={() => onRevoke(invitation.id)}
                    className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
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
            Cancel
          </button>
          <button
            type="button"
            disabled={invitations.length === 0 && email.trim() === ""}
            onClick={() => {
              add();
              onClose();
            }}
            className={cn(
              "h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500",
              "disabled:cursor-not-allowed disabled:opacity-40",
            )}
          >
            Invite
          </button>
        </div>
      </div>
    </div>
  );
}
