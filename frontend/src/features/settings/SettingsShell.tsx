"use client";

/**
 * The Settings area's own sidebar, sitting between the app rail and the page.
 *
 * Every /settings route renders inside it, so the nav lives in the segment
 * layout rather than in each view.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Braces, CreditCard, PanelLeft, ShieldCheck, SquareDashed, UserCircle, Users, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { isUnbackedRoute } from "@/lib/unbacked-routes";

type SettingsLink = { href: string; label: string; icon: React.ComponentType<{ className?: string }> };

const GROUPS: { label: string; links: SettingsLink[] }[] = [
  {
    label: "ORGANIZATION SETTINGS",
    links: [
      { href: "/settings/organization", label: "General Settings", icon: SquareDashed },
      { href: "/settings/billing", label: "Billing & Add-Ons", icon: CreditCard },
      { href: "/settings/members", label: "Members", icon: Users },
      { href: "/settings/integrations", label: "Integrations", icon: Wrench },
    ],
  },
  {
    label: "ACCOUNT SETTINGS",
    links: [
      { href: "/settings/profile", label: "Profile", icon: UserCircle },
      { href: "/settings/security", label: "Security", icon: ShieldCheck },
    ],
  },
];

/** Settings links without screens that have no server domain yet, dropping a group left empty (production readiness R5). */
export const VISIBLE_SETTINGS_GROUPS = GROUPS
  .map((group) => ({ ...group, links: group.links.filter((link) => !isUnbackedRoute(link.href)) }))
  .filter((group) => group.links.length > 0);

export function SettingsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  return (
    <div className="flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      <aside className="flex w-[278px] shrink-0 flex-col border-r border-zinc-800">
        <div className="flex h-[52px] shrink-0 items-center px-4">
          <h2 className="font-semibold">Settings</h2>
        </div>

        <nav className="hide-scrollbar flex-1 overflow-y-auto px-3 py-2">
          {VISIBLE_SETTINGS_GROUPS.map((group) => (
            <div key={group.label} className="mb-4">
              <p className="mb-1.5 px-2 font-mono text-[11px] tracking-wide text-white/35">
                {group.label}
              </p>
              {group.links.map((link) => {
                const Icon = link.icon;
                const active = pathname === link.href;
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    className={cn(
                      "mb-0.5 flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors",
                      active ? "bg-teal-500/10 text-teal-300" : "text-white/85 hover:bg-white/5",
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    {link.label}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="flex h-11 shrink-0 items-center gap-2 border-t border-zinc-800 px-4 text-xs text-white/35">
          <Braces className="h-3.5 w-3.5" />
          Version
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
    </div>
  );
}

/** Header every settings page shares: collapse glyph, title, Composer. */
export function SettingsHeader({ title }: { title: string }) {
  return (
    <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
      <span className="flex h-7 w-7 items-center justify-center rounded-md text-white/45">
        <PanelLeft className="h-4 w-4" />
      </span>
      <h1 className="font-semibold">{title}</h1>

      <Link
        href="/"
        aria-label="Open Composer"
        className="ml-auto flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
      >
        <span className="relative flex h-5 w-5 items-center justify-center">
          <span
            aria-hidden
            className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
          />
          <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
        </span>
        Composer
      </Link>
    </div>
  );
}

/** Bordered section card used across General Settings and Profile. */
export function SettingsCard({
  title,
  description,
  children,
  danger,
}: {
  title?: string;
  description?: string;
  children: React.ReactNode;
  danger?: boolean;
}) {
  return (
    <section
      className={cn(
        "rounded-lg border p-6",
        danger ? "border-red-500/40" : "border-zinc-800 bg-neutral-900/40",
      )}
    >
      {title ? (
        <h2 className={cn("text-base font-semibold", danger ? "text-red-400" : "text-white")}>
          {title}
        </h2>
      ) : null}
      {description ? <p className="mt-1 text-sm text-white/45">{description}</p> : null}
      {children}
    </section>
  );
}

export const SETTINGS_INPUT =
  "h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60";

export function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-5">
      <label htmlFor={htmlFor} className="mb-2 block text-sm font-medium text-white">
        {label}
      </label>
      {hint ? <p className="mb-2 -mt-1 text-xs text-white/45">{hint}</p> : null}
      {children}
    </div>
  );
}
