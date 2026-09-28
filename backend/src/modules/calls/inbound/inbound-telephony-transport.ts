/**
 * Whether this deployment can carry an inbound call's media, and where to send it.
 *
 * Admission decides whether a call SHOULD be answered. This decides whether Acalys CAN answer
 * one -- a different question, and one that must be asked before a carrier is told anything.
 *
 * ## Why this exists as a boundary rather than a comment
 *
 * Without a media path a deployment that answered anyway would connect a caller to silence and
 * bill them for it. That risk is not mitigated by a note in the source saying the answer is a
 * placeholder: it is mitigated by making the answering document impossible to construct while
 * no transport is installed. `UnavailableInboundTelephonyTransport` throws rather than
 * returning something inert, so the readiness check is load-bearing rather than conventional.
 *
 * ## Two steps, and the split is the point
 *
 * `freeze` writes durable truth: which room this call will be carried in, and which SIP binding
 * carries it. `buildAnswer` is PURE -- it renders what was already frozen. Nothing here calls a
 * provider administration API, because a caller is waiting: trunks and dispatch rules are
 * long-lived configuration the telephony worker converges, and a call that had to create one
 * would be a call that rings while we talk to LiveKit.
 */

import type { Database } from "../../../common/db/database.js";

export const INBOUND_TELEPHONY_TRANSPORT = Symbol("INBOUND_TELEPHONY_TRANSPORT");

/**
 * The caller's open transaction.
 *
 * Passed in rather than opened here, because the room identity and the admission's move to
 * `answer_requested` are one fact: a room frozen for a call that was never marked as answering
 * is a room nothing will ever join, and an admission marked as answering with no room is a
 * caller told to connect to nowhere.
 */
export type InboundMediaTransaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * The media identity one admitted call froze.
 *
 * `roomName` is the whole mechanism. It travels as the SIP destination username, and LiveKit's
 * callee dispatch rule names the room after it verbatim -- so this value, chosen and committed
 * by Acalys before the carrier is answered, IS the room the runtime worker will find the caller
 * in. It is an opaque token for the same reason: room names reach LiveKit's logs and traces,
 * and anything derived from the caller, the customer or the Assistant would put identity there.
 *
 * `password` is present because the answering document has to carry it, and NOWHERE else. It is
 * never written to a Call, an event, an outbox row, a log line or an error body.
 */
export type FrozenSipMediaTarget = {
  readonly kind: "sip";
  readonly roomName: string;
  readonly endpointHost: string;
  readonly username: string;
  readonly password: string;
  /** The binding this call is bound to for its whole life, even if the project changes. */
  readonly bindingId: string;
};

/**
 * Where a carrier should send the media, expressed once and rendered per carrier.
 *
 * Deliberately not TwiML. The instruction is the same fact for every carrier -- bridge this
 * call to that address, authenticating as this user -- and letting the transport emit a
 * carrier's dialect would make each new carrier a change to the transport rather than a new
 * renderer.
 */
export type InboundAnswerPlan = {
  readonly kind: "sip";
  /** The address the carrier bridges to, including the transport parameter. */
  readonly uri: string;
  readonly username: string;
  readonly password: string;
  /** Carried into the SIP INVITE, so the runtime can identify the Call it is joining. */
  readonly headers: Readonly<Record<string, string>>;
};

/** What `freeze` needs about the call it is freezing a room for. */
export type InboundMediaFreezeInput = {
  readonly orgId: string;
  readonly callId: string;
  readonly assistantVersionId: string;
  /**
   * The binding the ADMISSION froze, not one resolved now.
   *
   * Passing it in is what closes the crash window: a process that died between admitting a
   * call and answering it used to leave the retry resolving the organization's current
   * project, carrying a call admitted under one project's configuration through another's.
   */
  readonly sipBindingId: string;
  /**
   * The room LiveKit already placed this caller in, for a call admitted trunk-first.
   *
   * Absent for every carrier Acalys answers by webhook: those get a fresh room token, frozen
   * before the carrier is told where to send the caller. Present only when the caller arrived
   * first and is ringing in a room LiveKit's trunk-first rule named -- the room is then a fact
   * to record, not a choice to make, and a retry that names any other room is refused.
   */
  readonly trunkFirstRoomName?: string;
};

export interface InboundTelephonyTransport {
  /** Named for diagnostics. Never rendered to a caller or a carrier. */
  readonly kind: string;

  /**
   * Whether this deployment has a media transport at all.
   *
   * Deployment-level and free: no database, no provider. Asked first so a deployment that was
   * never configured for telephony refuses before anything is read or written -- and asked
   * AFTER the carrier signature verifies, so an unauthenticated caller cannot use the endpoint
   * to learn what this deployment can do.
   */
  isInstalled(): boolean;

  /**
   * The binding a NEW call on this registration may be admitted against.
   *
   * Answered from LOCAL state only -- a caller is waiting, and asking LiveKit whether a trunk
   * exists would put a provider round trip on the ringing path. The reconciler's job is to
   * make the local answer true; this answer's job is to be instant.
   *
   * Asked ONLY for a call that has not been admitted yet. A retry of an admitted call is
   * carried by what its admission froze, so consulting the organization's current project for
   * one would strand a call that was admitted perfectly well against the previous project.
   */
  bindingForNewCall(input: { phoneNumberId: string }): Promise<{ bindingId: string } | null>;

  /**
   * Take the binding's lock for the rest of this admission, and confirm it can still carry one.
   *
   * Called inside the transaction that commits `admitted`, because that is the only place the
   * answer can be authoritative. The readiness read the ingress made earlier is a precheck: a
   * credential rotation can start between the two, and the write skew is not theoretical --
   * the carrier would be handed the old credential moments before the provider is changed to
   * the new one, and the caller would simply never connect.
   *
   * The lock is shared, so concurrent admissions do not contend with each other; it conflicts
   * only with the exclusive lock a rotation takes.
   */
  lockForAdmissionTx(tx: InboundMediaTransaction, bindingId: string): Promise<boolean>;

  /**
   * Commit the room this call will be carried in, or report that it cannot be.
   *
   * Idempotent by the Call: a carrier retry must reach the SAME room, never a new one, or two
   * deliveries of one ringing phone would put the caller and the worker in different rooms.
   * Runs inside the caller's transaction so the room identity and the admission's move to
   * `answer_requested` commit together.
   */
  freezeTx(tx: InboundMediaTransaction, input: InboundMediaFreezeInput): Promise<FrozenSipMediaTarget | null>;

  /**
   * Render what was already frozen.
   *
   * Pure, and only ever called with a target `freezeTx` committed. An implementation that
   * cannot carry a call must throw here rather than return a document that answers and plays
   * nothing.
   */
  buildAnswer(target: FrozenSipMediaTarget): InboundAnswerPlan;
}

/** Raised when something asks an absent transport to answer a call. */
export class InboundTelephonyUnavailableError extends Error {
  constructor() {
    super("This deployment has no inbound telephony transport, so a call cannot be answered.");
    this.name = "InboundTelephonyUnavailableError";
  }
}

/**
 * The production default.
 *
 * Not a stub that answers with silence -- there is no such thing as a safe placeholder on a
 * path that connects and bills a caller. It refuses, and it refuses in a way that cannot be
 * mistaken for a call-control decision.
 */
export class UnavailableInboundTelephonyTransport implements InboundTelephonyTransport {
  readonly kind = "disabled";

  isInstalled(): boolean {
    return false;
  }

  async bindingForNewCall(): Promise<{ bindingId: string } | null> {
    return null;
  }

  async lockForAdmissionTx(): Promise<boolean> {
    return false;
  }

  async freezeTx(): Promise<FrozenSipMediaTarget | null> {
    return null;
  }

  buildAnswer(): InboundAnswerPlan {
    // Reachable only through a caller that skipped `isReady()`. Throwing is what makes the
    // readiness check load-bearing rather than conventional.
    throw new InboundTelephonyUnavailableError();
  }
}

/**
 * Which transport a deployment installed.
 *
 * A pure function rather than an inline ternary in the module, so the choice is testable
 * without booting a container -- and so the DEFAULT is visible as a decision. `disabled` is not
 * a fallback for an unrecognised value; the environment schema already refuses anything else.
 * It is what a deployment that has not been configured for telephony gets, and it answers no
 * calls rather than connecting callers to silence.
 */
export function selectInboundTelephonyTransport(
  configured: "disabled" | "livekit-sip",
  livekitSip: InboundTelephonyTransport,
): InboundTelephonyTransport {
  return configured === "livekit-sip" ? livekitSip : new UnavailableInboundTelephonyTransport();
}
