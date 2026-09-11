"use client";

/**
 * One campaign: what it is, how far through it is, and what happened to each contact.
 *
 * The contact table opens the EXISTING Call detail panel rather than rebuilding transcript,
 * recording or analysis views here. A campaign's Call is an ordinary Call, so the component
 * that already knows how to show one -- with its transcript, logs, analysis, structured
 * outputs, messages, cost and latency tabs -- is the one that shows it, in place, without
 * leaving the campaign.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Archive, ChevronLeft, Copy, PhoneOutgoing, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { formatLogTime } from "../logs/log-cells";
import { CallDetailPanel } from "../logs/CallDetailPanel";
import { getDashboardCall, type DashboardCall } from "@/lib/api/calls";
import { StatusPill } from "./CampaignsView";
import { useCampaign, useCampaigns } from "@/features/campaigns/use-campaigns";
import { messageOf } from "@/lib/api/client";
import {
  CONTACT_STATUS_FILTERS,
  audienceSize,
  contactStatusLabel,
  listCampaignContacts,
  pickupRate,
  remainingCalls,
  type CampaignContact,
  type CampaignContactStatus,
} from "@/lib/api/campaigns";

const PAGE_SIZE = 50;

export function CampaignDetailView({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const { campaign, hydrated, error, refresh } = useCampaign(campaignId);
  const { cancelCampaign, archiveCampaign } = useCampaigns({ pollMs: 0 });

  const [statusFilter, setStatusFilter] = useState<CampaignContactStatus | null>(null);
  const [page, setPage] = useState(1);
  const [contacts, setContacts] = useState<CampaignContact[]>([]);
  const [totalContacts, setTotalContacts] = useState(0);
  const [contactsError, setContactsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [openCallId, setOpenCallId] = useState<string | null>(null);
  const [callDetail, setCallDetail] = useState<DashboardCall | null>(null);
  const [callError, setCallError] = useState<string | null>(null);

  /** The dialed contacts, in table order: what Prev/Next in the Call panel step through. */
  const dialed = useMemo(() => contacts.filter((contact) => contact.callId), [contacts]);
  const openIndex = useMemo(
    () => dialed.findIndex((contact) => contact.callId === openCallId),
    [dialed, openCallId],
  );

  /**
   * Load the open Call, re-polling while it is still live.
   *
   * Same contract the Logs panel uses: a Call that has not ended yet is still accumulating
   * transcript and cost, so the panel would otherwise show a frozen half of a conversation.
   */
  useEffect(() => {
    if (!openCallId) {
      setCallDetail(null);
      setCallError(null);
      return;
    }
    let disposed = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const poll = async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const next = await getDashboardCall(openCallId, controller.signal);
        if (disposed) return;
        setCallDetail(next);
        setCallError(null);
        if (next.status !== "ended") timer = window.setTimeout(poll, 3000);
      } catch (cause) {
        if (disposed || controller.signal.aborted) return;
        setCallError(messageOf(cause));
      }
    };
    void poll();

    return () => {
      disposed = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [openCallId]);

  const loadContacts = useCallback(async () => {
    try {
      const result = await listCampaignContacts(campaignId, {
        page,
        limit: PAGE_SIZE,
        ...(statusFilter ? { status: [statusFilter] } : {}),
      });
      setContacts(result.results);
      setTotalContacts(result.metadata.totalItems);
      setContactsError(null);
    } catch (cause) {
      if ((cause as Error)?.name === "AbortError") return;
      setContactsError(messageOf(cause));
    }
  }, [campaignId, page, statusFilter]);

  useEffect(() => { void loadContacts(); }, [loadContacts]);

  // A running campaign's contacts change on the worker's schedule, so the table follows it.
  const live = campaign?.status === "in-progress" || campaign?.status === "scheduled";
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => { void loadContacts(); }, 5_000);
    return () => clearInterval(timer);
  }, [live, loadContacts]);

  const counters = campaign?.contactCounters;
  const audience = audienceSize(counters);
  const remaining = remainingCalls(counters);
  const rate = pickupRate(campaign?.callMetrics);
  const totalPages = Math.max(1, Math.ceil(totalContacts / PAGE_SIZE));

  const statusOptions = useMemo(
    () => CONTACT_STATUS_FILTERS.map((status) => ({ id: status, label: contactStatusLabel(status) })),
    [],
  );

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setActionError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const cancellable = campaign?.status === "scheduled" || campaign?.status === "in-progress";

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <button
          type="button"
          aria-label="Back to campaigns"
          onClick={() => router.push("/campaigns")}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-zinc-800 text-white/60 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <h1 className="min-w-0 truncate font-semibold">{campaign?.name ?? "Campaign"}</h1>
        {campaign ? <StatusPill status={campaign.status} /> : null}

        <div className="ml-auto flex items-center gap-2">
          {cancellable ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(() => cancelCampaign(campaignId))}
              className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white/80 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <XCircle className="h-3.5 w-3.5" />
              Cancel
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            /**
             * Duplicate OPENS the wizard; it does not launch anything.
             *
             * Creating the copy here would have meant one click turning into ten thousand live
             * phone calls against configuration the operator has not looked at yet -- and a
             * duplicate is precisely when they most want to look, because the usual reason to
             * copy a campaign is to change something in it.
             *
             * So this hands the source to the wizard, which loads its settings and its real
             * audience and waits at the Launch button like any other new campaign.
             */
            onClick={() => router.push(`/campaigns/new?duplicateFrom=${encodeURIComponent(campaignId)}`)}
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white/80 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Copy className="h-3.5 w-3.5" />
            Duplicate
          </button>
          {campaign && campaign.status !== "archived" ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(() => archiveCampaign(campaignId))}
              className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white/80 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Archive className="h-3.5 w-3.5" />
              Archive
            </button>
          ) : null}
        </div>
      </div>

      {error || actionError || contactsError ? (
        <p className="flex items-center gap-2 border-b border-zinc-800 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {actionError ?? error ?? contactsError}
        </p>
      ) : null}

      {!hydrated ? (
        <div className="grow" />
      ) : !campaign ? (
        <div className="flex grow flex-col items-center justify-center text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-zinc-800/70">
            <PhoneOutgoing className="h-5 w-5 text-white/45" />
          </span>
          <h2 className="mt-5 text-xl font-semibold text-white">Campaign not found</h2>
        </div>
      ) : (
        <div className="hide-scrollbar grow overflow-y-auto p-4">
          <div className="mx-auto flex max-w-[1100px] flex-col gap-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <Stat label="Audience" value={audience.toLocaleString()} />
              <Stat label="Remaining" value={remaining.toLocaleString()} />
              <Stat label="Dialed" value={(campaign.callMetrics?.dialed ?? 0).toLocaleString()} />
              <Stat label="Connected" value={(campaign.callMetrics?.connected ?? 0).toLocaleString()} />
              <Stat label="Pick-up rate" value={rate === null ? "—" : `${Math.round(rate * 100)}%`} />
              <Stat
                label="Concurrency"
                value={String(campaign.maxConcurrency ?? "—")}
              />
            </div>

            <div className="rounded-lg border border-zinc-800 bg-neutral-900 p-4">
              <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Caller">
                  {campaign.squadId
                    ? <span className="font-mono text-xs text-white/70">Squad {campaign.squadId}</span>
                    : campaign.assistantId
                      ? <span className="font-mono text-xs text-white/70">Assistant {campaign.assistantId}</span>
                      : <span className="text-white/40">—</span>}
                </Field>
                <Field label="Phone number">
                  {campaign.phoneNumberId
                    ? <span className="font-mono text-xs text-white/70">{campaign.phoneNumberId}</span>
                    // Absent means this campaign uses a dial plan, where each contact carries
                    // its own number.
                    : <span className="text-white/50">Dial plan (per contact)</span>}
                </Field>
                <Field label="Schedule">
                  {campaign.schedulePlan
                    ? (
                      <span className="text-white/70">
                        {formatLogTime(campaign.schedulePlan.earliestAt)}
                        {campaign.schedulePlan.latestAt ? ` → ${formatLogTime(campaign.schedulePlan.latestAt)}` : ""}
                      </span>
                    )
                    : <span className="text-white/50">Started immediately</span>}
                </Field>
                <Field label="Created">
                  <span className="text-white/70">{formatLogTime(campaign.createdAt)}</span>
                </Field>
                <Field label="Pre-dial webhook">
                  <span className="text-white/70">
                    {campaign.predialPlan ? (campaign.predialPlan.enabled === false ? "Configured, disabled" : "Enabled") : "Not configured"}
                  </span>
                </Field>
                <Field label="Ended reason">
                  <span className="text-white/70">{campaign.endedReason ?? "—"}</span>
                </Field>
              </dl>
            </div>

            <div className="rounded-lg border border-zinc-800 bg-neutral-900">
              <div className="flex items-center gap-3 border-b border-zinc-800 p-3">
                <span className="text-sm font-medium text-white">Contacts</span>
                <span className="text-xs text-white/40">{totalContacts.toLocaleString()}</span>
                <div className="ml-auto w-[180px]">
                  <FilterSelect
                    value={statusFilter ?? ""}
                    options={statusOptions}
                    placeholder="All statuses"
                    triggerClassName="h-8"
                    onChange={(value) => {
                      setStatusFilter((value as CampaignContactStatus) || null);
                      setPage(1);
                    }}
                  />
                </div>
              </div>

              {contacts.length === 0 ? (
                <p className="py-10 text-center text-sm text-white/40">No contacts match this filter.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800/70 text-left text-xs text-white/45">
                        <th className="px-3 py-2 font-medium">Customer</th>
                        <th className="px-3 py-2 font-medium">Name</th>
                        <th className="px-3 py-2 font-medium">Status</th>
                        <th className="px-3 py-2 font-medium">Call</th>
                        <th className="px-3 py-2 font-medium">Dispatched</th>
                        <th className="px-3 py-2 font-medium">Ended reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {contacts.map((contact) => (
                        <tr key={contact.id} className="border-b border-zinc-800/40 last:border-0">
                          <td className="px-3 py-2 font-mono text-xs text-white/85">
                            {contact.callId ? (
                              // The number is the handle an operator actually recognises, so it
                              // is what opens the call. Contacts that were never dialed have
                              // nothing to open and stay plain text.
                              <button
                                type="button"
                                onClick={() => setOpenCallId(contact.callId!)}
                                aria-label={`Open the call to ${contact.number}`}
                                className="cursor-pointer text-teal-400 transition-colors hover:text-teal-300 hover:underline"
                              >
                                {contact.number}
                              </button>
                            ) : (
                              contact.number
                            )}
                          </td>
                          <td className="px-3 py-2 text-white/60">{contact.name ?? "—"}</td>
                          <td className="px-3 py-2">
                            <ContactStatusPill status={contact.status} />
                          </td>
                          <td className="px-3 py-2">
                            {contact.callId ? (
                              // Opens the EXISTING Call detail panel. A campaign never rebuilds it.
                              <button
                                type="button"
                                onClick={() => setOpenCallId(contact.callId!)}
                                className="cursor-pointer font-mono text-xs text-teal-400 transition-colors hover:text-teal-300 hover:underline"
                              >
                                {contact.callId}
                              </button>
                            ) : (
                              <span className="text-xs text-white/30">No call placed</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-xs text-white/50">
                            {contact.dispatchedAt ? formatLogTime(contact.dispatchedAt) : "—"}
                          </td>
                          <td className="px-3 py-2 text-xs text-white/50">{contact.endedReason ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {totalPages > 1 ? (
                <div className="flex items-center justify-between border-t border-zinc-800 p-3 text-xs text-white/50">
                  <span>Page {page} of {totalPages}</span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => setPage((value) => value - 1)}
                      className="h-7 cursor-pointer rounded-md border border-zinc-800 px-3 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={page >= totalPages}
                      onClick={() => setPage((value) => value + 1)}
                      className="h-7 cursor-pointer rounded-md border border-zinc-800 px-3 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {callDetail ? (
        <CallDetailPanel
          key={callDetail.id}
          call={callDetail}
          onClose={() => setOpenCallId(null)}
          onPrev={openIndex > 0 ? () => setOpenCallId(dialed[openIndex - 1]!.callId!) : undefined}
          onNext={openIndex >= 0 && openIndex < dialed.length - 1
            ? () => setOpenCallId(dialed[openIndex + 1]!.callId!)
            : undefined}
        />
      ) : openCallId && callError ? (
        <div className="fixed bottom-6 right-6 z-[100] max-w-sm rounded-md border border-rose-900/50 bg-[#202025] px-4 py-3 text-sm text-rose-200 shadow-2xl">
          <p>{callError}</p>
          <button
            type="button"
            onClick={() => setOpenCallId(null)}
            className="mt-2 cursor-pointer text-xs text-white/60 hover:text-white"
          >
            Close
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900 px-3 py-2.5">
      <p className="text-xs text-white/45">{label}</p>
      <p className="mt-1 text-lg font-semibold text-white">{value}</p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-white/45">{label}</dt>
      <dd className="mt-0.5 truncate">{children}</dd>
    </div>
  );
}

const CONTACT_TONE: Record<CampaignContactStatus, string> = {
  "contact.pending": "bg-white/[0.07] text-white/60",
  "contact.dispatched": "bg-sky-500/10 text-sky-300",
  "contact.completed": "bg-teal-500/10 text-teal-300",
  "contact.failed": "bg-rose-500/10 text-rose-300",
  "contact.skipped": "bg-amber-500/10 text-amber-300",
  "contact.predial-failed": "bg-orange-500/10 text-orange-300",
};

function ContactStatusPill({ status }: { status: CampaignContactStatus }) {
  return (
    <span className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-xs", CONTACT_TONE[status])}>
      {contactStatusLabel(status)}
    </span>
  );
}
