import { ApiError } from "../../common/errors/api-error.js";
import type { CampaignContactStatus, CampaignStatus } from "./campaign.schemas.js";

/**
 * The Campaign lifecycle, and the Campaign Contact lifecycle.
 *
 * Both are also enforced by triggers in migration 0078. That duplication is deliberate: this
 * module is what gives a caller a good error, and the trigger is what makes the rule true for
 * everything that did not come through this module. Neither is redundant with the other, and
 * a rule added to one belongs in both.
 *
 * There are no internal statuses here. Crash recovery is expressible without any -- ownership
 * lives in `campaign_capacity_leases`, not in a status -- so the public projection is the
 * whole state machine rather than a view over a richer private one that could disagree with it.
 */

const CAMPAIGN_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  // A scheduled campaign starts when the clock reaches it, or is cancelled before it does.
  scheduled: ["in-progress", "cancelled", "archived"],
  // Running campaigns end by finishing or by being cancelled. They never go back to scheduled:
  // "restart this campaign" is a duplicate, not a state change.
  "in-progress": ["ended", "cancelled", "archived"],
  // Archive is the only edge out of a terminal state, and it is one-way.
  ended: ["archived"],
  cancelled: ["archived"],
  archived: [],
};

export function canTransitionCampaign(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_TRANSITIONS[from].includes(to);
}

export function assertCampaignTransition(from: CampaignStatus, to: CampaignStatus): void {
  if (!canTransitionCampaign(from, to)) {
    throw new ApiError(
      409,
      "CAMPAIGN_TRANSITION_INVALID",
      `A campaign cannot move from ${from} to ${to}.`,
      { from, to },
    );
  }
}

export const TERMINAL_CONTACT_STATUSES = [
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
] as const satisfies readonly CampaignContactStatus[];

/**
 * `contact.dispatched` is NOT terminal.
 *
 * It is the single most important thing this file says. A dispatched contact has a live Call
 * that has not reported back, so a campaign holding one is not finished however empty its
 * pending queue looks. Counting dispatched as terminal would finalize campaigns while their
 * calls were still ringing, release slots underneath them, and produce an `ended` campaign
 * that then kept emitting contact outcomes.
 */
export function isTerminalContactStatus(status: CampaignContactStatus): boolean {
  return (TERMINAL_CONTACT_STATUSES as readonly string[]).includes(status);
}

const CONTACT_TRANSITIONS: Record<CampaignContactStatus, readonly CampaignContactStatus[]> = {
  // From pending a contact either gets a Call, or terminalizes without ever having one --
  // skipped and pre-dial-failed both happen strictly before any Call exists, and failed
  // covers a window that expired or a resource that became undialable.
  "contact.pending": [
    "contact.dispatched",
    "contact.skipped",
    "contact.predial-failed",
    "contact.failed",
  ],
  // Once a Call exists, only the Call's own outcome can move the contact.
  "contact.dispatched": ["contact.completed", "contact.failed"],
  "contact.completed": [],
  "contact.failed": [],
  "contact.skipped": [],
  "contact.predial-failed": [],
};

export function canTransitionContact(from: CampaignContactStatus, to: CampaignContactStatus): boolean {
  return CONTACT_TRANSITIONS[from].includes(to);
}

export function assertContactTransition(from: CampaignContactStatus, to: CampaignContactStatus): void {
  if (!canTransitionContact(from, to)) {
    throw new ApiError(
      409,
      "CAMPAIGN_CONTACT_TRANSITION_INVALID",
      `A campaign contact cannot move from ${from} to ${to}.`,
      { from, to },
    );
  }
}

/**
 * Which ended reason a cancellation produces.
 *
 * The public contract distinguishes "cancelled before it ever ran" from "cancelled while
 * running", so the reason is derived from the state being left rather than chosen by the
 * caller. Deriving it means the two can never disagree.
 */
export function cancellationEndedReason(from: CampaignStatus): "campaign.scheduled.ended-by-user" | "campaign.in-progress.ended-by-user" {
  return from === "scheduled"
    ? "campaign.scheduled.ended-by-user"
    : "campaign.in-progress.ended-by-user";
}
