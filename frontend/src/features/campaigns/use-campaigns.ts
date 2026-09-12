"use client";

/**
 * Campaigns store, server-backed.
 *
 * Campaigns used to live in `localStorage` under `acalys.campaigns.v1`, so a campaign existed
 * only in the browser that made it. They are durable organization state now: a campaign is a
 * record of real phone calls to real people, and it has to survive the tab that launched it,
 * be visible to colleagues, and be the same thing the worker is dialing from.
 *
 * The old key is not read, not migrated and not written. There is nothing in it worth keeping
 * -- those campaigns never dialed anybody -- and leaving a reader behind would mean two
 * sources of truth for a list that decides who gets called.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  archiveCampaign as archiveCampaignRequest,
  cancelCampaign as cancelCampaignRequest,
  createCampaign as createCampaignRequest,
  duplicateCampaign as duplicateCampaignRequest,
  listCampaigns,
  type CampaignSummary,
  type CreateCampaignInput,
} from "@/lib/api/campaigns";
import { messageOf } from "@/lib/api/client";

export type CampaignsStore = {
  campaigns: CampaignSummary[];
  /** False until the first load resolves, so the empty state cannot flash. */
  hydrated: boolean;
  /** Set when a request fails, so the UI can say so instead of looking empty. */
  error: string | null;
  refresh: () => Promise<void>;
  createCampaign: (input: CreateCampaignInput, idempotencyKey: string) => Promise<CampaignSummary>;
  cancelCampaign: (id: string) => Promise<void>;
  archiveCampaign: (id: string) => Promise<void>;
  duplicateCampaign: (id: string, name: string) => Promise<CampaignSummary>;
};

export function useCampaigns(options: { pollMs?: number } = {}): CampaignsStore {
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      // Counters come with the list because the list SHOWS them -- audience, remaining,
      // pick-up rate. Fetching without them and then filling in per row would be the N+1 the
      // API's batching exists to avoid.
      const page = await listCampaigns({ includeCounters: true, limit: 100 }, controller.signal);
      setCampaigns(page.results);
      setError(null);
    } catch (cause) {
      // A cancelled request is not a failure to report: a newer load superseded it, or the
      // view unmounted.
      if ((cause as Error)?.name === "AbortError") return;
      setError(messageOf(cause));
    } finally {
      if (!controller.signal.aborted) setHydrated(true);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  /**
   * Refresh while a campaign is running.
   *
   * A campaign progresses on the worker's schedule, not on the browser's, so a list showing
   * "in progress, 0 of 400 done" for a minute is showing stale truth. Polling stops entirely
   * when nothing is live, so an idle dashboard makes no requests.
   */
  const pollMs = options.pollMs ?? 5_000;
  const hasLiveCampaign = campaigns.some(
    (campaign) => campaign.status === "in-progress" || campaign.status === "scheduled",
  );
  useEffect(() => {
    if (!hasLiveCampaign || pollMs <= 0) return;
    const timer = setInterval(() => { void load(); }, pollMs);
    return () => clearInterval(timer);
  }, [hasLiveCampaign, pollMs, load]);

  const createCampaign = useCallback(async (input: CreateCampaignInput, idempotencyKey: string) => {
    const created = await createCampaignRequest(input, idempotencyKey);
    setCampaigns((previous) => [created, ...previous.filter((campaign) => campaign.id !== created.id)]);
    return created;
  }, []);

  /** Replace in place rather than reloading: the response IS the new state of that row. */
  const applyUpdate = useCallback((updated: CampaignSummary) => {
    setCampaigns((previous) => previous.map((campaign) =>
      campaign.id === updated.id ? { ...campaign, ...updated } : campaign));
  }, []);

  const cancelCampaign = useCallback(async (id: string) => {
    applyUpdate(await cancelCampaignRequest(id));
  }, [applyUpdate]);

  const archiveCampaign = useCallback(async (id: string) => {
    applyUpdate(await archiveCampaignRequest(id));
  }, [applyUpdate]);

  const duplicateCampaign = useCallback(async (id: string, name: string) => {
    const created = await duplicateCampaignRequest(id, name, `campdup_${crypto.randomUUID()}`);
    setCampaigns((previous) => [created, ...previous]);
    return created;
  }, []);

  return {
    campaigns,
    hydrated,
    error,
    refresh: load,
    createCampaign,
    cancelCampaign,
    archiveCampaign,
    duplicateCampaign,
  };
}

/**
 * One campaign and its contacts, for the detail view.
 *
 * Separate from the list store because the questions are different: a list needs many campaigns
 * shallowly, a detail view needs one campaign deeply and a page of its audience. Sharing one
 * store would mean either over-fetching for the list or under-fetching for the detail.
 */
export function useCampaign(id: string | null, options: { pollMs?: number } = {}) {
  const [campaign, setCampaign] = useState<CampaignSummary | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const { getCampaign } = await import("@/lib/api/campaigns");
      setCampaign(await getCampaign(id, { includeCounters: true }, controller.signal));
      setError(null);
    } catch (cause) {
      if ((cause as Error)?.name === "AbortError") return;
      setError(messageOf(cause));
    } finally {
      if (!controller.signal.aborted) setHydrated(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  const pollMs = options.pollMs ?? 5_000;
  const live = campaign?.status === "in-progress" || campaign?.status === "scheduled";
  useEffect(() => {
    if (!live || pollMs <= 0) return;
    const timer = setInterval(() => { void load(); }, pollMs);
    return () => clearInterval(timer);
  }, [live, pollMs, load]);

  return { campaign, hydrated, error, refresh: load };
}
