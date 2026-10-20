import { api } from "@/lib/api/client";

/**
 * When a campaign may dial, in ONE time zone for the whole campaign (Retell's batch-call shape).
 * `[start, end)` minutes since local midnight; omitted `days` means every day. Contacts wait
 * outside it. A schedule, not a calling-hours compliance control.
 */
export type CampaignWeekday = "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday" | "Sunday";
export type CampaignCallTimeWindow = {
  windows: Array<{ start: number; end: number }>;
  timezone: string;
  days?: CampaignWeekday[];
};

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a runtime 404.

/**
 * The Campaign resource, as the dashboard consumes it.
 *
 * These names mirror the public V2 contract exactly rather than being renamed into something
 * browser-flavoured. The dashboard is one client of the platform, not the platform's owner, and
 * a second vocabulary here would be a second thing to keep in step with the API.
 */

export type CampaignStatus = "scheduled" | "in-progress" | "ended" | "cancelled" | "archived";

export type CampaignEndedReason =
  | "campaign.scheduled.ended-by-user"
  | "campaign.in-progress.ended-by-user"
  | "campaign.ended.success";

export type CampaignContactStatus =
  | "contact.pending"
  | "contact.dispatched"
  | "contact.completed"
  | "contact.failed"
  | "contact.skipped"
  | "contact.predial-failed";

export type CampaignServerMessage =
  | "campaign.started"
  | "campaign.cancelled"
  | "campaign.ended"
  | "campaign.archived"
  | "campaign.unarchived"
  | "contact.dispatched"
  | "contact.completed"
  | "contact.failed"
  | "contact.skipped"
  | "contact.predial-failed"
  | "campaign.job.continued";

export type CampaignContactCounters = {
  pending: number;
  dispatched: number;
  completed: number;
  failed: number;
  skipped: number;
  predialFailed: number;
};

export type CampaignCallMetrics = {
  dialed: number;
  /** Calls a human answered. Voicemail is not counted, so this is a real pick-up number. */
  connected: number;
  /** Calls a machine took. Reported separately precisely because `connected` refuses them. */
  voicemail: number;
};

export type CampaignServerConfig = {
  url?: string;
  timeoutSeconds?: number;
  credentialId?: string;
  staticIpAddressesEnabled?: boolean;
  encryptedPaths?: string[];
  /** Values always come back empty: they are write-only and never echoed by a read. */
  headers?: Record<string, string>;
  backoffPlan?: Record<string, unknown>;
};

export type CampaignSummary = {
  id: string;
  orgId: string;
  name: string;
  status: CampaignStatus;
  endedReason?: CampaignEndedReason;
  assistantId?: string;
  squadId?: string;
  phoneNumberId?: string;
  schedulePlan?: { earliestAt: string; latestAt?: string };
  maxConcurrency?: number;
  assistantOverrides?: Record<string, unknown>;
  squadOverrides?: Record<string, unknown>;
  server?: CampaignServerConfig;
  serverMessages?: CampaignServerMessage[];
  predialPlan?: { enabled?: boolean };
  callTimeWindow?: CampaignCallTimeWindow;
  contactCounters?: CampaignContactCounters;
  callMetrics?: CampaignCallMetrics;
  createdAt: string;
  updatedAt: string;
};

export type CampaignContact = {
  id: string;
  number: string;
  name?: string;
  status: CampaignContactStatus;
  callId?: string;
  dispatchedAt?: string;
  endedReason?: string;
  /**
   * The contact's own variables, on the dashboard surface only.
   *
   * Present so duplicating a campaign can rebuild the audience the operator actually
   * uploaded. An audience that lost its `{{appointment_date}}` is a different audience, and
   * the failure would be silent -- the calls still go out, just saying the wrong thing. The
   * public V2 contact shape deliberately does not carry this.
   */
  variableValues?: Record<string, string>;
};

export type PaginationMeta = {
  itemsPerPage: number;
  totalItems: number;
  currentPage: number;
  totalPages: number;
};

export type Paginated<T> = { results: T[]; metadata: PaginationMeta };

export type CreateCampaignCustomer = {
  number: string;
  name?: string;
  email?: string;
  externalId?: string;
  numberE164CheckEnabled?: boolean;
  assistantOverrides?: { variableValues?: Record<string, string> };
  squadOverrides?: { variableValues?: Record<string, string> };
};

export type CreateCampaignInput = {
  name: string;
  assistantId?: string;
  squadId?: string;
  phoneNumberId?: string;
  customers?: CreateCampaignCustomer[];
  schedulePlan?: { earliestAt: string; latestAt?: string };
  maxConcurrency?: number;
  assistantOverrides?: Record<string, unknown>;
  squadOverrides?: Record<string, unknown>;
  server?: CampaignServerConfig;
  serverMessages?: CampaignServerMessage[];
  predialPlan?: { enabled?: boolean };
  callTimeWindow?: CampaignCallTimeWindow;
  duplicateFromCampaignId?: string;
  /**
   * Dashboard-only lineage: which campaign the wizard copied this one from. Copies nothing --
   * the request is the whole campaign, so a setting switched off stays off. Distinct from
   * `duplicateFromCampaignId`, which fills omitted fields in from the source.
   */
  duplicatedFromCampaignId?: string;
};

export async function listCampaigns(
  options: { includeCounters?: boolean; status?: CampaignStatus; limit?: number; page?: number } = {},
  signal?: AbortSignal,
): Promise<Paginated<CampaignSummary>> {
  const query = new URLSearchParams();
  if (options.includeCounters) query.set("includeCounters", "true");
  if (options.status) query.set("status", options.status);
  query.set("limit", String(options.limit ?? 100));
  query.set("page", String(options.page ?? 1));
  return api.get<Paginated<CampaignSummary>>(`/campaigns?${query}`, signal ? { signal } : {});
}

export async function getCampaign(
  id: string,
  options: { includeCounters?: boolean } = {},
  signal?: AbortSignal,
): Promise<CampaignSummary> {
  const query = options.includeCounters ? "?includeCounters=true" : "";
  return api.get<CampaignSummary>(`/campaigns/${encodeURIComponent(id)}${query}`, signal ? { signal } : {});
}

export async function listCampaignContacts(
  id: string,
  options: { status?: CampaignContactStatus[]; page?: number; limit?: number; sortBy?: "position" | "status" } = {},
  signal?: AbortSignal,
): Promise<Paginated<CampaignContact>> {
  const query = new URLSearchParams();
  // Repeated rather than comma-joined, because the API filters on any of the given statuses
  // and that is how it reads them.
  for (const status of options.status ?? []) query.append("status", status);
  query.set("page", String(options.page ?? 1));
  query.set("limit", String(options.limit ?? 50));
  if (options.sortBy) query.set("sortBy", options.sortBy);
  return api.get<Paginated<CampaignContact>>(
    `/campaigns/${encodeURIComponent(id)}/contacts?${query}`,
    signal ? { signal } : {},
  );
}

/**
 * Create a Campaign.
 *
 * The idempotency key is REQUIRED rather than optional, and the caller passes one it generated
 * before the request. A campaign can become ten thousand phone calls, so a double-click, a
 * flaky connection or a retried fetch must resolve to one campaign -- and only a key the
 * caller holds across retries can do that. The client's own per-request key would be
 * regenerated on the retry and defeat the whole mechanism.
 */
export async function createCampaign(input: CreateCampaignInput, idempotencyKey: string): Promise<CampaignSummary> {
  return api.postIdempotent<CampaignSummary>("/campaigns", input, idempotencyKey);
}

export async function cancelCampaign(id: string): Promise<CampaignSummary> {
  return api.post<CampaignSummary>(`/campaigns/${encodeURIComponent(id)}/cancel`);
}

/** Soft archive. Contacts, Call links and history are preserved. */
export async function archiveCampaign(id: string): Promise<CampaignSummary> {
  return api.post<CampaignSummary>(`/campaigns/${encodeURIComponent(id)}/archive`);
}

export async function duplicateCampaign(
  sourceId: string,
  name: string,
  idempotencyKey: string,
): Promise<CampaignSummary> {
  return createCampaign({ name, duplicateFromCampaignId: sourceId }, idempotencyKey);
}

/** The audience is what is left to do, and what has been done. Derived, never stored. */
export function audienceSize(counters?: CampaignContactCounters): number {
  if (!counters) return 0;
  return counters.pending + counters.dispatched + counters.completed
    + counters.failed + counters.skipped + counters.predialFailed;
}

export function remainingCalls(counters?: CampaignContactCounters): number {
  if (!counters) return 0;
  return counters.pending + counters.dispatched;
}

/** Null rather than zero when nothing was dialed: a rate over no calls is not 0%, it is absent. */
export function pickupRate(metrics?: CampaignCallMetrics): number | null {
  if (!metrics || metrics.dialed === 0) return null;
  return metrics.connected / metrics.dialed;
}

const CONTACT_STATUS_LABELS: Record<CampaignContactStatus, string> = {
  "contact.pending": "Pending",
  "contact.dispatched": "Dispatched",
  "contact.completed": "Completed",
  "contact.failed": "Failed",
  "contact.skipped": "Skipped",
  "contact.predial-failed": "Pre-dial failed",
};

export function contactStatusLabel(status: CampaignContactStatus): string {
  return CONTACT_STATUS_LABELS[status] ?? status;
}

const CAMPAIGN_STATUS_LABELS: Record<CampaignStatus, string> = {
  scheduled: "Scheduled",
  "in-progress": "In progress",
  ended: "Ended",
  cancelled: "Cancelled",
  archived: "Archived",
};

export function campaignStatusLabel(status: CampaignStatus): string {
  return CAMPAIGN_STATUS_LABELS[status] ?? status;
}

/** Declaration order is lifecycle order, matching how the API sorts by status. */
export const CONTACT_STATUS_FILTERS: CampaignContactStatus[] = [
  "contact.pending",
  "contact.dispatched",
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
];
