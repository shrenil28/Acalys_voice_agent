"use client";

/**
 * Answering an invitation, from the link in the message.
 *
 * This screen needs a session and nothing more: the invitee is not a member of the organization yet,
 * which is the entire point. Authorization is holding the token AND the address it was sent to, and
 * the server checks both -- so a signed-in stranger with a copied link is refused, and told the same
 * thing as someone holding an expired one, because saying which would confirm the invitation exists.
 *
 * Accepting does not move the session. Joining and switching are different acts, and silently moving
 * someone out of the organization they were working in would lose their place.
 */

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/features/auth/AuthProvider";
import { messageOf } from "@/lib/api/client";
import { organizationApi } from "@/lib/api/organization";

type Outcome =
  | { kind: "open" }
  | { kind: "accepted"; organization: string; organizationId: string; role: string }
  | { kind: "declined" }
  | { kind: "refused"; message: string };

const CARD = "w-full max-w-[520px] rounded-xl border border-zinc-800 bg-neutral-900/40 p-6";
const PRIMARY =
  "flex h-9 cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-default disabled:opacity-50";
const QUIET =
  "flex h-9 cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-700 px-4 text-sm font-medium text-white/80 transition-colors hover:bg-white/5 disabled:cursor-default disabled:opacity-50";

export function InvitationResponseView() {
  const search = useSearchParams();
  const router = useRouter();
  const auth = useAuth();
  const token = search.get("token");
  const [outcome, setOutcome] = useState<Outcome>({ kind: "open" });
  const [busy, setBusy] = useState(false);

  async function respond(answer: "accept" | "decline") {
    if (busy || !token) return;
    setBusy(true);
    try {
      if (answer === "decline") {
        await organizationApi.declineInvitation(token);
        setOutcome({ kind: "declined" });
        return;
      }
      const result = await organizationApi.acceptInvitation(token);
      setOutcome({
        kind: "accepted",
        organization: result.organization.name,
        organizationId: result.organization.id,
        role: result.role,
      });
      // The session still belongs to whichever organization it was already in, but it now lists one
      // more, so the switcher has to be told.
      await auth.refresh().catch(() => undefined);
    } catch (cause) {
      setOutcome({ kind: "refused", message: messageOf(cause) });
    } finally {
      setBusy(false);
    }
  }

  async function switchToOrganization(organizationId: string) {
    if (busy) return;
    setBusy(true);
    try {
      await auth.switchOrganization(organizationId);
      router.replace("/");
    } catch (cause) {
      setOutcome({ kind: "refused", message: messageOf(cause) });
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <Frame title="Invitation">
        <p className="text-sm text-white/60">
          That link is incomplete. Open the invitation link from your inbox again, or ask whoever invited
          you to send another.
        </p>
      </Frame>
    );
  }

  if (outcome.kind === "accepted") {
    return (
      <Frame title={`You have joined ${outcome.organization}`}>
        <p className="text-sm text-white/60">
          You are a <span className="capitalize text-white/85">{outcome.role}</span> there. You are still
          working in {auth.session?.organization.name ?? "your current organization"} until you switch.
        </p>
        <div className="mt-5 flex items-center gap-3">
          <button type="button" disabled={busy} onClick={() => void switchToOrganization(outcome.organizationId)} className={PRIMARY}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Switch to {outcome.organization}
          </button>
          <Link href="/" className={QUIET}>
            Stay where I am
          </Link>
        </div>
      </Frame>
    );
  }

  if (outcome.kind === "declined") {
    return (
      <Frame title="Invitation declined">
        <p className="text-sm text-white/60">
          Nothing was shared with you, and the link no longer works. Whoever invited you can send another.
        </p>
        <div className="mt-5">
          <Link href="/" className={PRIMARY}>
            Go to the dashboard
          </Link>
        </div>
      </Frame>
    );
  }

  if (outcome.kind === "refused") {
    return (
      <Frame title="That invitation cannot be used">
        <p role="alert" className="text-sm text-rose-200">{outcome.message}</p>
        <p className="mt-3 text-sm text-white/60">
          An invitation works only from the address it was sent to, only once, and only until it expires.
          You are signed in as {auth.session?.user.email ?? "this account"} — if the invitation went to a
          different address, sign in as that one and open the link again.
        </p>
        <div className="mt-5">
          <Link href="/" className={QUIET}>
            Go to the dashboard
          </Link>
        </div>
      </Frame>
    );
  }

  return (
    <Frame title="You have been invited">
      <p className="text-sm text-white/60">
        Accepting adds {auth.session?.user.email ?? "your account"} to the organization that invited you.
        It does not move you out of the one you are working in now.
      </p>
      <div className="mt-5 flex items-center gap-3">
        <button type="button" disabled={busy} onClick={() => void respond("accept")} className={PRIMARY}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Accept invitation
        </button>
        <button type="button" disabled={busy} onClick={() => void respond("decline")} className={QUIET}>
          Decline
        </button>
      </div>
    </Frame>
  );
}

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex h-full w-full items-start justify-center overflow-y-auto bg-neutral-900 p-8 text-white">
      <section className={CARD}>
        <h1 className="text-lg font-semibold text-white">{title}</h1>
        <div className="mt-2">{children}</div>
      </section>
    </div>
  );
}
