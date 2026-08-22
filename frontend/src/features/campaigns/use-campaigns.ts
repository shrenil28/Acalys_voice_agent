"use client";

/**
 * Campaigns store — the same localStorage-backed external store as the other
 * features.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { Campaign, CampaignDraft } from "@/types/acalys-campaign";

const STORAGE_KEY = "acalys.campaigns.v1";

const EMPTY: Campaign[] = [];
let cache: Campaign[] | null = null;
const listeners = new Set<() => void>();

function read(): Campaign[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as Campaign[]) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: Campaign[]) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked; the in-memory list still works.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The server has no storage, so it renders the empty list. */
function serverSnapshot(): Campaign[] {
  return EMPTY;
}

const noopSubscribe = () => () => {};

export function useCampaigns() {
  const campaigns = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so the empty state can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createCampaign = useCallback((draft: CampaignDraft) => {
    const campaign: Campaign = {
      ...draft,
      id: crypto.randomUUID(),
      status: draft.scheduleMode === "now" ? "In progress" : "Scheduled",
      createdAt: new Date().toISOString(),
    };
    write([campaign, ...read()]);
    return campaign;
  }, []);

  const deleteCampaign = useCallback((id: string) => {
    write(read().filter((campaign) => campaign.id !== id));
  }, []);

  return { campaigns, hydrated, createCampaign, deleteCampaign };
}
