"use client";

/**
 * Field primitives for the phone number dialog.
 *
 * All six provider forms are built from these, so the labels, input heights,
 * and focus ring stay identical as the rail switches the pane underneath.
 */

import { useRef, useState } from "react";
import { Check, ChevronDown, Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { dropClasses, pickDropDirection, useDismiss } from "../assistants/panel-primitives";
import { COUNTRIES, type Country } from "./phone-number-providers";

/** Shared input chrome, so a bare input and the phone field can't drift apart. */
const INPUT_SHELL =
  "w-full rounded-md border border-zinc-800 bg-neutral-900 text-sm text-white transition-colors hover:border-zinc-700";

export function TextField({
  id,
  label,
  value,
  placeholder,
  hint,
  type = "text",
  autoFocus,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  /** Small line under the input, e.g. the composed SIP URI. */
  hint?: string;
  type?: "text" | "password";
  autoFocus?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-2 block text-sm font-medium text-white">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className={cn(INPUT_SHELL, "h-10 px-3 outline-none placeholder:text-zinc-500 focus:border-teal-500/60")}
      />
      {hint ? <p className="mt-2 text-xs text-white/40">{hint}</p> : null}
    </div>
  );
}

/**
 * Number field with the dial-code flag button.
 *
 * The input holds the full E.164 number, so picking a country swaps the
 * leading dial code rather than keeping a prefix the user can't see or edit.
 */
export function PhoneField({
  id,
  label,
  value,
  country,
  autoFocus,
  onChange,
  onCountryChange,
}: {
  id: string;
  label: string;
  value: string;
  country: Country;
  autoFocus?: boolean;
  onChange: (v: string) => void;
  onCountryChange: (c: Country) => void;
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const ref = useDismiss(open, () => setOpen(false));

  const pickCountry = (next: Country) => {
    onCountryChange(next);
    setOpen(false);
    // Keep the typed digits, re-prefixed with the new country's dial code.
    const rest = value.startsWith(country.dial) ? value.slice(country.dial.length) : value;
    onChange(rest ? `${next.dial}${rest}` : "");
  };

  return (
    <div>
      <label htmlFor={id} className="mb-2 block text-sm font-medium text-white">
        {label}
      </label>

      <div ref={ref} className="relative">
        <div
          className={cn(
            INPUT_SHELL,
            "flex h-10 items-center focus-within:border-teal-500/60",
          )}
        >
          <button
            ref={triggerRef}
            type="button"
            aria-label={`Country: ${country.name}`}
            aria-expanded={open}
            onClick={() => {
              if (!open) setDirection(pickDropDirection(triggerRef.current, 260));
              setOpen((v) => !v);
            }}
            className="flex h-full cursor-pointer items-center gap-1.5 rounded-l-md pl-3 pr-2 text-white/60 transition-colors hover:text-white"
          >
            <span className="text-base leading-none">{country.flag}</span>
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
          </button>

          <span aria-hidden className="h-5 w-px shrink-0 bg-zinc-800" />

          <input
            id={id}
            value={value}
            autoFocus={autoFocus}
            placeholder={`${country.dial}4156021922`}
            onChange={(e) => onChange(e.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent px-3 text-sm text-white outline-none placeholder:text-zinc-500"
          />
        </div>

        {open ? (
          <div
            className={cn(
              "absolute left-0 z-[70] max-h-[240px] w-[260px] overflow-y-auto overscroll-contain rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl",
              dropClasses(direction),
            )}
          >
            {COUNTRIES.map((c) => (
              <button
                key={c.code}
                type="button"
                onClick={() => pickCountry(c)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-zinc-800",
                  c.code === country.code && "bg-zinc-800/60",
                )}
              >
                <span className="text-base leading-none">{c.flag}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-white">{c.name}</span>
                <span className="shrink-0 font-mono text-xs text-white/40">{c.dial}</span>
                {c.code === country.code ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Bordered note with the teal info dot — the callouts on the Acalys number form. */
export function InfoCard({
  title,
  tagline,
  children,
}: {
  title: string;
  tagline: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3 rounded-lg border border-zinc-800 bg-white/[0.02] p-4">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-teal-400" />
      <div className="min-w-0">
        <p className="text-sm font-semibold text-white">
          {title} <span className="font-normal text-white/50">• {tagline}</span>
        </p>
        <p className="mt-1.5 text-sm leading-[22px] text-white/50">{children}</p>
      </div>
    </div>
  );
}

/** Checkbox with the description sitting under its label. */
export function CheckboxField({
  id,
  label,
  description,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex gap-2.5">
      <button
        id={id}
        type="button"
        role="checkbox"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          "mt-0.5 flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border transition-colors",
          checked ? "border-teal-500 bg-teal-600 text-white" : "border-zinc-700 hover:border-zinc-600",
        )}
      >
        {checked ? <Check className="h-3 w-3" /> : null}
      </button>
      <div className="min-w-0">
        <button
          type="button"
          onClick={() => onChange(!checked)}
          className="block cursor-pointer text-left text-sm font-medium text-white"
        >
          {label}
        </button>
        <p className="mt-1 pl-0 text-xs leading-[18px] text-white/40">{description}</p>
      </div>
    </div>
  );
}

/** External documentation link. */
export function DocsLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="block text-sm text-blue-400 transition-colors hover:text-blue-300 hover:underline"
    >
      {children}
    </a>
  );
}
