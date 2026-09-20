"use client";

/**
 * The page the verification link lands on.
 *
 * The link carries the token, so this screen submits it and reports the outcome; there is nothing for
 * the customer to type. Two rules shape it:
 *
 *  1. **Submitted once.** The token is single-use, so a second submission of the same one would be
 *     refused. React mounts effects twice in development, so the guard is explicit rather than implied.
 *  2. **A second click is not an error.** The server answers a link that was already used by the same
 *     inbox with `alreadyVerified`, and this screen says the address is confirmed rather than showing
 *     a failure nobody can act on.
 */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { authApi } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";
import { useAuth } from "./AuthProvider";
import { AUTH_SUBMIT_CLASS, AuthCard } from "./AuthCard";

type State =
  | { kind: "missing" }
  | { kind: "verifying" }
  | { kind: "verified" }
  | { kind: "failed"; message: string };

export function VerifyEmailScreen() {
  const search = useSearchParams();
  const auth = useAuth();
  const token = search.get("token");
  const [state, setState] = useState<State>(token ? { kind: "verifying" } : { kind: "missing" });
  /**
   * The one in-flight request, not a boolean "already started".
   *
   * A flag alone is not enough: StrictMode remounts, and the remounted effect would skip the call and
   * then never hear the first one's answer, leaving the screen spinning forever over a token that was
   * in fact accepted. Keeping the promise lets the second run attach to the same answer.
   */
  const request = useRef<Promise<{ ok: boolean; alreadyVerified: boolean }> | null>(null);
  // Held in a ref so that re-reading the session cannot re-run the verification effect: the token is
  // single-use, and a second submission of it would be refused.
  const refresh = useRef(auth.refresh);
  const authenticated = auth.status === "authenticated";

  useEffect(() => {
    refresh.current = auth.refresh;
  }, [auth.refresh]);

  useEffect(() => {
    if (!token) return;
    request.current ??= authApi.verifyEmail(token);
    let active = true;
    request.current
      .then(async () => {
        if (!active) return;
        setState({ kind: "verified" });
        // The session this browser holds still says the address is unconfirmed. Re-reading it removes the
        // banner and the refusals without asking the customer to sign in again.
        await refresh.current().catch(() => undefined);
      })
      .catch((cause) => {
        if (!active) return;
        setState({ kind: "failed", message: messageOf(cause) });
      });
    return () => {
      active = false;
    };
  }, [token]);

  if (state.kind === "missing") {
    return (
      <AuthCard
        title="Confirm your email"
        subtitle="This page needs the link from the message we sent you."
        error="That link is incomplete. Open the confirmation link from your inbox again, or request a new one from the dashboard."
      >
        <Link href="/" className={AUTH_SUBMIT_CLASS}>
          Go to the dashboard
        </Link>
      </AuthCard>
    );
  }

  if (state.kind === "verifying") {
    return (
      <AuthCard title="Confirming your email" subtitle="One moment.">
        <div className="flex items-center justify-center py-4 text-zinc-400" role="status" aria-label="Confirming your email address">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      </AuthCard>
    );
  }

  if (state.kind === "verified") {
    return (
      <AuthCard
        title="Email confirmed"
        subtitle="Your address is confirmed and your account is fully active."
        notice="Thanks — that is all we needed."
      >
        <Link href={authenticated ? "/" : "/login"} className={AUTH_SUBMIT_CLASS}>
          {authenticated ? "Go to the dashboard" : "Sign in"}
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="That link did not work"
      subtitle="Confirmation links last 24 hours and can be used once."
      error={state.message}
    >
      <ResendOrSignIn authenticated={authenticated} />
    </AuthCard>
  );
}

function ResendOrSignIn({ authenticated }: { authenticated: boolean }) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!authenticated) {
    return (
      <Link href="/login" className={AUTH_SUBMIT_CLASS}>
        Sign in to request a new link
      </Link>
    );
  }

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
    <div className="space-y-3">
      <button type="button" onClick={() => void resend()} disabled={busy || sent} className={AUTH_SUBMIT_CLASS}>
        {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
        {sent ? "Link sent" : "Send me a new link"}
      </button>
      {sent ? <p role="status" className="text-center text-xs text-emerald-300">Check your inbox for the new link.</p> : null}
      {error ? <p role="alert" className="text-center text-xs text-rose-300">{error}</p> : null}
    </div>
  );
}
