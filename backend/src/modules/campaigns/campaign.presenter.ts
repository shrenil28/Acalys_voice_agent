import type { campaignContacts, campaigns } from "../../common/db/schema.js";
import { readStoredCampaignServer } from "./campaign-server.schemas.js";
import type {
  CampaignContactStatus,
  CampaignEndedReason,
  CampaignServerMessage,
  CampaignStatus,
} from "./campaign.schemas.js";

/**
 * The public V2 projection.
 *
 * One domain, two presentations. This file owns the public one; `campaign-dashboard.presenter`
 * owns the other. They are separate files rather than one presenter with flags because the
 * failure they prevent is silent in both directions: a dashboard field that leaked here would
 * become public API the moment it shipped, and a public field the dashboard did not happen to
 * need would quietly stop being served.
 *
 * Nothing here reads the database. Everything is a pure function of rows the service already
 * fetched, so the shape of the response cannot depend on how many queries someone ran.
 */

type CampaignRow = typeof campaigns.$inferSelect;
type CampaignContactRow = typeof campaignContacts.$inferSelect;

export type CampaignContactCounters = {
  pending: number;
  dispatched: number;
  completed: number;
  failed: number;
  skipped: number;
  predialFailed: number;
};

export type CampaignCallMetrics = {
  /** Contacts a Call was actually placed for. Skipped, pre-dial-failed and never-dispatched
   * contacts are not counted -- no Call existed, so there was nothing to answer. */
  dialed: number;
  /** How many of those a HUMAN picked up. Voicemail does not count. */
  connected: number;
  /** How many of those a machine took. Counted here precisely because `connected` refuses
   * them: the calls still happened and still cost money, so they are reported rather than
   * silently dropped between the two numbers. */
  voicemail: number;
};

export type PublicCampaignServer = {
  url?: string;
  timeoutSeconds?: number;
  credentialId?: string;
  staticIpAddressesEnabled?: boolean;
  encryptedPaths?: string[];
  headers?: Record<string, string>;
  backoffPlan?: unknown;
};

export type PublicCampaignSummary = {
  status: CampaignStatus;
  endedReason?: CampaignEndedReason;
  name: string;
  assistantId?: string;
  squadId?: string;
  phoneNumberId?: string;
  schedulePlan?: { earliestAt: string; latestAt?: string };
  maxConcurrency?: number;
  assistantOverrides?: Record<string, unknown>;
  squadOverrides?: Record<string, unknown>;
  server?: PublicCampaignServer;
  serverMessages?: CampaignServerMessage[];
  predialPlan?: { enabled?: boolean };
  contactCounters?: CampaignContactCounters;
  callMetrics?: CampaignCallMetrics;
  id: string;
  orgId: string;
  createdAt: string;
  updatedAt: string;
};

export type PublicCampaignContact = {
  id: string;
  number: string;
  name?: string;
  status: CampaignContactStatus;
  callId?: string;
  dispatchedAt?: string;
  endedReason?: string;
};

export type PaginationMeta = {
  itemsPerPage: number;
  totalItems: number;
  currentPage: number;
  totalPages: number;
};

/**
 * Re-present stored server configuration as the public `Server` object.
 *
 * Header VALUES are never included, and are not merely blanked: the key is present with an
 * empty string so a caller can see WHICH headers are configured without the response ever
 * carrying one. That is the same write-only behaviour phone-number and Assistant server
 * configuration already have, and it is why a read of a campaign is safe to log.
 *
 * The stored shape is an ordered list of names; the public shape is a map. The conversion is
 * here, which is the entire reason the domain gets to keep an order the map cannot express.
 */
export function presentCampaignServer(
  storedRaw: unknown,
  credentialId: string | null,
): PublicCampaignServer | undefined {
  const stored = readStoredCampaignServer(storedRaw);
  // No destination means no server configuration, not an empty one. Returning `{}` would
  // make an unconfigured campaign look configured-but-blank.
  if (stored.url === "") return undefined;

  const headers: Record<string, string> = {};
  for (const name of stored.headerNames) headers[name] = "";

  return {
    url: stored.url,
    timeoutSeconds: stored.timeoutSeconds,
    ...(credentialId ? { credentialId } : {}),
    staticIpAddressesEnabled: stored.networkPolicy.staticEgressEnabled,
    ...(stored.encryptedPaths.length > 0 ? { encryptedPaths: [...stored.encryptedPaths] } : {}),
    ...(stored.headerNames.length > 0 ? { headers } : {}),
    ...(stored.backoffPlan ? { backoffPlan: stored.backoffPlan } : {}),
  };
}

export function presentCampaignSummary(
  row: CampaignRow,
  extras: {
    contactCounters?: CampaignContactCounters;
    callMetrics?: CampaignCallMetrics;
  } = {},
): PublicCampaignSummary {
  const server = presentCampaignServer(row.server, row.serverCredentialId);
  return {
    status: row.status as CampaignStatus,
    ...(row.endedReason ? { endedReason: row.endedReason as CampaignEndedReason } : {}),
    name: row.name,
    // The target is presented from `targetKind`, not from "whichever column is non-null".
    // The columns cannot disagree -- a CHECK forbids it -- but reading the discriminator
    // keeps that guarantee visible at the place a reader looks for it.
    ...(row.targetKind === "assistant" && row.assistantId ? { assistantId: row.assistantId } : {}),
    ...(row.targetKind === "squad" && row.squadId ? { squadId: row.squadId } : {}),
    // Absent in dial-plan mode, where the numbers live on the contacts. The public shape has
    // nowhere to put a per-contact number, so omitting is truthful and inventing one is not.
    ...(row.phoneNumberId ? { phoneNumberId: row.phoneNumberId } : {}),
    ...(row.scheduleEarliestAt
      ? {
          schedulePlan: {
            earliestAt: row.scheduleEarliestAt.toISOString(),
            ...(row.scheduleLatestAt ? { latestAt: row.scheduleLatestAt.toISOString() } : {}),
          },
        }
      : {}),
    maxConcurrency: row.maxConcurrency,
    ...(hasKeys(row.assistantOverrides) ? { assistantOverrides: row.assistantOverrides } : {}),
    ...(hasKeys(row.squadOverrides) ? { squadOverrides: row.squadOverrides } : {}),
    ...(server ? { server } : {}),
    ...(row.serverMessagesSelected ? { serverMessages: row.serverMessages as CampaignServerMessage[] } : {}),
    // Presence is the opt-in, so an unconfigured campaign omits the field entirely rather
    // than reporting `{ enabled: false }`, which would read as "configured and switched off".
    ...(row.predialConfigured ? { predialPlan: { enabled: row.predialEnabled } } : {}),
    ...(extras.contactCounters ? { contactCounters: extras.contactCounters } : {}),
    ...(extras.callMetrics ? { callMetrics: extras.callMetrics } : {}),
    id: row.id,
    orgId: row.orgId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function presentCampaignContact(row: CampaignContactRow): PublicCampaignContact {
  return {
    id: row.id,
    number: row.number,
    ...(row.name ? { name: row.name } : {}),
    status: row.status as CampaignContactStatus,
    // Absent for a contact that never produced one. A skipped or pre-dial-failed contact has
    // no Call details because no Call existed, which the database guarantees rather than the
    // presenter merely hoping.
    ...(row.callId ? { callId: row.callId } : {}),
    ...(row.dispatchedAt ? { dispatchedAt: row.dispatchedAt.toISOString() } : {}),
    ...(row.endedReason ? { endedReason: row.endedReason } : {}),
  };
}

export function paginationMeta(input: {
  itemsPerPage: number;
  totalItems: number;
  currentPage: number;
}): PaginationMeta {
  return {
    itemsPerPage: input.itemsPerPage,
    totalItems: input.totalItems,
    currentPage: input.currentPage,
    totalPages: input.itemsPerPage > 0 ? Math.ceil(input.totalItems / input.itemsPerPage) : 0,
  };
}

export function emptyContactCounters(): CampaignContactCounters {
  return { pending: 0, dispatched: 0, completed: 0, failed: 0, skipped: 0, predialFailed: 0 };
}

/**
 * The audience is the sum of the six counters, and what is left is pending plus dispatched.
 *
 * Derived here rather than stored, because a stored total is a number that can disagree with
 * the rows it claims to count.
 */
export function audienceSize(counters: CampaignContactCounters): number {
  return counters.pending + counters.dispatched + counters.completed
    + counters.failed + counters.skipped + counters.predialFailed;
}

export function remainingContacts(counters: CampaignContactCounters): number {
  return counters.pending + counters.dispatched;
}

function hasKeys(value: Record<string, unknown> | null | undefined): value is Record<string, unknown> {
  return Boolean(value) && Object.keys(value!).length > 0;
}
