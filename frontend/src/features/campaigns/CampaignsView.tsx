"use client";

/**
 * Build → Outbound. The campaign list, and the empty state that leads into
 * the wizard.
 */

import Link from "next/link";
import { PhoneOutgoing, Plus, Trash2 } from "lucide-react";
import { ComposerIcon } from "@/components/dashboard/icons";
import { formatLogTime } from "../logs/log-cells";
import { useCampaigns } from "@/features/campaigns/use-campaigns";

export function CampaignsView() {
  const { campaigns, hydrated, deleteCampaign } = useCampaigns();

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Campaigns</h1>

        <div className="ml-auto flex items-center gap-2">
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

      {/* Nothing renders until storage is read, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="grow" />
      ) : campaigns.length === 0 ? (
        <div className="flex grow flex-col items-center justify-center px-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-zinc-800/70">
            <PhoneOutgoing className="h-5 w-5 text-white/45" />
          </span>
          <h2 className="mt-5 text-xl font-semibold text-white">No campaigns yet</h2>
          <p className="mt-2 text-sm text-white/50">
            Create your first campaign to start reaching out to customers
          </p>
          <Link
            href="/campaigns/new"
            className="mt-6 flex h-10 items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create campaign
          </Link>
        </div>
      ) : (
        <div className="hide-scrollbar grow overflow-y-auto p-4">
          <ul className="mx-auto flex max-w-[900px] flex-col gap-2">
            {campaigns.map((campaign) => (
              <li
                key={campaign.id}
                className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-teal-500/30 bg-teal-500/10">
                  <PhoneOutgoing className="h-4 w-4 text-teal-300" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-white">
                    {campaign.name}
                  </span>
                  <span className="block truncate text-xs text-white/40">
                    {campaign.contacts.length} contact
                    {campaign.contacts.length === 1 ? "" : "s"} · Created{" "}
                    {formatLogTime(campaign.createdAt)}
                  </span>
                </span>
                <span className="shrink-0 rounded-full bg-white/[0.07] px-2.5 py-0.5 text-xs text-white/70">
                  {campaign.status}
                </span>
                <button
                  type="button"
                  aria-label={`Delete ${campaign.name}`}
                  onClick={() => deleteCampaign(campaign.id)}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
