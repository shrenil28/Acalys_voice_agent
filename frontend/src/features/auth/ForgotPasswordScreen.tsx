"use client";

/**
 * Asking for a password reset link.
 *
 * The server answers identically for a registered address, an unknown one and a disabled account, and
 * mails only the first. This screen keeps that promise: one message, the same one every time, whatever
 * was typed. Saying "we don't know that address" here would hand an attacker the account list the
 * server just refused to give them.
 */

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { authApi } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";
import { AUTH_SUBMIT_CLASS, AuthCard, AuthField } from "./AuthCard";

const SENT_MESSAGE = "If that address has an Acalys account, a reset link is on its way. The link lasts one hour.";

export function ForgotPasswordScreen() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.requestPasswordReset(email.trim());
      setSent(true);
    } catch (cause) {
      // Only a refused request lands here -- a rate limit, or an address the server would not parse.
      // Whether an account exists never reaches this branch.
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <AuthCard title="Check your inbox" subtitle="We have done everything we can from here." notice={SENT_MESSAGE}>
        <Link href="/login" className={AUTH_SUBMIT_CLASS}>
          Back to sign in
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Reset your password"
      subtitle="Enter the address you sign in with and we will send you a link."
      error={error}
    >
      <form className="space-y-4" onSubmit={submit}>
        <AuthField
          label="Email"
          type="email"
          placeholder="Your email address"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          required
          maxLength={320}
        />
        <button type="submit" disabled={busy} className={AUTH_SUBMIT_CLASS}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          Send reset link
        </button>
      </form>
    </AuthCard>
  );
}
