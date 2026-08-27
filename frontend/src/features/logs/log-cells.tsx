"use client";

/**
 * Cell renderers shared by the log tables — ids, chips, timestamps, and the
 * Assistant / Squad owner cell that links through to whatever ran the call.
 */

import Link from "next/link";
import { Globe, MoreVertical, PhoneIncoming, PhoneOutgoing, User } from "lucide-react";
import { cn } from "@/lib/utils";
import { SquadsIcon } from "@/components/dashboard/icons";
import { shortenId } from "@/lib/seeded-random";
import type { ApiMethod, CallLogType, LogOwner, SessionStatus } from "@/types/acalys-logs";

/** Truncated ids are rendered in mono so the 4-char stems line up. */
export function IdCell({ value, title }: { value: string; title?: string }) {
  return (
    <span title={title} className="block truncate font-mono text-xs text-white/70">
      {value}
    </span>
  );
}

export function MutedCell({ value }: { value: string | null }) {
  return <span className="block truncate text-sm text-white/70">{value ?? "-"}</span>;
}

/**
 * The owner cell: name on top, id beneath, the whole thing a link.
 * Each owner is addressed by id, so the link opens the one the row names rather
 * than a list the reader then has to search.
 */
export function OwnerCell({ owner }: { owner: LogOwner }) {
  const href =
    owner.kind === "squad"
      ? `/squads/${encodeURIComponent(owner.id)}`
      : `/assistants/${encodeURIComponent(owner.id)}`;
  const Icon = owner.kind === "squad" ? SquadsIcon : User;

  return (
    <Link
      href={href}
      title={`${owner.name} · ${owner.id}`}
      className="group block min-w-0"
      onClick={(event) => event.stopPropagation()}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Icon className="h-3.5 w-3.5 shrink-0 text-white/40 transition-colors group-hover:text-teal-400" />
        <span className="truncate text-sm text-white/90 transition-colors group-hover:text-teal-300 group-hover:underline">
          {owner.name}
        </span>
      </span>
      <span className="mt-0.5 block truncate font-mono text-[11px] text-white/35">
        {shortenId(owner.id)}
      </span>
    </Link>
  );
}

const CALL_TYPE_ICON = {
  "Inbound Phone Call": PhoneIncoming,
  "Outbound Phone Call": PhoneOutgoing,
  "Web Call": Globe,
} as const;

const CALL_TYPE_LABEL = {
  "Inbound Phone Call": "Inbound",
  "Outbound Phone Call": "Outbound",
  "Web Call": "Web",
} as const;

export function TypeChip({ type }: { type: CallLogType }) {
  const Icon = CALL_TYPE_ICON[type];
  return (
    <span
      title={type}
      className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full bg-violet-500/10 px-2 py-0.5 text-xs text-violet-300"
    >
      <Icon className="h-3 w-3 shrink-0" />
      {CALL_TYPE_LABEL[type]}
    </span>
  );
}

/** How each `endedReason` reads in the table, and how alarming it looks. */
const ENDED_REASON_CHIP: Record<string, { label: string; tone: "ok" | "warn" | "error" }> = {
  "customer-ended-call": { label: "Customer", tone: "ok" },
  "assistant-ended-call": { label: "Assistant", tone: "ok" },
  "assistant-forwarded-call": { label: "Forwarded", tone: "ok" },
  "customer-did-not-answer": { label: "No Answer", tone: "warn" },
  "silence-timed-out": { label: "Silence", tone: "warn" },
  "exceeded-max-duration": { label: "Max Duration", tone: "warn" },
  "pipeline-error-openai-llm-failed": { label: "Pipeline Error", tone: "error" },
  "call.in-progress.error-assistant-did-not-receive-customer-audio": {
    label: "Audio Error",
    tone: "error",
  },
};

const TONE_CLASS = {
  ok: "bg-teal-500/10 text-teal-300",
  warn: "bg-amber-500/10 text-amber-300",
  error: "bg-rose-500/10 text-rose-300",
} as const;

export function EndedReasonChip({ reason }: { reason: string | null }) {
  if (!reason) return <span className="text-sm text-white/35">—</span>;
  const chip = ENDED_REASON_CHIP[reason] ?? { label: reason, tone: "warn" as const };
  return (
    <span
      title={reason}
      className={cn("inline-block max-w-full truncate rounded-full px-2 py-0.5 text-xs", TONE_CLASS[chip.tone])}
    >
      {chip.label}
    </span>
  );
}

export function StatusChip({ status }: { status: SessionStatus }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 text-xs",
        status === "Active" ? "bg-emerald-500/10 text-emerald-300" : "bg-white/5 text-white/60",
      )}
    >
      {status}
    </span>
  );
}

/** Colour per verb, so a page of GETs reads differently from a POST burst. */
const METHOD_CLASS: Record<ApiMethod, string> = {
  GET: "bg-emerald-500/10 text-emerald-300",
  POST: "bg-sky-500/10 text-sky-300",
  PATCH: "bg-amber-500/10 text-amber-300",
  DELETE: "bg-rose-500/10 text-rose-300",
};

export function MethodChip({ method }: { method: ApiMethod }) {
  return (
    <span className={cn("inline-block rounded-md px-2 py-0.5 font-mono text-xs", METHOD_CLASS[method])}>
      {method}
    </span>
  );
}

export function HttpCodeChip({ code }: { code: number }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 font-mono text-xs",
        code < 300 ? "bg-teal-500/10 text-teal-300" : "bg-rose-500/10 text-rose-300",
      )}
    >
      {code}
    </span>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Aug 17, 2026, 03:17` — formatted in UTC to match the dataset. */
export function formatLogTime(isoString: string): string {
  const d = new Date(Date.parse(isoString));
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes(),
  )}`;
}

export function TimeCell({ value }: { value: string | null }) {
  return <span className="block truncate text-sm text-white/80">{value ? formatLogTime(value) : "—"}</span>;
}

export function NumberCell({ value }: { value: string }) {
  return <span className="block truncate font-mono text-sm tabular-nums text-white/80">{value}</span>;
}

/** The `⋮` row menu. Presentational — no actions are wired up yet. */
export function RowActions() {
  return (
    <span className="flex justify-end">
      <span
        aria-hidden
        className="flex h-7 w-7 items-center justify-center rounded-md text-white/40 transition-colors hover:bg-white/10 hover:text-white"
      >
        <MoreVertical className="h-4 w-4" />
      </span>
    </span>
  );
}
