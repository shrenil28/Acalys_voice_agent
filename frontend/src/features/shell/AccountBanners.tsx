"use client";

/**
 * The two account states that stop a customer changing anything, said out loud.
 *
 * The server enforces both (`EMAIL_NOT_VERIFIED` and `MFA_ENROLLMENT_REQUIRED` from the session guard).
 * Without these banners the first a customer learns of either is a refused save, with their work in a
 * form and no explanation of what to do. The banners are the explanation; they are not the enforcement,
 * and removing one would not grant anybody a permission they do not have.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { MailWarning, ShieldAlert } from "lucide-react";
import { useAuth } from "@/features/auth/AuthProvider";
import { authApi } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";

export function AccountBanners() {
  return (
    <>
      <UnverifiedEmailBanner />
      <MfaRequiredBanner />
    </>
  );
}

const BANNER_CLASS =
  "flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5 text-xs leading-relaxed";

function UnverifiedEmailBanner() {
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unverified = auth.status === "authenticated" && auth.session?.user.emailVerified === false;
  if (!unverified) return null;

  async function resend() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.resendVerification();
      setSent(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="status" className={`${BANNER_CLASS} border-amber-500/20 bg-amber-500/10 text-amber-100`}>
      <MailWarning className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
      <span className="min-w-0 flex-1">
        Confirm <span className="font-medium">{auth.session?.user.email}</span> to start making changes. You
        can look around until then.
      </span>
      {sent ? (
        <span className="font-medium text-amber-200">New link sent — check your inbox.</span>
      ) : (
        <button
          type="button"
          onClick={() => void resend()}
          disabled={busy}
          className="shrink-0 cursor-pointer rounded-md border border-amber-400/30 px-2.5 py-1 font-medium text-amber-100 transition-colors hover:bg-amber-400/10 disabled:opacity-50"
        >
          {busy ? "Sending…" : "Resend link"}
        </button>
      )}
      {error ? <span className="w-full text-amber-200/80">{error}</span> : null}
    </div>
  );
}

function MfaRequiredBanner() {
  const auth = useAuth();
  const authenticated = auth.status === "authenticated";
  const organizationId = auth.session?.organization.id ?? null;
  /**
   * Which organization owes a second factor, rather than a plain flag.
   *
   * Switching organizations moves the session into one that may not impose the rule, and an answer that
   * arrives after the switch belongs to the organization it was asked about. Naming that organization
   * makes a late answer harmless instead of leaving the banner up over the wrong one.
   */
  const [requiredFor, setRequiredFor] = useState<string | null>(null);

  useEffect(() => {
    if (!authenticated || !organizationId) return;
    let active = true;
    authApi.mfaStatus()
      .then((status) => {
        if (!active) return;
        setRequiredFor(status.organizationRequiresMfa && !status.enrolled ? organizationId : null);
      })
      // A status this screen could not read is not a reason to shout at the customer: the server still
      // refuses whatever it would have refused, with a message that says why.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [authenticated, organizationId]);

  if (!authenticated || !organizationId || requiredFor !== organizationId) return null;

  return (
    <div role="status" className={`${BANNER_CLASS} border-rose-500/20 bg-rose-500/10 text-rose-100`}>
      <ShieldAlert className="h-4 w-4 shrink-0 text-rose-300" aria-hidden />
      <span className="min-w-0 flex-1">
        {auth.session?.organization.name} requires two-factor authentication. Set it up to make changes here.
      </span>
      <Link
        href="/settings/security"
        className="shrink-0 rounded-md border border-rose-400/30 px-2.5 py-1 font-medium text-rose-100 transition-colors hover:bg-rose-400/10"
      >
        Set up now
      </Link>
    </div>
  );
}
