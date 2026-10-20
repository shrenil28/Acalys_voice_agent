import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  callOutboundDialAttempts,
  calls,
  runtimeSessions,
  telephonyOutboundTrunkBindings,
} from "../../../common/db/schema.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import { sha256 } from "../../../common/security/hashing.js";
import { newId } from "../../../common/security/ids.js";
import { env } from "../../../config/env.js";
import { LiveKitProjectResolver } from "../../runtime/livekit-project-resolver.service.js";
import { isIndianNumber, violatesIndiaMediaAnchoring } from "../../runtime/livekit-project.js";
import { LiveKitOutboundDialAdapter } from "./livekit-outbound-dial.adapter.js";
import {
  outcomeForSipStatus,
  type LiveKitOutboundDialPort,
  type OutboundDialOutcome,
} from "./outbound-dial.port.js";
import { enqueueOutboundTrunkEnsureTx } from "./outbound-trunk-jobs.js";
import { reserveOutboundDialTx } from "./outbound-calling-policy.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Attempt = typeof callOutboundDialAttempts.$inferSelect;
type Session = typeof runtimeSessions.$inferSelect;

export type OutboundDialAttemptState = Attempt["state"];

/** How the media worker proceeds: talk to the callee, or end the runtime with this reason. */
export type OutboundDialDecision =
  | { readonly kind: "answered"; readonly participantIdentity: string }
  | { readonly kind: "not_connected"; readonly state: Exclude<OutboundDialAttemptState, "awaiting_runtime" | "dialing" | "answered"> };

export type OutboundDialFactory = (session: Session) => Promise<LiveKitOutboundDialPort>;

/**
 * The account's outbound path is not ready yet. Retryable; the caller must ask the telephony
 * worker to provision it OUTSIDE the transaction this aborts, or the request rolls back too.
 */
export class OutboundTrunkNotReadyError extends ApiError {
  constructor(readonly orgId: string, readonly accountId: string) {
    super(409, "OUTBOUND_TRUNK_NOT_READY", "The outbound SIP path for this number is still being provisioned.", {}, true);
  }
}

/** Extra runtime beyond the Assistant's own limit, so the Assistant ends the call gracefully first. */
const MAX_DURATION_GRACE_SECONDS = 30;
/** How long past the ringing window an unresolved dial is observed before it is called unknown. */
const RECONCILE_GRACE_MS = 20_000;
const E164 = /^\+[1-9][0-9]{6,14}$/;

/**
 * The durable outbound dial.
 *
 * ## One dial, ever
 *
 * `prepareTx` freezes the dial with the runtime it will be carried in. `dial` is called by the
 * media worker only after its agent is in the room, commits `dialing` BEFORE asking LiveKit, and
 * settles on the provider's own report. When the report is lost -- a timeout, a crash, a worker
 * re-claiming the session mid-ring -- the room is observed for the attempt's deterministic
 * participant identity, and whatever cannot be established from that ends as
 * `outcome_unknown`. It is never resolved by dialing again: the second INVITE would ring a real
 * person a second time.
 */
@Injectable()
export class OutboundDialService {
  /** Replaceable in tests, like the other provider seams. */
  dialers: OutboundDialFactory = async (session) => {
    const project = await this.projects.forFrozenProject(session.orgId, {
      serverUrl: session.providerServerUrl,
      source: session.providerProjectSource,
      credentialId: session.providerCredentialId,
    });
    return new LiveKitOutboundDialAdapter(env(), { url: project.url, apiKey: project.apiKey, apiSecret: project.apiSecret });
  };

  /** Observation cadence while resolving an ambiguous dial. */
  reconcilePollMs = 2_000;

  constructor(
    private readonly database: Database,
    private readonly projects: LiveKitProjectResolver,
  ) {}

  /**
   * Freeze the dial for an outbound Call inside the transaction that provisions its runtime.
   * Idempotent per Call. Throws a retryable error while the account's outbound trunk is not yet
   * ready (and asks the telephony worker to provision it), and a final one when the Call can
   * never be dialed as admitted.
   */
  async prepareTx(tx: Transaction, input: {
    orgId: string;
    callId: string;
    session: Pick<Session, "id" | "providerServerUrl" | "providerProjectSource" | "providerCredentialId">;
    maxDurationSeconds: number;
  }): Promise<Attempt> {
    const [existing] = await tx.select().from(callOutboundDialAttempts)
      .where(eq(callOutboundDialAttempts.callId, input.callId)).limit(1);
    if (existing) return existing;

    const [call] = await tx.select().from(calls)
      .where(and(eq(calls.orgId, input.orgId), eq(calls.id, input.callId))).limit(1);
    if (!call) throw Errors.notFound("call");
    if (call.telephonyCredentialSource !== "provider_account" || !call.telephonyProviderAccountId || !call.callerNumber
      || !E164.test(call.callerNumber)) {
      throw new ApiError(
        422,
        "OUTBOUND_CALLER_NUMBER_NOT_DIALABLE",
        "The Call's phone number is not backed by a carrier account that can place outbound calls.",
      );
    }
    const destination = typeof call.customer?.number === "string" ? call.customer.number : "";
    if (!E164.test(destination)) {
      throw new ApiError(422, "OUTBOUND_DESTINATION_NOT_E164", "Outbound phone Calls can only dial E.164 numbers.");
    }

    await this.assertIndiaMediaAnchoring(input.orgId, input.session, [destination, call.callerNumber]);

    const projectSource = input.session.providerProjectSource;
    const projectServerUrl = input.session.providerServerUrl;
    if (!projectSource || !projectServerUrl) {
      throw new ApiError(409, "OUTBOUND_RUNTIME_PROJECT_UNFROZEN", "The runtime has no frozen LiveKit project to dial from.");
    }
    const [binding] = await tx.select().from(telephonyOutboundTrunkBindings).where(and(
      eq(telephonyOutboundTrunkBindings.orgId, input.orgId),
      eq(telephonyOutboundTrunkBindings.telephonyProviderAccountId, call.telephonyProviderAccountId),
      eq(telephonyOutboundTrunkBindings.projectSource, projectSource),
      eq(telephonyOutboundTrunkBindings.projectServerUrl, projectServerUrl),
      input.session.providerCredentialId === null
        ? isNull(telephonyOutboundTrunkBindings.projectCredentialId)
        : eq(telephonyOutboundTrunkBindings.projectCredentialId, input.session.providerCredentialId),
      eq(telephonyOutboundTrunkBindings.status, "ready"),
      isNull(telephonyOutboundTrunkBindings.deprovisionRequestedAt),
    )).limit(1).for("share");
    if (!binding?.livekitTrunkId) throw new OutboundTrunkNotReadyError(input.orgId, call.telephonyProviderAccountId);

    const maxCallDurationSeconds = Math.min(86_400, input.maxDurationSeconds + MAX_DURATION_GRACE_SECONDS);
    // Policy in force NOW, with this dial's worst case reserved against today's budget.
    await reserveOutboundDialTx(tx, { orgId: input.orgId, destination, maxCallDurationSeconds });

    const [created] = await tx.insert(callOutboundDialAttempts).values({
      id: newId("callOutboundDialAttempt"),
      orgId: input.orgId,
      callId: input.callId,
      runtimeSessionId: input.session.id,
      outboundTrunkBindingId: binding.id,
      livekitTrunkId: binding.livekitTrunkId,
      destinationNumber: destination,
      callerNumber: call.callerNumber,
      participantIdentity: `acalys-dial-${input.callId}`,
      ringingTimeoutSeconds: env().TELEPHONY_OUTBOUND_RINGING_TIMEOUT_SECONDS,
      maxCallDurationSeconds,
    }).returning();
    return created!;
  }

  /**
   * Indian PSTN media must be handled in India: a call to or from an Indian number is refused
   * outright, before any trunk is asked for, when the project carrying it is not stated to be
   * there. The project is the one the session froze, never the organization's current one.
   */
  async assertIndiaMediaAnchoring(
    orgId: string,
    session: Pick<Session, "providerServerUrl" | "providerProjectSource" | "providerCredentialId">,
    numbers: ReadonlyArray<string | null>,
  ): Promise<void> {
    if (!numbers.some(isIndianNumber)) return;
    let region;
    try {
      region = (await this.projects.forFrozenProject(orgId, {
        serverUrl: session.providerServerUrl,
        source: session.providerProjectSource,
        credentialId: session.providerCredentialId,
      })).mediaRegion;
    } catch {
      region = null;
    }
    if (violatesIndiaMediaAnchoring(numbers, region)) {
      throw new ApiError(
        422,
        "OUTBOUND_INDIA_MEDIA_REGION",
        "Calls to or from Indian numbers must be carried by a LiveKit project in India. Set the project's media region to India, or use a project hosted there.",
      );
    }
  }

  /** Ask for the account's outbound path, in its own transaction (see `OutboundTrunkNotReadyError`). */
  async requestTrunk(error: OutboundTrunkNotReadyError): Promise<void> {
    await this.database.db.transaction((tx) => enqueueOutboundTrunkEnsureTx(tx, error.orgId, error.accountId));
  }

  /** The dial state of the runtime a dispatch created, or null for a Call that dials nobody. */
  async attemptStateForDispatch(providerIdempotencyKey: string): Promise<OutboundDialAttemptState | null> {
    const [attempt] = await this.database.db.select({ state: callOutboundDialAttempts.state })
      .from(callOutboundDialAttempts)
      .innerJoin(runtimeSessions, eq(runtimeSessions.id, callOutboundDialAttempts.runtimeSessionId))
      .where(eq(runtimeSessions.dispatchIdempotencyKey, providerIdempotencyKey)).limit(1);
    return attempt?.state ?? null;
  }

  /**
   * Place the dial for a runtime the caller currently owns, or resolve one already placed.
   * Called by the media worker after it has joined the room.
   */
  async dial(authority: { sessionId: string; leaseToken: string }): Promise<OutboundDialDecision> {
    const { attempt, session, placeNow } = await this.database.db.transaction(async (tx) => {
      const [owned] = await tx.select().from(runtimeSessions)
        .where(eq(runtimeSessions.id, authority.sessionId)).limit(1);
      if (!owned || owned.state !== "active" || owned.executionLeaseTokenHash !== sha256(authority.leaseToken)) {
        throw new ApiError(409, "OUTBOUND_DIAL_AUTHORITY_LOST", "This worker no longer owns the runtime it would dial into.");
      }
      const [current] = await tx.select().from(callOutboundDialAttempts)
        .where(eq(callOutboundDialAttempts.runtimeSessionId, owned.id)).limit(1).for("update");
      if (!current) throw Errors.notFound("outbound_dial_attempt");
      if (current.state !== "awaiting_runtime") return { attempt: current, session: owned, placeNow: false };
      const [dialing] = await tx.update(callOutboundDialAttempts).set({
        state: "dialing",
        dialRequestedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(callOutboundDialAttempts.id, current.id),
        eq(callOutboundDialAttempts.state, "awaiting_runtime"),
      )).returning();
      return { attempt: dialing!, session: owned, placeNow: true };
    });

    if (attempt.state === "answered") return { kind: "answered", participantIdentity: attempt.participantIdentity };
    if (attempt.state !== "dialing") return notConnected(attempt.state);

    const dialer = await this.dialers(session);
    if (!placeNow) return this.reconcile(attempt, session, dialer);

    const result = await dialer.dial({
      trunkId: attempt.livekitTrunkId,
      destination: attempt.destinationNumber,
      roomName: session.providerRoomName,
      participantIdentity: attempt.participantIdentity,
      callerNumber: attempt.callerNumber,
      ringingTimeoutSeconds: attempt.ringingTimeoutSeconds,
      maxCallDurationSeconds: attempt.maxCallDurationSeconds,
    });
    if (result.kind === "answered") {
      const observed = await dialer.observeParticipant(session.providerRoomName, attempt.participantIdentity);
      return this.settle(attempt, "answered", {
        livekitSipCallId: result.sipCallId,
        carrierCallId: observed.kind === "present" ? observed.carrierCallId : null,
      });
    }
    if (result.kind === "rejected") {
      return this.settle(attempt, outcomeForSipStatus(result.sipStatusCode), { sipStatusCode: result.sipStatusCode });
    }
    if (result.kind === "refused") return this.settle(attempt, "failed", { failureCode: result.code });
    return this.reconcile(attempt, session, dialer);
  }

  /** Establish what an unreported dial became, from the room alone. Never dials. */
  private async reconcile(attempt: Attempt, session: Session, dialer: LiveKitOutboundDialPort): Promise<OutboundDialDecision> {
    const requestedAt = attempt.dialRequestedAt?.getTime() ?? Date.now();
    const deadline = requestedAt + attempt.ringingTimeoutSeconds * 1_000 + RECONCILE_GRACE_MS;
    for (;;) {
      const observed = await dialer.observeParticipant(session.providerRoomName, attempt.participantIdentity);
      if (observed.kind === "present" && (observed.callStatus === "active" || observed.callStatus === "automation")) {
        return this.settle(attempt, "answered", { carrierCallId: observed.carrierCallId });
      }
      const stillRinging = observed.kind === "unknown"
        || (observed.kind === "present" && observed.callStatus !== "hangup");
      if (!stillRinging || Date.now() >= deadline) {
        return this.settle(attempt, "outcome_unknown", { failureCode: "dial_outcome_unknown" });
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, this.reconcilePollMs); });
    }
  }

  /**
   * Record the outcome, scoped to `dialing`: a Call cancelled mid-ring has already settled the
   * attempt as `canceled`, and that verdict stands.
   */
  private async settle(
    attempt: Attempt,
    outcome: OutboundDialOutcome | "outcome_unknown",
    evidence: { sipStatusCode?: number; failureCode?: string; livekitSipCallId?: string | null; carrierCallId?: string | null },
  ): Promise<OutboundDialDecision> {
    const [settled] = await this.database.db.update(callOutboundDialAttempts).set({
      state: outcome,
      settledAt: sql`clock_timestamp()`,
      ...(outcome === "answered" ? { answeredAt: sql`clock_timestamp()` } : {}),
      ...(evidence.sipStatusCode !== undefined ? { sipStatusCode: evidence.sipStatusCode } : {}),
      ...(evidence.failureCode ? { failureCode: evidence.failureCode.slice(0, 128) } : {}),
      ...(evidence.livekitSipCallId ? { livekitSipCallId: evidence.livekitSipCallId } : {}),
      ...(evidence.carrierCallId ? { carrierCallId: evidence.carrierCallId } : {}),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(callOutboundDialAttempts.id, attempt.id),
      eq(callOutboundDialAttempts.state, "dialing"),
    )).returning();
    if (!settled) {
      const [current] = await this.database.db.select().from(callOutboundDialAttempts)
        .where(eq(callOutboundDialAttempts.id, attempt.id)).limit(1);
      if (current?.state === "answered") return { kind: "answered", participantIdentity: current.participantIdentity };
      return notConnected(current?.state === "dialing" || current?.state === "awaiting_runtime" || !current
        ? "canceled"
        : current.state);
    }
    return outcome === "answered"
      ? { kind: "answered", participantIdentity: settled.participantIdentity }
      : notConnected(settled.state);
  }
}

function notConnected(state: OutboundDialAttemptState): OutboundDialDecision {
  if (state === "awaiting_runtime" || state === "dialing" || state === "answered") {
    throw new Error(`Outbound dial state ${state} is not a settled non-connection.`);
  }
  return { kind: "not_connected", state };
}
