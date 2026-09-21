"use client";

/**
 * The organization's roster, its outstanding invitations, and whether it requires a second factor —
 * read from the server, which owns every rule about them.
 *
 * This replaces a `localStorage` list that invented a single member from the browser's own profile.
 * Nothing it showed was true of the organization, an invitation "sent" from it reached no inbox, and
 * the list a customer saw depended on which browser they opened.
 *
 * The three reads travel together because they answer one question -- who may act here -- and a screen
 * showing members without the requirement that governs them would be telling half of it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrgRole } from "@/lib/api/auth";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import {
  organizationApi,
  type OrganizationInvitation,
  type OrganizationMember,
} from "@/lib/api/organization";

export type MembersStatus =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "forbidden" }
  | { kind: "ready" };

export type MembersState = {
  status: MembersStatus;
  members: OrganizationMember[];
  invitations: OrganizationInvitation[];
  requireMfa: boolean;
  /** The last refused action, kept beside the list rather than thrown away into a console. */
  actionError: string | null;
  busy: boolean;
  reload: () => void;
  clearActionError: () => void;
  invite: (email: string, role: OrgRole) => Promise<boolean>;
  resendInvitation: (invitationId: string) => Promise<boolean>;
  revokeInvitation: (invitationId: string) => Promise<boolean>;
  changeRole: (userId: string, role: OrgRole) => Promise<boolean>;
  removeMember: (userId: string) => Promise<boolean>;
  setRequireMfa: (requireMfa: boolean) => Promise<boolean>;
};

export function useOrganizationMembers(): MembersState {
  const [status, setStatus] = useState<MembersStatus>({ kind: "loading" });
  const [members, setMembers] = useState<OrganizationMember[]>([]);
  const [invitations, setInvitations] = useState<OrganizationInvitation[]>([]);
  const [requireMfa, setRequireMfaState] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  /**
   * Bumped by every mutation, so a list response that started BEFORE it can be recognised as stale.
   * Without this, a slow initial read landing after an invite overwrites the newer state and the
   * invitation the administrator just sent disappears until reload -- which reads as a silent failure.
   */
  const mutations = useRef(0);

  useEffect(() => {
    let disposed = false;
    const startedAtMutation = mutations.current;
    const controller = new AbortController();

    void (async () => {
      try {
        const [nextMembers, nextInvitations, security] = await Promise.all([
          organizationApi.listMembers({ signal: controller.signal }),
          organizationApi.listInvitations({ signal: controller.signal }),
          organizationApi.security({ signal: controller.signal }),
        ]);
        if (disposed || mutations.current !== startedAtMutation) return;
        setMembers(nextMembers);
        setInvitations(nextInvitations);
        setRequireMfaState(security.requireMfa);
        setStatus({ kind: "ready" });
      } catch (cause) {
        if (disposed || (cause instanceof Error && cause.name === "AbortError")) return;
        // A member without the permission is not an error to apologise for: the answer is that this
        // screen is not theirs, which the screen says plainly instead of showing an empty roster.
        if (cause instanceof AcalysApiError && cause.status === 403) {
          setStatus({ kind: "forbidden" });
          return;
        }
        setStatus({ kind: "error", message: messageOf(cause) });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [reloadToken]);

  const reload = useCallback(() => {
    mutations.current += 1;
    setReloadToken((token) => token + 1);
  }, []);

  /**
   * Every mutation ends in a reload rather than editing the local list.
   *
   * The server decides what an action did -- superseding a live invitation, ending sessions, refusing
   * the last owner's demotion -- so guessing the new state here would eventually show something that
   * did not happen.
   */
  const run = useCallback(async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      mutations.current += 1;
      setReloadToken((token) => token + 1);
      return true;
    } catch (cause) {
      setActionError(messageOf(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    status,
    members,
    invitations,
    requireMfa,
    actionError,
    busy,
    reload,
    clearActionError: useCallback(() => setActionError(null), []),
    invite: useCallback((email, role) => run(() => organizationApi.invite({ email: email.trim(), role })), [run]),
    resendInvitation: useCallback((id) => run(() => organizationApi.resendInvitation(id)), [run]),
    revokeInvitation: useCallback((id) => run(() => organizationApi.revokeInvitation(id)), [run]),
    changeRole: useCallback((userId, role) => run(() => organizationApi.changeMemberRole(userId, role)), [run]),
    removeMember: useCallback((userId) => run(() => organizationApi.removeMember(userId)), [run]),
    setRequireMfa: useCallback((next) => run(() => organizationApi.setSecurity({ requireMfa: next })), [run]),
  };
}
