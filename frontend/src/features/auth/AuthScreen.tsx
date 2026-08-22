"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "./AuthProvider";
import { messageOf } from "@/lib/api/client";

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/login") || value.startsWith("/signup")) {
    return "/";
  }
  return value;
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

  useEffect(() => {
    if (auth.status === "authenticated") router.replace(next);
  }, [auth.status, next, router]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") {
        await auth.login({ email, password });
      } else {
        await auth.signup({ email, password, firstName, lastName, organizationName });
      }
      router.replace(next);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="relative flex min-h-screen w-full items-center justify-center overflow-auto bg-neutral-950 px-5 py-10 text-white">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(20,184,166,0.10),transparent_34%)]" />
      <section className="relative w-full max-w-[420px] rounded-2xl border border-white/10 bg-[#111114] p-7 shadow-2xl shadow-black/30">
        <div className="mb-7 flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04]">
            <Image src="/brand/logo-acalys.svg" width={22} height={22} alt="Acalys" priority />
          </div>
          <div>
            <p className="text-sm font-semibold tracking-tight">Acalys</p>
            <p className="text-xs text-zinc-500">Production voice AI platform</p>
          </div>
        </div>

        <div className="mb-6">
          <h1 className="text-2xl font-semibold tracking-tight">
            {mode === "login" ? "Sign in to your workspace" : "Create your Acalys workspace"}
          </h1>
          <p className="mt-2 text-sm leading-6 text-zinc-400">
            {mode === "login"
              ? "Manage assistants, calls, tools and production operations."
              : "Create an owner account and your first organization."}
          </p>
        </div>

        <form className="space-y-4" onSubmit={submit}>
          {mode === "signup" ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="First name" value={firstName} onChange={setFirstName} autoComplete="given-name" maxLength={80} />
                <Field label="Last name" value={lastName} onChange={setLastName} autoComplete="family-name" maxLength={80} />
              </div>
              <Field label="Organization" value={organizationName} onChange={setOrganizationName} autoComplete="organization" required maxLength={120} />
            </>
          ) : null}
          <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" required maxLength={320} />
          <Field
            label="Password"
            type="password"
            value={password}
            onChange={setPassword}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            required
            minLength={mode === "signup" ? 12 : 1}
            maxLength={256}
            hint={mode === "signup" ? "Use at least 12 characters." : undefined}
          />

          {error ? (
            <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2.5 text-sm text-red-200">
              {error}
            </div>
          ) : null}

          <Button type="submit" disabled={busy} className="h-10 w-full">
            {busy ? <Loader2 className="animate-spin" /> : null}
            {mode === "login" ? "Sign in" : "Create workspace"}
            {!busy ? <ArrowRight /> : null}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-zinc-500">
          {mode === "login" ? "New to Acalys?" : "Already have an account?"}{" "}
          <Link
            className="font-medium text-zinc-200 hover:text-white"
            href={`${mode === "login" ? "/signup" : "/login"}${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`}
          >
            {mode === "login" ? "Create a workspace" : "Sign in"}
          </Link>
        </p>
      </section>
    </main>
  );
}

function Field({
  label,
  value,
  onChange,
  hint,
  type = "text",
  ...props
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  type?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-zinc-300">{label}</span>
      <input
        {...props}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 w-full rounded-lg border border-zinc-800 bg-black/20 px-3 text-sm text-white outline-none transition placeholder:text-zinc-600 focus:border-teal-500/60 focus:ring-2 focus:ring-teal-500/10"
      />
      {hint ? <span className="mt-1 block text-[11px] text-zinc-600">{hint}</span> : null}
    </label>
  );
}
