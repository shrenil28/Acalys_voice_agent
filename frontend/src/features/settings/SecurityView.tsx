"use client";

/**
 * Settings → Security. The two things a person can do about their own account: change the password they
 * sign in with, and add or remove a second factor.
 *
 * Nothing on this screen is kept by the browser. The enrolment secret and the recovery codes are returned
 * exactly once, live in React state for as long as the panel is open, and are gone on navigation -- a
 * shared secret in storage is readable by any script on the origin, which would make the second factor
 * worth no more than the password it is meant to back up.
 */

import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Loader2, ShieldCheck, ShieldOff } from "lucide-react";
import { authApi, type MfaStatus } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";
import { useAuth } from "@/features/auth/AuthProvider";
import { Field, SETTINGS_INPUT, SettingsCard, SettingsHeader } from "./SettingsShell";

const MINIMUM_PASSWORD_LENGTH = 12;

const BUTTON =
  "flex h-9 cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-default disabled:opacity-50";
const QUIET_BUTTON =
  "flex h-9 cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-700 px-3 text-sm font-medium text-white/80 transition-colors hover:bg-white/5 disabled:cursor-default disabled:opacity-50";

export function SecurityView() {
  return (
    <>
      <SettingsHeader title="Security" />
      <div className="hide-scrollbar grow space-y-4 overflow-y-auto p-4">
        <PasswordCard />
        <TwoFactorCard />
      </div>
    </>
  );
}

function PasswordCard() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (newPassword.length < MINIMUM_PASSWORD_LENGTH) {
      setError(`Choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirmation) {
      setError("Those two passwords do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await authApi.changePassword({ currentPassword, newPassword });
      // Cleared immediately: a password sitting in a mounted form is a password waiting to be read.
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setDone(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard
      title="Password"
      description="Changing it keeps you signed in here and signs out every other browser and device."
    >
      <form onSubmit={submit}>
        <Field label="Current password" htmlFor="current-password">
          <input
            id="current-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            required
            maxLength={256}
            className={SETTINGS_INPUT}
          />
        </Field>
        <Field label="New password" htmlFor="new-password" hint={`At least ${MINIMUM_PASSWORD_LENGTH} characters.`}>
          <input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            required
            minLength={MINIMUM_PASSWORD_LENGTH}
            maxLength={256}
            className={SETTINGS_INPUT}
          />
        </Field>
        <Field label="Confirm new password" htmlFor="confirm-password">
          <input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            required
            minLength={MINIMUM_PASSWORD_LENGTH}
            maxLength={256}
            className={SETTINGS_INPUT}
          />
        </Field>

        <div className="mt-5 flex items-center gap-3">
          <button type="submit" disabled={busy} className={BUTTON}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Change password
          </button>
          {done ? <span role="status" className="text-sm text-teal-300">Password changed. Other sessions were signed out.</span> : null}
          {error ? <span role="alert" className="text-sm text-rose-300">{error}</span> : null}
        </div>
      </form>
    </SettingsCard>
  );
}

type Enrollment = { secret: string; otpauthUri: string };

function TwoFactorCard() {
  const auth = useAuth();
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [disabling, setDisabling] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await authApi.mfaStatus());
      setLoadError(null);
    } catch (cause) {
      setLoadError(messageOf(cause));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function begin() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setEnrollment(await authApi.beginMfaEnrollment());
      setBackupCodes(null);
      setCode("");
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await authApi.confirmMfaEnrollment(code.trim());
      // The secret has done its job and is dropped the moment enrolment is in force.
      setEnrollment(null);
      setBackupCodes(result.backupCodes);
      setCode("");
      await load();
      // The organization may have been waiting on this: a refreshed session lets the banner clear.
      await auth.refresh().catch(() => undefined);
    } catch (cause) {
      setError(messageOf(cause));
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  async function disable(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.disableMfa(code.trim());
      setDisabling(false);
      setCode("");
      setBackupCodes(null);
      await load();
    } catch (cause) {
      setError(messageOf(cause));
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  const enrolled = status?.enrolled === true;

  return (
    <SettingsCard
      title="Two-factor authentication"
      description="A code from your authenticator app, asked for after your password when you sign in."
    >
      {loadError ? <p role="alert" className="mt-4 text-sm text-rose-300">{loadError}</p> : null}

      {status ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-white/70">
          {enrolled ? (
            <ShieldCheck className="h-4 w-4 text-teal-400" aria-hidden />
          ) : (
            <ShieldOff className="h-4 w-4 text-white/40" aria-hidden />
          )}
          <span>
            {enrolled
              ? `On. ${status.backupCodesRemaining} recovery ${status.backupCodesRemaining === 1 ? "code" : "codes"} left.`
              : "Off."}
            {status.organizationRequiresMfa
              ? " Your organization requires it, so changes are refused until it is on."
              : ""}
          </span>
        </p>
      ) : null}

      {backupCodes ? <BackupCodes codes={backupCodes} onDismiss={() => setBackupCodes(null)} /> : null}

      {enrollment ? (
        <form className="mt-5" onSubmit={confirm}>
          <p className="text-sm text-white/70">
            Add this key to your authenticator app, then enter the code it shows to turn two-factor on. We
            will not show the key again.
          </p>
          <CopyableValue label="Setup key" value={enrollment.secret} />
          <CopyableValue label="Setup link" value={enrollment.otpauthUri} />
          <Field label="Code from your app" htmlFor="enrollment-code">
            <input
              id="enrollment-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              inputMode="numeric"
              required
              minLength={6}
              maxLength={32}
              className={SETTINGS_INPUT}
            />
          </Field>
          <div className="mt-5 flex items-center gap-3">
            <button type="submit" disabled={busy} className={BUTTON}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Turn on
            </button>
            <button
              type="button"
              onClick={() => {
                setEnrollment(null);
                setCode("");
                setError(null);
              }}
              className={QUIET_BUTTON}
            >
              Cancel
            </button>
            {error ? <span role="alert" className="text-sm text-rose-300">{error}</span> : null}
          </div>
        </form>
      ) : null}

      {disabling ? (
        <form className="mt-5" onSubmit={disable}>
          <Field
            label="Code from your app"
            htmlFor="disable-code"
            hint="A recovery code works here too. Turning two-factor off also destroys your recovery codes."
          >
            <input
              id="disable-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              required
              minLength={6}
              maxLength={32}
              className={SETTINGS_INPUT}
            />
          </Field>
          <div className="mt-5 flex items-center gap-3">
            <button type="submit" disabled={busy} className={BUTTON}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Turn off
            </button>
            <button
              type="button"
              onClick={() => {
                setDisabling(false);
                setCode("");
                setError(null);
              }}
              className={QUIET_BUTTON}
            >
              Cancel
            </button>
            {error ? <span role="alert" className="text-sm text-rose-300">{error}</span> : null}
          </div>
        </form>
      ) : null}

      {!enrollment && !disabling ? (
        <div className="mt-5 flex items-center gap-3">
          {enrolled ? (
            <button type="button" onClick={() => { setDisabling(true); setError(null); }} className={QUIET_BUTTON}>
              Turn off two-factor
            </button>
          ) : (
            <button type="button" onClick={() => void begin()} disabled={busy} className={BUTTON}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Set up two-factor
            </button>
          )}
          {error ? <span role="alert" className="text-sm text-rose-300">{error}</span> : null}
        </div>
      ) : null}
    </SettingsCard>
  );
}

/**
 * The recovery codes, shown once.
 *
 * Deliberately not downloadable from here and never stored: they are the last way in if the phone is
 * lost, so they belong wherever the customer keeps their other secrets, not in this origin's storage.
 */
function BackupCodes({ codes, onDismiss }: { codes: string[]; onDismiss: () => void }) {
  return (
    <div className="mt-5 rounded-lg border border-teal-500/30 bg-teal-500/5 p-4">
      <h3 className="text-sm font-semibold text-white">Save your recovery codes</h3>
      <p className="mt-1 text-xs text-white/60">
        Each one signs you in once if you lose your authenticator app. This is the only time they are shown.
      </p>
      <ul className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm text-teal-200">
        {codes.map((value) => (
          <li key={value}>{value}</li>
        ))}
      </ul>
      <button type="button" onClick={onDismiss} className={`${QUIET_BUTTON} mt-4`}>
        I have saved them
      </button>
    </div>
  );
}

function CopyableValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <Field label={label}>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md border border-zinc-800 bg-neutral-900 px-3 py-2 font-mono text-sm text-white/85">
          {value}
        </code>
        <button
          type="button"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1_500);
            }).catch(() => undefined);
          }}
          className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md border border-zinc-700 text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          {copied ? <Check className="h-4 w-4 text-teal-400" /> : <Copy className="h-4 w-4" />}
        </button>
      </div>
    </Field>
  );
}
