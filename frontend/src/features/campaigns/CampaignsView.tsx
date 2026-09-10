"use client";

/**
 * Build → Outbound. The campaign list, and the empty state that leads into the wizard.
 *
 * Server-backed now. The row shows what an operator actually asks of a running campaign --
 * how far through it is, how many people picked up -- rather than a contact count that never
 * changed. Everything visual is unchanged: same header, same card treatment, same empty state.
 */

import Link from "next/link";
import { useState } from "react";
import { AlertTriangle, Archive, Copy, PhoneOutgoing, Plus, XCircle } from "lucide-react";
import { ComposerIcon } from "@/components/dashboard/icons";
import { formatLogTime } from "../logs/log-cells";
import { useCampaigns } from "@/features/campaigns/use-campaigns";
import { messageOf } from "@/lib/api/client";
import {
  audienceSize,
  campaignStatusLabel,
  pickupRate,
  remainingCalls,
  type CampaignStatus,
  type CampaignSummary,
} from "@/lib/api/campaigns";
import { cn } from "@/lib/utils";

/** Archived campaigns stay out of the working list; their history is preserved, not deleted. */
const ACTIVE_STATUSES: CampaignStatus[] = ["scheduled", "in-progress", "ended", "cancelled"];

export function CampaignsView() {
  const { campaigns, hydrated, error, cancelCampaign, archiveCampaign, duplicateCampaign } = useCampaigns();
  const [showArchived, setShowArchived] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const visible = campaigns.filter((campaign) =>
    showArchived ? campaign.status === "archived" : ACTIVE_STATUSES.includes(campaign.status));

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusyId(id);
    setActionError(null);
    try {
      await action();
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Campaigns</h1>

        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            aria-pressed={showArchived}
            onClick={() => setShowArchived((value) => !value)}
            className={cn(
              "flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 px-2.5 text-sm font-medium transition-colors",
              showArchived ? "bg-zinc-800 text-white" : "bg-neutral-900 text-white/70 hover:bg-zinc-800",
            )}
          >
            <Archive className="h-3.5 w-3.5" />
            Archived
          </button>
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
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
          <Link
            href="/campaigns/new"
            className="flex h-8 items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create campaign
          </Link>
        </div>
      </div>

      {error || actionError ? (
        <p className="flex items-center gap-2 border-b border-zinc-800 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {actionError ?? error}
        </p>
      ) : null}

      {/* Nothing renders until the first load resolves, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="grow" />
      ) : visible.length === 0 ? (
        <div className="flex grow flex-col items-center justify-center px-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-zinc-800/70">
            <PhoneOutgoing className="h-5 w-5 text-white/45" />
          </span>
          <h2 className="mt-5 text-xl font-semibold text-white">
            {showArchived ? "No archived campaigns" : "No campaigns yet"}
          </h2>
          <p className="mt-2 text-sm text-white/50">
            {showArchived
              ? "Archived campaigns keep their contacts, calls and history."
              : "Create your first campaign to start reaching out to customers"}
          </p>
          {!showArchived ? (
            <Link
              href="/campaigns/new"
              className="mt-6 flex h-10 items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <Plus className="h-4 w-4" />
              Create campaign
            </Link>
          ) : null}
        </div>
      ) : (
        <div className="hide-scrollbar grow overflow-y-auto p-4">
          <ul className="mx-auto flex max-w-[900px] flex-col gap-2">
            {visible.map((campaign) => (
              <CampaignRow
                key={campaign.id}
                campaign={campaign}
                busy={busyId === campaign.id}
                onCancel={() => run(campaign.id, () => cancelCampaign(campaign.id))}
                onArchive={() => run(campaign.id, () => archiveCampaign(campaign.id))}
                onDuplicate={() => run(campaign.id, () => duplicateCampaign(campaign.id, `${campaign.name} (copy)`))}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function CampaignRow({
  campaign,
  busy,
  onCancel,
  onArchive,
  onDuplicate,
}: {
  campaign: CampaignSummary;
  busy: boolean;
  onCancel: () => void;
  onArchive: () => void;
  onDuplicate: () => void;
}) {
  const audience = audienceSize(campaign.contactCounters);
  const remaining = remainingCalls(campaign.contactCounters);
  const rate = pickupRate(campaign.callMetrics);
  const cancellable = campaign.status === "scheduled" || campaign.status === "in-progress";

  return (
    <li className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-teal-500/30 bg-teal-500/10">
        <PhoneOutgoing className="h-4 w-4 text-teal-300" />
      </span>
      <Link href={`/campaigns/${campaign.id}`} className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-white hover:underline">
          {campaign.name}
        </span>
        <span className="block truncate text-xs text-white/40">
          {audience.toLocaleString()} contact{audience === 1 ? "" : "s"}
          {remaining > 0 ? ` · ${remaining.toLocaleString()} remaining` : ""}
          {rate !== null ? ` · ${Math.round(rate * 100)}% pick-up` : ""}
          {" · Created "}
          {formatLogTime(campaign.createdAt)}
        </span>
      </Link>
      <StatusPill status={campaign.status} />

      {cancellable ? (
        <button
          type="button"
          disabled={busy}
          aria-label={`Cancel ${campaign.name}`}
          onClick={onCancel}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-amber-500/10 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <XCircle className="h-4 w-4" />
        </button>
      ) : null}
      <button
        type="button"
        disabled={busy}
        aria-label={`Duplicate ${campaign.name}`}
        onClick={onDuplicate}
        className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-zinc-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Copy className="h-4 w-4" />
      </button>
      {campaign.status !== "archived" ? (
        <button
          type="button"
          disabled={busy}
          aria-label={`Archive ${campaign.name}`}
          onClick={onArchive}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-zinc-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Archive className="h-4 w-4" />
        </button>
      ) : null}
    </li>
  );
}

const STATUS_TONE: Record<CampaignStatus, string> = {
  scheduled: "bg-sky-500/10 text-sky-300",
  "in-progress": "bg-teal-500/10 text-teal-300",
  ended: "bg-white/[0.07] text-white/70",
  cancelled: "bg-amber-500/10 text-amber-300",
  archived: "bg-white/[0.05] text-white/45",
};

export function StatusPill({ status }: { status: CampaignStatus }) {
  return (
    <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-xs", STATUS_TONE[status])}>
      {campaignStatusLabel(status)}
    </span>
  );
}
