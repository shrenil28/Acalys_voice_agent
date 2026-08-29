"use client";

/**
 * Pieces shared by the issues table and the issue detail page: the category
 * badge, severity and status chips, and the toast that confirms a status change.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, Cpu, Server, ShieldCheck, Sparkles, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import type { MonitorCategory } from "@/types/acalys-monitor";
import type { IssueSeverity, IssueStatus } from "./issues-data";

export const CATEGORY_STYLE: Record<MonitorCategory, { icon: typeof Cpu; wrap: string; tone: string }> = {
  Infrastructure: { icon: Server, wrap: "bg-orange-600/10", tone: "text-orange-600" },
  Technical: { icon: Cpu, wrap: "bg-sky-600/10", tone: "text-sky-600" },
  Effectiveness: { icon: Sparkles, wrap: "bg-emerald-600/10", tone: "text-emerald-600" },
  Compliance: { icon: ShieldCheck, wrap: "bg-pink-500/10", tone: "text-pink-500" },
};

export function CategoryIcon({
  category,
  size = "sm",
}: {
  category: MonitorCategory;
  size?: "sm" | "xs";
}) {
  const style = CATEGORY_STYLE[category];
  const Icon = style.icon;
  return (
    <span
      aria-label={category}
      className={cn("flex items-center justify-center rounded", style.wrap, size === "sm" ? "h-4 w-4" : "h-5 w-5")}
    >
      <Icon className={cn(style.tone, size === "sm" ? "h-2.5 w-2.5" : "h-3 w-3")} />
    </span>
  );
}

/** The chip beside a monitor's category on the detail rail. */
export function CategoryChip({ category }: { category: MonitorCategory }) {
  const style = CATEGORY_STYLE[category];
  const Icon = style.icon;
  return (
    <span className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-white/85">
      <Icon className={cn("h-3 w-3", style.tone)} />
      {category}
    </span>
  );
}

export function SeverityChip({ severity }: { severity: IssueSeverity }) {
  const critical = severity === "Critical";
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
        critical ? "bg-red-950/60 text-red-300" : "bg-yellow-950/50 text-yellow-300",
      )}
    >
      {critical ? <CircleAlert className="h-3.5 w-3.5" /> : <TriangleAlert className="h-3.5 w-3.5" />}
      {severity}
    </span>
  );
}

const STATUS_DOT: Record<IssueStatus, string> = {
  New: "bg-sky-400",
  Acknowledged: "bg-amber-400",
  Resolved: "bg-emerald-400",
};

export function StatusPill({ status, className }: { status: IssueStatus; className?: string }) {
  return (
    <span className={cn("flex items-center gap-2", className)}>
      <span className={cn("block h-2 w-2 rounded-full", STATUS_DOT[status])} />
      <span className="text-white/80">{status}</span>
    </span>
  );
}

export type ToastTone = "success" | "error";
export type ToastMessage = { title: string; body: string; tone: ToastTone };

/**
 * How long a message stays up.
 *
 * A failure is not a confirmation: it usually names something the reader has to act on, and
 * three seconds is not long enough to read a sentence and decide what to do about it.
 */
const DISMISS_AFTER_MS: Record<ToastTone, number> = { success: 3_400, error: 8_000 };

/** Fire-and-forget notification, dismissed on its own after a few seconds. */
export function useToast() {
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const show = useCallback((title: string, body: string, tone: ToastTone = "success") => {
    // A second message must not inherit the first one's timer, or it vanishes early.
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    setToast({ title, body, tone });
    timer.current = window.setTimeout(() => setToast(null), DISMISS_AFTER_MS[tone]);
  }, []);

  const dismiss = useCallback(() => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    setToast(null);
  }, []);

  useEffect(() => () => {
    // A timer that outlives the component would call setState on an unmounted tree.
    if (timer.current !== undefined) window.clearTimeout(timer.current);
  }, []);

  return { toast, show, dismiss };
}

export function Toast({ toast, onDismiss }: { toast: ToastMessage | null; onDismiss: () => void }) {
  if (!toast) return null;
  const failed = toast.tone === "error";
  return (
    <div
      // Announced assertively when something went wrong: a failure the reader has to act on
      // should not wait politely behind whatever else is being read out.
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      onClick={onDismiss}
      className={cn(
        "modal-rise-in fixed bottom-5 right-5 z-[120] w-[320px] cursor-pointer rounded-lg border px-4 py-3 shadow-2xl",
        // Above every dialog, so an error raised by a modal action is visible without the
        // modal having to render an error surface of its own.
        failed ? "border-red-500/40 bg-[#2A1416]" : "border-zinc-800 bg-neutral-900",
      )}
    >
      <p className={cn("text-sm font-medium", failed ? "text-red-100" : "text-white/90")}>{toast.title}</p>
      <p className={cn("mt-0.5 text-sm", failed ? "text-red-200/75" : "text-white/55")}>{toast.body}</p>
    </div>
  );
}
