"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { Loader2, BookOpen } from "lucide-react";
import { useAuth } from "./AuthProvider";
import { isMfaChallenge, type SessionInfo } from "@/lib/api/auth";
import { messageOf } from "@/lib/api/client";

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/login") || value.startsWith("/signup") || value.startsWith("/verify-email")) {
    return "/";
  }
  return value;
}

function destinationFor(session: SessionInfo, next: string): string {
  if (session.user.emailVerified) return next;
  return next === "/" ? "/verify-email" : `/verify-email?next=${encodeURIComponent(next)}`;
}

export function AuthScreen({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const search = useSearchParams();
  const auth = useAuth();
  const next = safeNext(search.get("next"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  /**
   * The second factor step, held only in memory.
   *
   * This is a credential in flight: it authenticates the next call and nothing else, so it is never
   * written to storage and never put in the URL. Leaving the page loses it, which is the right
   * outcome -- the password prompt starts again.
   */
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [code, setCode] = useState("");

  useEffect(() => {
    if (auth.status === "authenticated" && auth.session) {
      router.replace(destinationFor(auth.session, next));
    }
  }, [auth.session, auth.status, next, router]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setInfoMessage(null);
    try {
      let session: SessionInfo;
      if (mode === "login") {
        const result = await auth.login({ email, password });
        if (isMfaChallenge(result)) {
          // The password was right and no session exists yet. Nothing is navigated: the same card asks
          // for the code, and the password is dropped now that it has done its work.
          setChallengeToken(result.challengeToken);
          setPassword("");
          setBusy(false);
          return;
        }
        session = result;
      } else {
        session = await auth.signup({
          email,
          password,
          firstName: firstName || "User",
          lastName: lastName || "Owner",
          organizationName: organizationName || "My Organization",
        });
      }
      router.replace(destinationFor(session, next));
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  function handleSocialLogin(provider: string) {
    setInfoMessage(`${provider} sign-in is not configured yet. Please sign in with email & password.`);
  }

  function handleSSOClick() {
    setInfoMessage("SSO sign-in is managed by enterprise SAML. Please sign in with email & password.");
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (busy || !challengeToken) return;
    setBusy(true);
    setError(null);
    try {
      const session = await auth.completeMfaLogin(challengeToken, code.trim());
      router.replace(destinationFor(session, next));
    } catch (cause) {
      setError(messageOf(cause));
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  function abandonChallenge() {
    setChallengeToken(null);
    setCode("");
    setError(null);
  }

  return (
    <main className="relative flex min-h-screen w-full flex-col justify-between bg-[#0b0c0e] px-4 py-8 text-white">
      {/* Top Header Logo */}
      <div className="flex w-full justify-center pt-4 pb-2">
        <Link href="/" className="inline-flex items-center gap-2.5 transition hover:opacity-90">
          <Image src="/brand/logo-acalys.svg" width={140} height={32} alt="Acalys" priority className="h-8 w-auto" />
        </Link>
      </div>

      {/* Main Card Section */}
      <div className="flex w-full flex-1 items-center justify-center my-6">
        <section className="w-full max-w-[440px] rounded-2xl border border-zinc-800/80 bg-[#121316] p-8 shadow-2xl shadow-black/60">
          {/* Header */}
          <div className="mb-6 text-center">
            <h1 className="text-2xl font-bold tracking-tight text-white">
              {challengeToken
                ? "Two-step verification"
                : mode === "login"
                  ? "Sign into your account"
                  : "Create your account"}
            </h1>
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">
              {challengeToken
                ? "Enter the code from your authenticator app. A recovery code works here too."
                : "Easily manage your autonomous voice assistants all in one dashboard."}
            </p>
          </div>

          {challengeToken ? null : (
            <>
            {/* Social Logins */}
            <div className="grid grid-cols-2 gap-3 mb-5">
              <button
                type="button"
                onClick={() => handleSocialLogin("Google")}
                className="flex h-10 items-center justify-center gap-2.5 rounded-lg border border-zinc-800 bg-[#191a1e] px-3 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 hover:text-white"
              >
                <GoogleIcon className="h-4 w-4" />
                <span>Google</span>
              </button>
              <button
                type="button"
                onClick={() => handleSocialLogin("GitHub")}
                className="flex h-10 items-center justify-center gap-2.5 rounded-lg border border-zinc-800 bg-[#191a1e] px-3 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 hover:text-white"
              >
                <GitHubIcon className="h-4 w-4 fill-current text-white" />
                <span>GitHub</span>
              </button>
            </div>

            {/* Divider */}
            <div className="relative mb-5 flex items-center justify-center">
              <div className="w-full border-t border-zinc-800" />
              <span className="absolute bg-[#121316] px-3 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">
                {mode === "login" ? "OR SIGN IN WITH" : "OR SIGN UP WITH"}
              </span>
            </div>
            </>
          )}

          {/* Form */}
          {challengeToken ? (
            <form className="space-y-4" onSubmit={submitCode}>
              <Field
                label="Authentication code"
                placeholder="123456"
                value={code}
                onChange={setCode}
                autoComplete="one-time-code"
                inputMode="text"
                autoFocus
                required
                minLength={6}
                maxLength={32}
              />
              <button
                type="submit"
                disabled={busy}
                className="flex h-10 w-full items-center justify-center rounded-lg bg-[#059669] text-xs font-semibold text-white transition hover:bg-[#047857] active:bg-[#065f46] disabled:opacity-50"
              >
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Verify
              </button>
            </form>
          ) : (
            <form className="space-y-4" onSubmit={submit}>
              {mode === "signup" ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="First name" placeholder="First name" value={firstName} onChange={setFirstName} autoComplete="given-name" maxLength={80} />
                    <Field label="Last name" placeholder="Last name" value={lastName} onChange={setLastName} autoComplete="family-name" maxLength={80} />
                  </div>
                  <Field label="Organization" placeholder="Company or Team name" value={organizationName} onChange={setOrganizationName} autoComplete="organization" required maxLength={120} />
                </>
              ) : null}

              <Field
                label={mode === "signup" ? "Work Email" : "Email"}
                type="email"
                placeholder="Your email address"
                value={email}
                onChange={setEmail}
                autoComplete="email"
                required
                maxLength={320}
              />

              <Field
                label="Password"
                type="password"
                placeholder="Your password"
                value={password}
                onChange={setPassword}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                required
                minLength={mode === "signup" ? 12 : 1}
                maxLength={256}
              />

              {/* Submit Button */}
              <button
                type="submit"
                disabled={busy}
                className="flex h-10 w-full items-center justify-center rounded-lg bg-[#059669] text-xs font-semibold text-white transition hover:bg-[#047857] active:bg-[#065f46] disabled:opacity-50"
              >
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                {mode === "login" ? "Sign in" : "Sign Up"}
              </button>
            </form>
          )}

          {/* Links */}
          {challengeToken ? (
            <div className="mt-4 text-center text-xs">
              <button
                type="button"
                onClick={abandonChallenge}
                className="font-medium text-[#10b981] underline underline-offset-2 hover:text-[#34d399] transition"
              >
                Back to sign in
              </button>
            </div>
          ) : (
            <div className="mt-4 space-y-2 text-center text-xs">
              <div>
                <button
                  type="button"
                  onClick={handleSSOClick}
                  className="text-zinc-300 underline underline-offset-2 hover:text-white transition"
                >
                  Sign in with SSO
                </button>
              </div>

              <div className="text-zinc-400 pt-1">
                {mode === "login" ? "Don't have an account?" : "Already have an account?"}{" "}
                <Link
                  className="font-medium text-[#10b981] underline underline-offset-2 hover:text-[#34d399] transition"
                  href={`${mode === "login" ? "/signup" : "/login"}${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`}
                >
                  {mode === "login" ? "Sign up" : "Sign in"}
                </Link>
              </div>

              {mode === "login" ? (
                <div>
                  <Link
                    href="/forgot-password"
                    className="font-medium text-[#10b981] underline underline-offset-2 hover:text-[#34d399] transition"
                  >
                    Forgot your password?
                  </Link>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      {/* Footer */}
      <footer className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-4 px-4 py-3 text-xs text-zinc-500 sm:flex-row">
        <div>
          By using Acalys you agree to our{" "}
          <a href="https://docs.acalys.ai" target="_blank" rel="noreferrer" className="text-[#10b981] hover:underline">
            Terms of Service
          </a>
          ,{" "}
          <a href="https://docs.acalys.ai" target="_blank" rel="noreferrer" className="text-[#10b981] hover:underline">
            Privacy
          </a>
          , and{" "}
          <a href="https://docs.acalys.ai" target="_blank" rel="noreferrer" className="text-[#10b981] hover:underline">
            Security
          </a>{" "}
          policies and practices.
        </div>

        <div className="flex items-center gap-3">
          <a
            href="https://docs.acalys.ai"
            target="_blank"
            rel="noreferrer"
            aria-label="Documentation"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900/80 text-zinc-400 transition hover:bg-zinc-800 hover:text-white"
          >
            <BookOpen className="h-4 w-4" />
          </a>
          <a
            href="https://x.com"
            target="_blank"
            rel="noreferrer"
            aria-label="X (Twitter)"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900/80 text-zinc-400 transition hover:bg-zinc-800 hover:text-white"
          >
            <XIcon className="h-3.5 w-3.5 fill-current" />
          </a>
          <a
            href="https://discord.gg"
            target="_blank"
            rel="noreferrer"
            aria-label="Discord"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900/80 text-zinc-400 transition hover:bg-zinc-800 hover:text-white"
          >
            <DiscordIcon className="h-4 w-4 fill-current" />
          </a>
        </div>
      </footer>

      {/* Bottom Right Toast Notification - Crisp White Box */}
      {error ? (
        <div
          role="alert"
          onClick={() => setError(null)}
          className="fixed bottom-5 right-5 z-50 flex w-80 cursor-pointer items-start gap-3 rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl transition-all duration-200 hover:shadow-zinc-700/20"
        >
          <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-red-100 text-red-600 mt-0.5">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
          </div>
          <div className="flex-1 text-left">
            <p className="text-xs font-bold text-zinc-900">Authentication Error</p>
            <p className="mt-0.5 text-xs text-zinc-600 leading-relaxed">{error}</p>
          </div>
        </div>
      ) : null}

      {!error && infoMessage ? (
        <div
          role="status"
          onClick={() => setInfoMessage(null)}
          className="fixed bottom-5 right-5 z-50 flex w-80 cursor-pointer items-start gap-3 rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl transition-all duration-200 hover:shadow-zinc-700/20"
        >
          <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 mt-0.5">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
            </svg>
          </div>
          <div className="flex-1 text-left">
            <p className="text-xs font-bold text-zinc-900">Notice</p>
            <p className="mt-0.5 text-xs text-zinc-600 leading-relaxed">{infoMessage}</p>
          </div>
        </div>
      ) : null}
    </main>
  );
}

function Field({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  ...props
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  return (
    <label className="block text-left">
      <span className="mb-1.5 block text-xs font-medium text-zinc-300">{label}</span>
      <input
        {...props}
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 w-full rounded-lg border border-zinc-800 bg-[#18191d] px-3.5 text-xs text-white outline-none transition placeholder:text-zinc-500 focus:border-[#059669] focus:ring-1 focus:ring-[#059669]/50"
      />
    </label>
  );
}

function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24">
      <path fill="#EA4335" d="M12 5c1.6 0 3 .6 4.1 1.6l3.1-3.1C17.3 1.7 14.8 1 12 1 7.5 1 3.7 3.6 1.9 7.3l3.7 2.9C6.5 7.3 9 5 12 5z" />
      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.7l3.7 2.9c2.2-2 3.7-5 3.7-8.8z" />
      <path fill="#FBBC05" d="M5.6 14.8c-.2-.7-.4-1.5-.4-2.3s.2-1.6.4-2.3L1.9 7.3C.7 9.7 0 12.3 0 15s.7 5.3 1.9 7.7l3.7-2.9c-.6-1.5-.6-3.4 0-5z" />
      <path fill="#34A853" d="M12 23c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3 0-5.5-2.3-6.4-5.2L1.9 16C3.7 19.7 7.5 23 12 23z" />
    </svg>
  );
}

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z" />
    </svg>
  );
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function DiscordIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24">
      <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.061 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
    </svg>
  );
}
