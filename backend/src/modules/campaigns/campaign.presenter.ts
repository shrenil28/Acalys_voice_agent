import type { campaignContacts, campaigns } from "../../common/db/schema.js";
import { readStoredCampaignServer } from "./campaign-server.schemas.js";
import type {
  CampaignContactStatus,
  CampaignEndedReason,
  CampaignServerMessage,
  CampaignStatus,
} from "./campaign.schemas.js";
import type { CampaignCallTimeWindow } from "./campaign-call-time-window.js";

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
  callTimeWindow?: CampaignCallTimeWindow;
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
    ...(row.callTimeWindow ? { callTimeWindow: row.callTimeWindow } : {}),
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

/**
 * The dashboard's view of a contact: the public shape plus the variables that made it.
 *
 * `variableValues` is deliberately NOT in the public projection. It exists here for one
 * reason: duplicating a campaign in the wizard has to rebuild the audience the operator
 * actually uploaded, and an audience stripped of its per-contact variables is a different
 * audience. Sending `{{name}}` and `{{appointment_date}}` to nobody is exactly the silent
 * wrong-output this whole slice is built to avoid.
 *
 * It is the target's side only. An assistant campaign's contacts carry `assistantOverrides`
 * and a squad campaign's carry `squadOverrides`; returning both would invite a caller to
 * merge the wrong one back in.
 */
export type DashboardCampaignContact = PublicCampaignContact & {
  variableValues?: Record<string, unknown>;
};

export function presentDashboardCampaignContact(
  row: CampaignContactRow,
  targetKind: "assistant" | "squad",
): DashboardCampaignContact {
  const overrides = targetKind === "squad" ? row.squadOverrides : row.assistantOverrides;
  const values = (overrides as { variableValues?: unknown } | null)?.variableValues;
  const usable = values && typeof values === "object" && !Array.isArray(values)
    ? values as Record<string, unknown>
    : undefined;
  return {
    ...presentCampaignContact(row),
    ...(usable && Object.keys(usable).length > 0 ? { variableValues: usable } : {}),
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

/* ------------------------------------------------------------------ */
/* The full `Campaign` shape                                           */
/* ------------------------------------------------------------------ */

/**
 * One audience entry, as the caller supplied it.
 *
 * `numberE164CheckEnabled` is not echoed: it was an instruction to the validator at create, not
 * a property of the contact, and nothing stores it. Everything that IS stored round-trips.
 */
export type PublicCampaignCustomer = {
  number?: string;
  sipUri?: string;
  extension?: string;
  name?: string;
  email?: string;
  externalId?: string;
  assistantOverrides?: Record<string, unknown>;
  squadOverrides?: Record<string, unknown>;
};

/**
 * The five Call counters the full shape carries, over the Calls this campaign placed.
 *
 * Acalys's Call statuses are exactly the ones these name. `callsCounterEndedVoicemail` is
 * documented as "ended reason is 'voicemail'"; it is counted from the Call's observed answer
 * classification instead, the same evidence `callMetrics.voicemail` reads, because a count
 * derived from ended-reason wording moves whenever the wording does.
 */
export type CampaignCallCounters = {
  callsCounterScheduled: number;
  callsCounterQueued: number;
  callsCounterInProgress: number;
  callsCounterEndedVoicemail: number;
  callsCounterEnded: number;
};

/**
 * The full `Campaign` the generated contract returns from create, cancel, archive, and from
 * every legacy `/campaign` route -- as opposed to `CampaignSummary`, which V2 reads return.
 *
 * It differs from the summary in exactly the generated types' ways: the audience itself
 * (`customers`, or `dialPlan` for a multi-number campaign), a `calls` map, and five Call
 * counters in place of `contactCounters` / `callMetrics`.
 */
export type PublicCampaign = Omit<PublicCampaignSummary, "contactCounters" | "callMetrics"> & {
  customers?: PublicCampaignCustomer[];
  dialPlan?: Array<{ phoneNumberId: string; customers: PublicCampaignCustomer[] }>;
  /**
   * Keyed by the id of every Call the campaign has placed.
   *
   * The contract types the VALUES as `unknown` and documents them only as "campaign call
   * details" -- no field of them is defined anywhere public. So the keys, which are meaningful,
   * are served, and the values are empty rather than filled with fields invented to look
   * complete. A caller wanting a contact's outcome has `/v2/campaign/:id/contacts`.
   */
  calls: Record<string, Record<string, never>>;
} & CampaignCallCounters;

export function emptyCallCounters(): CampaignCallCounters {
  return {
    callsCounterScheduled: 0,
    callsCounterQueued: 0,
    callsCounterInProgress: 0,
    callsCounterEndedVoicemail: 0,
    callsCounterEnded: 0,
  };
}

function presentCustomer(row: CampaignContactRow): PublicCampaignCustomer {
  return {
    ...(row.number ? { number: row.number } : {}),
    ...(row.sipUri ? { sipUri: row.sipUri } : {}),
    ...(row.extension ? { extension: row.extension } : {}),
    ...(row.name ? { name: row.name } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.externalId ? { externalId: row.externalId } : {}),
    ...(hasKeys(row.assistantOverrides) ? { assistantOverrides: row.assistantOverrides } : {}),
    ...(hasKeys(row.squadOverrides) ? { squadOverrides: row.squadOverrides } : {}),
  };
}

/**
 * @param contacts This campaign's contacts, in audience (`position`) order.
 */
export function presentCampaign(
  row: CampaignRow,
  contacts: readonly CampaignContactRow[],
  counters: CampaignCallCounters,
): PublicCampaign {
  const summary = presentCampaignSummary(row);
  const calls: Record<string, Record<string, never>> = {};
  for (const contact of contacts) if (contact.callId) calls[contact.callId] = {};

  let audience: Pick<PublicCampaign, "customers" | "dialPlan">;
  if (row.phoneNumberMode === "dial_plan") {
    // Stored flat, one number per contact; re-grouped here into consecutive runs in audience
    // order, which reproduces the submitted entries. Two ADJACENT entries naming the same number
    // come back as one -- the same contacts, dialled from the same number, in the same order.
    const dialPlan: NonNullable<PublicCampaign["dialPlan"]> = [];
    for (const contact of contacts) {
      const current = dialPlan.at(-1);
      if (current && current.phoneNumberId === contact.phoneNumberId) current.customers.push(presentCustomer(contact));
      else dialPlan.push({ phoneNumberId: contact.phoneNumberId, customers: [presentCustomer(contact)] });
    }
    audience = { dialPlan };
  } else {
    audience = { customers: contacts.map(presentCustomer) };
  }

  return { ...summary, ...audience, calls, ...counters };
}
