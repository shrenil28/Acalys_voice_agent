"use client";

/**
 * Choosing a new password from the emailed link.
 *
 * Completing a reset ends every session this account had, including any this browser held, and the
 * server clears the cookie in the same response. The screen therefore sends the customer to sign in
 * rather than pretending the dashboard is still open behind it.
 */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { authApi } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";
import { AUTH_SUBMIT_CLASS, AuthCard, AuthField } from "./AuthCard";

/** Signup's rule, repeated here so the customer is told before the request rather than by its refusal. */
const MINIMUM_PASSWORD_LENGTH = 12;

export function ResetPasswordScreen() {
  const search = useSearchParams();
  const token = search.get("token");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !token) return;
    if (password.length < MINIMUM_PASSWORD_LENGTH) {
      setError(`Choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== confirmation) {
      setError("Those two passwords do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await authApi.confirmPasswordReset({ token, password });
      // Nothing is kept: the password leaves state with the component, and every session is already gone.
      setPassword("");
      setConfirmation("");
      setDone(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <AuthCard
        title="Reset your password"
        subtitle="This page needs the link from the message we sent you."
        error="That link is incomplete. Open the reset link from your inbox again, or ask for a new one."
      >
        <Link href="/forgot-password" className={AUTH_SUBMIT_CLASS}>
          Request a new link
        </Link>
      </AuthCard>
    );
  }

  if (done) {
    return (
      <AuthCard
        title="Password changed"
        subtitle="Every signed-in session was ended, on this device and any other."
        notice="Sign in with your new password to continue."
      >
        <Link href="/login" className={AUTH_SUBMIT_CLASS}>
          Sign in
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Choose a new password"
      subtitle={`At least ${MINIMUM_PASSWORD_LENGTH} characters. This also confirms your email address.`}
      error={error}
    >
      <form className="space-y-4" onSubmit={submit}>
        <AuthField
          label="New password"
          type="password"
          placeholder="Your new password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          required
          minLength={MINIMUM_PASSWORD_LENGTH}
          maxLength={256}
        />
        <AuthField
          label="Confirm new password"
          type="password"
          placeholder="Type it again"
          value={confirmation}
          onChange={setConfirmation}
          autoComplete="new-password"
          required
          minLength={MINIMUM_PASSWORD_LENGTH}
          maxLength={256}
        />
        <button type="submit" disabled={busy} className={AUTH_SUBMIT_CLASS}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          Set new password
        </button>
      </form>
    </AuthCard>
  );
}
