/**
 * Outbound campaigns — a caller, a contact list, and a schedule.
 *
 * The wizard collects all three steps before anything is stored, so a draft
 * only becomes a `Campaign` when the last step is confirmed.
 */

import type { HttpHeader } from "@/features/settings/webhook-fields";

export type CampaignCaller = "assistant" | "squad";

export type CampaignContact = { id: string; number: string; name: string };

export type CampaignWebhook = {
  serverUrl: string;
  /** Seconds, 1–30 — the wizard's ceiling is lower than the org's. */
  timeout: number;
  credentialId: string;
  headers: HttpHeader[];
  staticIps: boolean;
  preDialWebhook: boolean;
  serverMessages: boolean;
};

export type CampaignDraft = {
  name: string;
  phoneNumberId: string;
  caller: CampaignCaller;
  /** An assistant id or squad id, depending on `caller`. */
  callerId: string;
  maxConcurrency: number;
  webhook: CampaignWebhook;
  contacts: CampaignContact[];
  /** "now" sends on create; "later" uses `scheduledFor`. */
  scheduleMode: string;
  scheduledFor: string;
};

export type Campaign = CampaignDraft & {
  id: string;
  status: string;
  createdAt: string;
};

export function emptyWebhook(): CampaignWebhook {
  return {
    serverUrl: "",
    timeout: 20,
    credentialId: "none",
    headers: [],
    staticIps: false,
    preDialWebhook: false,
    serverMessages: false,
  };
}

export function emptyCampaignDraft(maxConcurrency: number): CampaignDraft {
  return {
    name: "",
    phoneNumberId: "",
    caller: "assistant",
    callerId: "",
    maxConcurrency,
    webhook: emptyWebhook(),
    contacts: [],
    scheduleMode: "now",
    scheduledFor: "",
  };
}

/** Step 1 needs a name, a number, and someone to place the calls. */
export function detailsComplete(draft: CampaignDraft): boolean {
  return draft.name.trim() !== "" && draft.phoneNumberId !== "" && draft.callerId !== "";
}
