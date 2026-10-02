import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { phoneNumbers } from "../../../common/db/schema.js";
import { env } from "../../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import {
  LiveKitSipIpTrunkService, trustedAdmission, type TrunkFirstTrunkContext,
} from "../../telephony/livekit-sip-ip-trunk.service.js";
import type { LiveKitSipRoomPort, ObservedSipParticipant } from "../../telephony/livekit-sip-room.port.js";
import { normalizeCarrierNumber } from "../../telephony/providers/carrier-number-normalize.js";
import { telephonyProviderSpec } from "../../telephony/providers/telephony-provider-specs.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import { INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport } from "./inbound-telephony-transport.js";

/** How long an admitter holds a claimed arrival before another may take it. */
const LEASE_SECONDS = 15;
/**
 * Past this, nobody can still be waiting: carriers give up ringing well within a minute
 * (Exotel's Connect applet rings 30 s by default, 60 s at most). An arrival still open is closed
 * as refused rather than admitted for a caller who has gone.
 */
const ARRIVAL_WINDOW_SECONDS = 60;
/** Transient failures are retried this many times, then the caller is released. */
const MAX_ATTEMPTS = 5;

type Arrival = { readonly id: string; readonly ipTrunkId: string; readonly roomName: string; readonly attempts: number };

type Decision =
  | { readonly kind: "admitted"; readonly admissionId: string }
  | {
      readonly kind: "refused";
      readonly code: string;
      /** The caller's leg(s) to end, while they are still ringing, so the carrier sees no answer. */
      readonly hangUp?: { readonly rooms: LiveKitSipRoomPort; readonly participants: readonly ObservedSipParticipant[] };
    }
  | { readonly kind: "defer"; readonly code: string; readonly hangUp?: Extract<Decision, { kind: "refused" }>["hangUp"] };

/**
 * Admitting calls that reached LiveKit before Acalys decided anything: trunk-first carriers.
 *
 * Exotel -- and later a customer's own PBX -- sends every call to one SIP address. LiveKit's
 * trunk-first rule puts the caller in a room of its own, still ringing, and dispatches the
 * runtime worker there; the worker records the arrival. This service decides it, through the
 * SAME ingress decision every carrier webhook uses, so a trunk-first call is admitted, refused,
 * frozen and counted exactly like any other.
 *
 * ## What it trusts, and what it does not
 *
 * The arrival row is a request, not evidence. What the decision rests on is read from LiveKit's
 * server, for the binding's own project:
 *
 * - The SIP participant was placed by THIS address trunk's rule on THIS trunk (`sip.ruleID`,
 *   `sip.trunkID`). The trunk accepts only the carrier's published signalling addresses, so the
 *   call came from the carrier's network.
 * - The dialled number is a registration of THAT carrier, and the organization it belongs to is
 *   served by THIS project. A call that reached another project's trunk is refused, never moved.
 * - The caller is still ringing. Nothing has answered: LiveKit answers a SIP caller only once it
 *   hears audio, and the worker publishes none until this decision exists. A refusal ends the
 *   leg while it rings, so the carrier records an unanswered attempt.
 *
 * The SIP call id is the claim, so a second worker, a retried claim and a re-read all reach the
 * same admission and the same Call.
 */
@Injectable()
export class TrunkFirstAdmissionService implements OnModuleDestroy {
  private readonly logger = new Logger(TrunkFirstAdmissionService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly database: Database,
    private readonly ingress: InboundIngressService,
    private readonly ipTrunks: LiveKitSipIpTrunkService,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
  ) {}

  onModuleDestroy(): void {
    this.stop();
  }

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Close what nobody can still be waiting for, then decide what is waiting. */
  async runOnce(limit = 10): Promise<number> {
    await this.expireAbandoned();
    const claimed = await this.claim(limit);
    await Promise.allSettled(claimed.map((arrival) => this.process(arrival)));
    return claimed.length;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    // Self-scheduling: a slow tick never overlaps the next one on this instance.
    this.timer = setTimeout(() => {
      this.runOnce()
        .catch((error: unknown) => this.logger.error({
          event: "trunk_first_admission_tick_failed",
          errorName: error instanceof Error ? error.name : typeof error,
        }))
        .finally(() => this.schedule(env().TRUNK_FIRST_ADMISSION_POLL_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  private async claim(limit: number): Promise<Arrival[]> {
    const rows = await this.database.db.execute(sql`
      UPDATE sip_trunk_first_arrivals
         SET state = 'admitting',
             lease_expires_at = clock_timestamp() + make_interval(secs => ${LEASE_SECONDS}),
             attempts = attempts + 1,
             updated_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM sip_trunk_first_arrivals
          WHERE (state = 'pending' OR (state = 'admitting' AND lease_expires_at < clock_timestamp()))
            AND received_at > clock_timestamp() - make_interval(secs => ${ARRIVAL_WINDOW_SECONDS})
          ORDER BY received_at
          LIMIT ${Math.max(1, Math.min(100, limit))}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id, ip_trunk_id, room_name, attempts`);
    return (rows as unknown as Array<{ id: string; ip_trunk_id: string; room_name: string; attempts: number }>)
      .map((row) => ({ id: row.id, ipTrunkId: row.ip_trunk_id, roomName: row.room_name, attempts: row.attempts }));
  }

  private async expireAbandoned(): Promise<void> {
    await this.database.db.execute(sql`
      UPDATE sip_trunk_first_arrivals
         SET state = 'refused', outcome_code = 'arrival_expired', lease_expires_at = NULL,
             settled_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE (state = 'pending' OR (state = 'admitting' AND lease_expires_at < clock_timestamp()))
         AND received_at <= clock_timestamp() - make_interval(secs => ${ARRIVAL_WINDOW_SECONDS})`);
  }

  private async process(arrival: Arrival): Promise<void> {
    let decision: Decision;
    try {
      decision = await this.decide(arrival);
    } catch {
      decision = { kind: "defer", code: "admission_error" };
    }
    if (decision.kind === "defer" && arrival.attempts >= MAX_ATTEMPTS) {
      decision = { kind: "refused", code: "admission_deferred", ...(decision.hangUp ? { hangUp: decision.hangUp } : {}) };
    }
    if (decision.kind === "refused" && decision.hangUp) {
      for (const participant of decision.hangUp.participants) {
        await decision.hangUp.rooms.removeParticipant(arrival.roomName, participant.identity).catch(() => {
          // The caller rings until the carrier gives up; nothing else is affected.
          this.logger.warn({ event: "trunk_first_hangup_failed", arrivalId: arrival.id });
        });
      }
    }
    await this.settle(arrival, decision);
    this.logger.log({
      event: "trunk_first_admission",
      arrivalId: arrival.id,
      outcome: decision.kind,
      ...(decision.kind === "admitted" ? {} : { code: decision.code }),
    });
  }

  private async settle(arrival: Arrival, decision: Decision): Promise<void> {
    const scope = sql`id = ${arrival.id} AND state = 'admitting'`;
    if (decision.kind === "admitted") {
      await this.database.db.execute(sql`
        UPDATE sip_trunk_first_arrivals
           SET state = 'admitted', admission_id = ${decision.admissionId}, lease_expires_at = NULL,
               settled_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE ${scope}`);
    } else if (decision.kind === "refused") {
      await this.database.db.execute(sql`
        UPDATE sip_trunk_first_arrivals
           SET state = 'refused', outcome_code = ${decision.code}, lease_expires_at = NULL,
               settled_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE ${scope}`);
    } else {
      await this.database.db.execute(sql`
        UPDATE sip_trunk_first_arrivals
           SET state = 'pending', lease_expires_at = NULL, updated_at = clock_timestamp()
         WHERE ${scope}`);
    }
  }

  /** The decision for one arrival. Every early return names why, for the operator. */
  private async decide(arrival: Arrival): Promise<Decision> {
    const context = await this.ipTrunks.trunkFirstContext(arrival.ipTrunkId);
    if (!context) return { kind: "refused", code: "address_trunk_gone" };
    if (trustedAdmission(context.trustKey) !== "trunk_first") return { kind: "refused", code: "address_trunk_not_trunk_first" };
    const provider = context.provider;
    // A carrier declares the country its national numbers belong to; a customer's PBX declares
    // none, and must send numbers with their country code.
    const region = context.accountId === null ? telephonyProviderSpec(provider)?.inboundSignalling?.numberingRegion : undefined;
    if (context.accountId === null && !region) return { kind: "refused", code: "numbering_region_unknown" };

    let rooms: LiveKitSipRoomPort;
    let present: ObservedSipParticipant[];
    try {
      rooms = await context.rooms();
      present = await rooms.sipParticipants(arrival.roomName);
    } catch {
      return { kind: "defer", code: "livekit_unavailable" };
    }
    const hangUpAll = { rooms, participants: present };
    const refuse = (code: string): Decision => ({ kind: "refused", code, hangUp: hangUpAll });

    if (present.length === 0) return { kind: "refused", code: "caller_gone" };
    const caller = sole(present, context);
    if (!caller) return refuse("room_not_trunk_first");

    const sipCallId = caller.attributes["sip.callID"] ?? "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sipCallId)) return refuse("sip_call_id_missing");
    const dialled = normalizeCarrierNumber(caller.attributes["sip.trunkPhoneNumber"], region);
    if (!dialled) return refuse("dialled_number_unreadable");
    const callerNumber = normalizeCarrierNumber(caller.attributes["sip.phoneNumber"], region) ?? "";

    const existing = await this.ingress.existingAdmission(provider, sipCallId);
    const decided = existing !== null && existing.state !== "admitting";
    // A new decision is only ever taken for a caller still ringing: anything else has been
    // answered by something that was not Acalys, or has already ended.
    if (!decided && caller.attributes["sip.callStatus"] !== "ringing") return refuse("caller_not_ringing");
    if (!decided && !context.ready) return refuse("address_trunk_not_ready");

    const [registration] = await this.database.db.select({
      id: phoneNumbers.id,
      orgId: phoneNumbers.orgId,
      accountId: phoneNumbers.telephonyProviderAccountId,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.number, dialled),
      eq(phoneNumbers.provider, provider),
      // A PBX's calls reach only its own account's numbers: another customer's PBX sending a
      // number that happens to be registered elsewhere reaches nothing.
      ...(context.accountId === null ? [] : [eq(phoneNumbers.telephonyProviderAccountId, context.accountId)]),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!registration?.accountId) return refuse("number_unknown");

    if (decided) {
      // A decision already taken is replayed against what it froze, never re-bound.
      if (existing.sipBindingId !== context.sipBindingId) return refuse("number_served_by_another_project");
    } else {
      const eligible = await this.transport.bindingForNewCall({ phoneNumberId: registration.id });
      if (!eligible) return { kind: "defer", code: "binding_unavailable", hangUp: hangUpAll };
      // The call reached THIS project's trunk; the organization is served by another. Carrying
      // it here would run a customer's call on media they did not choose.
      if (eligible.bindingId !== context.sipBindingId) return refuse("number_served_by_another_project");
    }

    const account = await this.credentials.resolveAccount(registration.orgId, provider, registration.accountId);
    if (!account || account.source !== "account") return refuse("carrier_account_unusable");

    const outcome = await this.ingress.decide({
      provider,
      providerCallId: sipCallId,
      phoneNumberId: registration.id,
      dialled,
      caller: callerNumber,
      credential: { source: "provider_account", providerAccountId: account.accountId, secretVersion: account.secretVersion },
      trunkFirstRoomName: arrival.roomName,
      // The caller is already in a LiveKit room; forwarding from there is the runtime-failure
      // path (T7 slice 2b), not a carrier document.
      canForward: false,
    });
    if (outcome.kind === "defer") return { kind: "defer", code: "admission_deferred", hangUp: hangUpAll };
    if (outcome.kind === "refuse") return refuse(`admission_${outcome.disposition}`);
    if (outcome.kind === "forward") return refuse("admission_reject");
    if (outcome.media.bindingId !== context.sipBindingId || outcome.media.roomName !== arrival.roomName) {
      return refuse("frozen_room_mismatch");
    }
    return { kind: "admitted", admissionId: outcome.admissionId };
  }
}

/**
 * The one SIP participant this trunk's rule placed, or null.
 *
 * A trunk-first room holds exactly one caller. Any other SIP participant -- a second leg, one
 * placed by some other rule or trunk -- means the room is not what the arrival claims, and no
 * participant in it is admitted.
 */
function sole(present: readonly ObservedSipParticipant[], context: TrunkFirstTrunkContext): ObservedSipParticipant | null {
  if (present.length !== 1 || !context.remoteTrunkId || !context.remoteDispatchRuleId) return null;
  const [caller] = present;
  return caller!.attributes["sip.trunkID"] === context.remoteTrunkId
    && caller!.attributes["sip.ruleID"] === context.remoteDispatchRuleId ? caller! : null;
}
