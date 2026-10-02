import { createHash } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { calls, inboundCallAdmissions, phoneNumbers } from "../../common/db/schema.js";
import type { FrozenSipMediaTarget } from "../calls/inbound/inbound-telephony-transport.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { LiveKitSipInboundTransport } from "./livekit-sip-inbound.transport.js";
import {
  TelnyxCallCommandsAdapter,
  type TelnyxCommandOutcome,
  type TelnyxRejectReason,
  type TelnyxTransferTarget,
} from "./providers/telnyx/telnyx-call-commands.adapter.js";
import { telnyxCredentials, type TelephonyProviderCredentials } from "./providers/telephony-provider-specs.js";
import type { InboundForward } from "../calls/inbound/inbound-fallback.service.js";
import { telnyxForwardTransfer } from "../calls/inbound/inbound-forward.js";

export interface TelnyxCallCommands {
  transfer(callControlId: string, plan: TelnyxTransferTarget, commandId: string): Promise<TelnyxCommandOutcome>;
  reject(callControlId: string, reason: TelnyxRejectReason, commandId: string): Promise<TelnyxCommandOutcome>;
  hangup(callControlId: string, commandId: string): Promise<TelnyxCommandOutcome>;
  forward(
    callControlId: string,
    target: { to: string; timeout_secs: number; time_limit_secs: number },
    commandId: string,
  ): Promise<TelnyxCommandOutcome>;
}

/**
 * How far past `answer_requested` the sweep keeps re-sending the connect command. Telnyx ends a
 * call nobody commanded after the application's first-command timeout (30 s); past that there
 * is no ringing call left to connect.
 */
const RESEND_WINDOW_SECONDS = 35;
/** Left to the inline attempt first, so the sweep never races the request that just answered. */
const RESEND_AFTER_SECONDS = 3;

/**
 * Answering a Telnyx call, which -- unlike Twilio -- is a command Acalys SENDS, not the body of
 * its webhook response.
 *
 * The decision is committed before any command: `answer_requested` and the frozen room exist
 * first, so the command only ever says what is already durably true. Commands are idempotent by
 * `command_id`, derived from the admission (or the carrier's call), so the inline attempt, a
 * redelivered event and the recovery sweep may all send one and the call hears it once.
 *
 * Telnyx does not retry a webhook Acalys failed to process (it goes to a failover URL, of which
 * the application has none), so recovery is Acalys' own: the sweep re-sends the connect command
 * for any admission still waiting on one, while the call can still be connected.
 */
@Injectable()
export class TelnyxCallControlService {
  private readonly logger = new Logger(TelnyxCallControlService.name);

  /** Replaceable in tests, like every carrier seam. */
  commands: (credentials: TelephonyProviderCredentials) => TelnyxCallCommands =
    (credentials) => new TelnyxCallCommandsAdapter(telnyxCredentials(credentials).apiKey);

  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly transport: LiveKitSipInboundTransport,
  ) {}

  /** Tell the call to connect to the room its admission froze. */
  connect(
    credentials: TelephonyProviderCredentials,
    callControlId: string,
    admissionId: string,
    media: FrozenSipMediaTarget,
  ): Promise<TelnyxCommandOutcome> {
    return this.report("transfer", this.commands(credentials)
      .transfer(callControlId, this.transport.buildAnswer(media), `acalys-answer-${admissionId}`), admissionId);
  }

  /** Forward a refused call to its number's fallback. One forward per call, by command id. */
  forward(credentials: TelephonyProviderCredentials, callControlId: string, forward: InboundForward): Promise<TelnyxCommandOutcome> {
    const id = createHash("sha256").update(callControlId, "utf8").digest("hex").slice(0, 32);
    return this.report("forward", this.commands(credentials)
      .forward(callControlId, telnyxForwardTransfer(forward), `acalys-forward-${id}`));
  }

  /** Refuse the call. One refusal per call, whichever path sends it. */
  refuse(credentials: TelephonyProviderCredentials, callControlId: string, reason: TelnyxRejectReason): Promise<TelnyxCommandOutcome> {
    const id = createHash("sha256").update(callControlId, "utf8").digest("hex").slice(0, 32);
    return this.report(`reject:${reason}`, this.commands(credentials).reject(callControlId, reason, `acalys-refuse-${id}`));
  }

  /**
   * Hang up a caller whose call will never connect -- the leg Acalys placed into LiveKit failed.
   * Telnyx keeps the caller's leg up after a failed transfer; without this they hear silence.
   */
  endUnconnected(credentials: TelephonyProviderCredentials, callControlId: string): Promise<TelnyxCommandOutcome> {
    const id = createHash("sha256").update(callControlId, "utf8").digest("hex").slice(0, 32);
    return this.report("hangup", this.commands(credentials).hangup(callControlId, `acalys-end-${id}`));
  }

  /**
   * One line per command and what became of it -- the evidence an operator (and certification)
   * reads when a Telnyx call does not behave. Only the action, the outcome kind and Acalys' own
   * admission id: never a number, a credential or Telnyx's text.
   */
  private async report(action: string, sent: Promise<TelnyxCommandOutcome>, admissionId?: string): Promise<TelnyxCommandOutcome> {
    const outcome = await sent;
    const line = { event: "telnyx_command", component: "telnyx_call_control", action, outcome: outcome.kind, ...(admissionId ? { admissionId } : {}) };
    if (outcome.kind === "sent") this.logger.log(line);
    else this.logger.warn(line);
    return outcome;
  }

  /**
   * Re-send the connect command for Telnyx calls whose answer was requested but not yet
   * bridged. Reads the room the admission already froze; freezes nothing new. Bounded per
   * tick, and one failure never stops the others.
   */
  async resendPendingAnswers(limit = 20): Promise<{ resent: number }> {
    const pending = await this.database.db.select({
      id: inboundCallAdmissions.id,
      orgId: inboundCallAdmissions.orgId,
      callId: inboundCallAdmissions.callId,
      providerCallId: inboundCallAdmissions.providerCallId,
      phoneNumberId: inboundCallAdmissions.phoneNumberId,
      sipBindingId: inboundCallAdmissions.sipBindingId,
    }).from(inboundCallAdmissions).where(and(
      eq(inboundCallAdmissions.provider, "telnyx"),
      eq(inboundCallAdmissions.state, "answer_requested"),
      sql`${inboundCallAdmissions.answerRequestedAt} < clock_timestamp() - make_interval(secs => ${RESEND_AFTER_SECONDS})`,
      sql`${inboundCallAdmissions.answerRequestedAt} > clock_timestamp() - make_interval(secs => ${RESEND_WINDOW_SECONDS})`,
    )).limit(Math.max(1, Math.min(100, limit)));

    let resent = 0;
    for (const admission of pending) {
      try {
        if (!admission.phoneNumberId || !admission.orgId || !admission.callId || !admission.sipBindingId) continue;
        const [number] = await this.database.db.select().from(phoneNumbers).where(and(
          eq(phoneNumbers.id, admission.phoneNumberId),
          isNull(phoneNumbers.deletedAt),
        )).limit(1);
        if (!number) continue;
        const resolved = await this.credentials.resolve(number);
        if (!resolved) continue;
        const media = await this.frozenMedia(admission.orgId, admission.callId, admission.sipBindingId);
        if (!media) continue;
        const outcome = await this.connect(resolved.credentials, admission.providerCallId, admission.id, media);
        if (outcome.kind === "sent") resent += 1;
      } catch {
        // The next tick tries again while the call can still be connected.
      }
    }
    return { resent };
  }

  /** The room an answer-requested admission already froze, read back idempotently. */
  private async frozenMedia(orgId: string, callId: string, sipBindingId: string): Promise<FrozenSipMediaTarget | null> {
    return this.database.db.transaction(async (tx) => {
      const [call] = await tx.select({ assistantVersionId: calls.resolvedAssistantVersionId })
        .from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);
      if (!call?.assistantVersionId) return null;
      return this.transport.freezeTx(tx, { orgId, callId, assistantVersionId: call.assistantVersionId, sipBindingId });
    });
  }
}
