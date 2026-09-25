"use client";

/**
 * The card the signed-out screens share: confirming an address, asking for a reset link, and choosing a
 * new password.
 *
 * These pages are reached from an emailed link, so they render for someone who has no session and may
 * never have had one in this browser. They deliberately reuse the sign-in card's chrome rather than
 * introducing a second look for the same moment in the product.
 */

import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

export function AuthCard({
  title,
  subtitle,
  children,
  error,
  notice,
  footer,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  error?: string | null;
  notice?: string | null;
  footer?: ReactNode;
}) {
  return (
    <main className="relative flex min-h-screen w-full flex-col justify-between bg-[#0b0c0e] px-4 py-8 text-white">
      <div className="flex w-full justify-center pt-4 pb-2">
        <Link href="/" className="inline-flex items-center gap-2.5 transition hover:opacity-90">
          <Image src="/brand/logo-acalys.svg" width={140} height={32} alt="Acalys" priority className="h-8 w-auto" />
        </Link>
      </div>

      <div className="my-6 flex w-full flex-1 items-center justify-center">
        <section className="w-full max-w-[440px] rounded-2xl border border-zinc-800/80 bg-[#121316] p-8 shadow-2xl shadow-black/60">
          <div className="mb-6 text-center">
            <h1 className="text-2xl font-bold tracking-tight text-white">{title}</h1>
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">{subtitle}</p>
          </div>

          {error ? (
            <p role="alert" className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
              {error}
            </p>
          ) : null}

          {notice ? (
            <p role="status" className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-emerald-200">
              {notice}
            </p>
          ) : null}

          {children}
        </section>
      </div>

      <footer className="mx-auto flex w-full max-w-6xl items-center justify-center px-4 py-3 text-xs text-zinc-500">
        {footer === undefined ? (
          <Link href="/login" className="text-[#10b981] hover:underline">
            Back to sign in
          </Link>
        ) : footer}
      </footer>
    </main>
  );
}

export const AUTH_FIELD_CLASS =
  "h-10 w-full rounded-lg border border-zinc-800 bg-[#18191d] px-3.5 text-xs text-white outline-none transition placeholder:text-zinc-500 focus:border-[#059669] focus:ring-1 focus:ring-[#059669]/50";

export const AUTH_SUBMIT_CLASS =
  "flex h-10 w-full items-center justify-center rounded-lg bg-[#059669] text-xs font-semibold text-white transition hover:bg-[#047857] active:bg-[#065f46] disabled:opacity-50";

export function AuthField({
  label,
  value,
  onChange,
  type = "text",
  ...props
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  return (
    <label className="block text-left">
      <span className="mb-1.5 block text-xs font-medium text-zinc-300">{label}</span>
      <input
        {...props}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={AUTH_FIELD_CLASS}
      />
    </label>
  );
}
