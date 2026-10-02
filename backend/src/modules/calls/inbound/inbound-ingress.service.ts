import { Inject, Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { calls as callsTable, inboundCallAdmissions } from "../../../common/db/schema.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type FrozenSipMediaTarget,
  type InboundMediaTransaction,
  type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";

/**
 * The binding this call was about to be admitted against can no longer carry one.
 *
 * Thrown rather than returned, because the correct response is to roll the whole admission
 * back -- including the claim. A durable `refused` row would make a transient rotation into a
 * permanent verdict on a CallSid the carrier is about to retry.
 */
export class InboundBindingUnavailableError extends Error {
  constructor(public readonly bindingId: string) {
    super("The media binding this call was admitted against can no longer carry a call.");
    this.name = "InboundBindingUnavailableError";
  }
}
import { newId } from "../../../common/security/ids.js";
import { AssistantRuntimeResolver } from "../../assistants/assistant-runtime-resolver.service.js";
import { StructuredOutputSchedulingService } from "../../structured-outputs/structured-output-scheduling.service.js";
import { CallService } from "../call.service.js";
import { callRuntimeResolutions, callStateTransitions } from "../../../common/db/schema.js";
import {
  InboundAdmissionService, type InboundRefusalCode,
} from "../inbound-admission.service.js";
import { dispositionForRefusal, type CarrierDisposition } from "./inbound-disposition.js";
import { reserveInboundCapacityTx } from "./inbound-capacity.js";
import type { AuthenticatedCarrierCredential } from "./carrier-webhook.service.js";
import { InboundFallbackService, type InboundForward } from "./inbound-fallback.service.js";

/**
 * Turning a carrier webhook into exactly one Acalys Call, or exactly one refusal.
 *
 * ## The claim comes first
 *
 * The first durable action is an insert keyed on `(provider, provider_call_id)`. That insert IS
 * the idempotency claim: two retries racing two processes both attempt it, the unique index
 * picks one, and the loser reads the winner's row instead of admitting again.
 *
 * ## A retry replays the DECISION, it does not re-take it
 *
 * This is the property that matters most here. A carrier retries seconds or minutes later, and
 * configuration can change in between -- a number rerouted, an Assistant published, a limit
 * raised. Re-running admission on a retry would let one ringing phone be refused and then
 * admitted, or admitted against a NEWER Assistant version than the Call that already exists.
 *
 * So a retry reads what was committed and replays it. A call refused stays refused even if an
 * operator has since fixed the configuration; a call admitted continues the SAME Call, against
 * the version frozen the first time. The fix reaches the next caller, not this one.
 */

export type InboundIngressOutcome =
  | {
      /** Admitted. The carrier should be told to answer, and this Call is the one to run. */
      readonly kind: "answer";
      readonly admissionId: string;
      readonly callId: string;
      readonly orgId: string;
      /** What this call was admitted against. Never re-resolved. */
      readonly sipBindingId: string;
      /** True when this outcome replays a decision an earlier delivery committed. */
      readonly replayed: boolean;
    }
  | {
      readonly kind: "refuse";
      readonly disposition: CarrierDisposition;
      /** Durable, for operators. NEVER rendered to the caller. */
      readonly code: InboundRefusalCode | "admission_unavailable";
      /** The refused admission, when one was committed: what a fallback is decided on. */
      readonly admissionId?: string;
      readonly replayed: boolean;
    };

@Injectable()
export class InboundIngressService {
  constructor(
    private readonly database: Database,
    private readonly admission: InboundAdmissionService,
    private readonly calls: CallService,
    private readonly assistantRuntime: AssistantRuntimeResolver,
    private readonly structuredOutputScheduling: StructuredOutputSchedulingService,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
    private readonly fallback: InboundFallbackService,
  ) {}

  async handle(input: {
    provider: string;
    providerCallId: string;
    dialled: string;
    /**
     * The caller, in E.164 where the carrier supplied one.
     *
     * Required rather than optional because the database requires it: an `inboundPhoneCall`
     * with no customer is refused by `calls_type_shape_chk`. A call nobody can attribute to a
     * caller is not a record of an inbound call.
     */
    caller: string;
    /** Credential generation that authenticated the webhook; no secret material crosses here. */
    credential: AuthenticatedCarrierCredential;
    /**
     * The media binding this call is being ADMITTED against.
     *
     * Resolved by the caller before the claim, and frozen here with everything else the
     * admission decides. Ignored on a replay: a delivery that finds an existing admission uses
     * what that admission froze, never what the organization's project resolves to now.
     */
    sipBindingId: string;
  }): Promise<InboundIngressOutcome> {
    /**
     * ONE transaction, from the claim to the committed decision.
     *
     * The claim used to commit on its own, ahead of everything it was claiming for. Any failure
     * after it -- and binding revalidation below is now one such failure -- left an `admitting`
     * row that nothing would ever move, and every later retry of that CallSid replayed it as
     * `admission_unavailable`. The CallSid was poisoned permanently: a transient problem became
     * a call that could never be answered.
     *
     * Inside one transaction a rollback removes the claim with everything else, so a retry gets
     * a genuinely fresh decision. Two concurrent deliveries still cannot both admit -- the
     * unique index makes the loser wait for the winner to commit and then read what it wrote.
     */
    return this.database.db.transaction(async (tx) => {
      const claimed = await this.claimTx(tx, input.provider, input.providerCallId);
      if (claimed.kind === "replay") return this.replay(claimed.row);

      /**
       * Take the binding's lock BEFORE deciding anything, and revalidate under it.
       *
       * The controller's readiness read is a precheck: it keeps an unservable deployment from
       * writing anything, and it is not authority. Between that read and this transaction a
       * rotation can start, and the write skew is not theoretical -- the carrier would be
       * handed credential N moments before LiveKit is changed to N+1, and the caller would
       * never connect.
       *
       * `FOR SHARE` here and `FOR UPDATE` in `rotateSecret` conflict, so the two orderings are
       * the only ones possible. Admission first: it commits as a live call, and rotation then
       * sees it and defers. Rotation first: the binding is no longer ready, and this
       * revalidation refuses rather than admitting against a generation about to be replaced.
       */
      if (!await this.transport.lockForAdmissionTx(tx, input.sipBindingId)) {
        // Rolls the claim back with it. Nothing durable records this delivery, so the carrier's
        // retry is a new decision rather than a replay of a failure.
        throw new InboundBindingUnavailableError(input.sipBindingId);
      }

      const startedAt = process.hrtime.bigint();
      const decision = await this.admission.decideTx(tx, input.dialled);
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;

      if (decision.outcome === "refuse") {
        await tx.update(inboundCallAdmissions).set({
          state: "refused",
          refusalCode: decision.code,
          refusalMessage: decision.message,
          ...(decision.orgId ? { orgId: decision.orgId } : {}),
          ...(decision.phoneNumberId ? { phoneNumberId: decision.phoneNumberId } : {}),
          admissionDurationMs: Math.round(durationMs),
          updatedAt: sql`clock_timestamp()`,
        }).where(eq(inboundCallAdmissions.id, claimed.id));

        return {
          kind: "refuse" as const,
          disposition: dispositionForRefusal(decision.code),
          code: decision.code,
          admissionId: claimed.id,
          replayed: false,
        };
      }

      const callId = newId("call");
      /**
       * The runtime truth is frozen in the SAME transaction as the Call and the admission.
       *
       * Not an optimisation -- `enforce_call_runtime_commit_consistency` refuses an executable
       * Call that has no resolution, so the three genuinely cannot be written apart. That is
       * the invariant doing exactly what it should: a Call the runtime cannot resolve is a
       * caller connected to nothing.
       *
       * Resolved through the SAME services the create and dispatcher paths use, so inbound
       * cannot drift into a third account-selection policy.
       */
      const runtime = await this.assistantRuntime.resolveTx(tx, decision.orgId, decision.assistantId, {
        source: "inbound",
      });
      const providerAccounts = await this.calls.resolveProviderAccountsTx(tx, decision.orgId, runtime);

      await tx.execute(sql`
        INSERT INTO calls (
          id, org_id, type, status, assistant_id, created_by_actor_type, customer,
          phone_number_id, resolved_assistant_version_id, resolved_assistant_version_label,
          telephony_snapshot_version, telephony_provider, telephony_credential_source,
          telephony_provider_account_id, telephony_provider_secret_version, caller_number,
          telephony_sip_binding_id
        )
        VALUES (
          ${callId}, ${decision.orgId}, 'inboundPhoneCall', 'queued', ${decision.assistantId},
          'system', ${JSON.stringify({ number: input.caller })}::jsonb,
          ${decision.phoneNumberId}, ${runtime.assistantVersionId}, ${runtime.assistantVersion},
          1, ${input.provider}, ${input.credential.source},
          ${input.credential.source === "provider_account" ? input.credential.providerAccountId : null},
          ${input.credential.source === "provider_account" ? input.credential.secretVersion : null},
          ${input.caller === "" ? null : input.caller}, ${input.sipBindingId}
        )
      `);
      /**
       * The Call's status must match its append-only history, enforced by trigger. A status
       * written with no transition behind it is a Call whose current state nothing can
       * explain -- which is the whole reason the history exists.
       *
       * Deliberately NO dispatch job: an inbound call is not dispatched. It has already
       * arrived, which is why the dispatcher excludes `inboundPhoneCall` from every queue it
       * reads.
       */
      await tx.insert(callStateTransitions).values({
        id: newId("callTransition"),
        orgId: decision.orgId,
        callId,
        sequence: 1,
        fromStatus: null,
        toStatus: "queued",
        reason: "call.inbound.admitted",
        actorType: "system",
        actorId: null,
        metadata: {},
        createdAt: new Date(),
      });
      // Routed from the number that was dialled, frozen with everything else this Call runs.
      const toolRoutes = await this.calls.toolCallRoutesTx(tx, decision.orgId, runtime, decision.phoneNumberId);
      await tx.insert(callRuntimeResolutions).values(
        this.calls.runtimeResolutionValues(callId, runtime, new Date(), undefined, providerAccounts, toolRoutes),
      );
      // The structured-output revisions this inbound Call runs, frozen with its resolution.
      await this.structuredOutputScheduling.pinRevisionsForCallTx(
        tx, decision.orgId, [callId], [runtime.assistantVersionId],
      );
      await tx.update(inboundCallAdmissions).set({
        state: "admitted",
        orgId: decision.orgId,
        phoneNumberId: decision.phoneNumberId,
        callId,
        /**
         * Frozen in the SAME transaction that commits `admitted`.
         *
         * This is the fix for a crash window that carried calls through the wrong project: the
         * binding used to be committed one transaction later, when the answer was produced, so
         * a process that died in between left the carrier's retry resolving whatever project
         * the organization had moved to since. Which trunk carries a call is part of the
         * admission decision, exactly like the Assistant version frozen beside it.
         */
        sipBindingId: input.sipBindingId,
        admittedAt: sql`clock_timestamp()`,
        admissionDurationMs: Math.round(durationMs),
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(inboundCallAdmissions.id, claimed.id));

      // The capacity row is part of admission, not a later best-effort side effect. Its trigger
      // rechecks the shared organization limit under the same allocation lock and increments
      // the authoritative counter. If any invariant fails, the Call, runtime resolution,
      // admission, and lease all roll back together and the carrier can retry cleanly.
      await reserveInboundCapacityTx(tx, {
        orgId: decision.orgId,
        admissionId: claimed.id,
        callId,
      });

      return {
        kind: "answer" as const,
        admissionId: claimed.id,
        callId,
        orgId: decision.orgId,
        sipBindingId: input.sipBindingId,
        replayed: false,
      };
    });
  }

  /**
   * Freeze where this call's media will go, and record that the answer is about to be
   * requested -- in ONE transaction.
   *
   * They are one fact. A room frozen for a call never marked as answering is a room nothing
   * will join; an admission marked as answering with no room is a caller told to connect to
   * nowhere. Committing them apart makes both of those reachable by a crash in between.
   *
   * The state move is `admitted -> answer_requested` and only from `admitted`: a retry that
   * arrives while the row is already past that point must not rewind it, and the database
   * refuses the move anyway. It is scoped to the expected state rather than checked first, so
   * two concurrent deliveries cannot both believe they were the one that advanced it -- and
   * the loser still gets the SAME frozen target back, because freezing is idempotent by Call.
   *
   * Returns `null` when the media target cannot be frozen. That is not a refusal: nothing has
   * been told to the carrier, the admission stays `admitted`, and a retry will try again. The
   * caller answers 503 rather than connecting a call it cannot carry.
   */
  async prepareAnswer(admissionId: string, trunkFirstRoomName?: string): Promise<FrozenSipMediaTarget | null> {
    return this.database.db.transaction(async (tx) => {
      const [admission] = await tx.select().from(inboundCallAdmissions)
        .where(eq(inboundCallAdmissions.id, admissionId)).limit(1).for("update");
      if (!admission?.orgId || !admission.callId) return null;

      const [call] = await tx.select({
        assistantVersionId: callsTable.resolvedAssistantVersionId,
        status: callsTable.status,
      }).from(callsTable).where(and(
        eq(callsTable.orgId, admission.orgId),
        eq(callsTable.id, admission.callId),
      )).limit(1);
      // A Call with no admitted version cannot be executed by anything, so there is no room
      // worth freezing for it.
      if (!call?.assistantVersionId) return null;

      // A call with no frozen binding was never admitted against a media path, so there is
      // nothing to answer it with. The database refuses such a row past `admitting` anyway.
      if (!admission.sipBindingId) return null;

      const target = await this.transport.freezeTx(tx, {
        orgId: admission.orgId,
        callId: admission.callId,
        assistantVersionId: call.assistantVersionId,
        sipBindingId: admission.sipBindingId,
        ...(trunkFirstRoomName === undefined ? {} : { trunkFirstRoomName }),
      });
      if (!target) return null;

      await tx.update(inboundCallAdmissions).set({
        state: "answer_requested",
        answerRequestedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(inboundCallAdmissions.id, admissionId),
        eq(inboundCallAdmissions.state, "admitted"),
      ));
      if (call.status === "queued") {
        await this.calls.transitionTx(tx, admission.orgId, admission.callId, "ringing", {
          actorType: "system",
          reason: "call.inbound.answer_requested",
        });
      }
      return target;
    });
  }

  /**
   * What, if anything, is already recorded for this ringing phone.
   *
   * Read by the carrier ingress before it decides whether to consult CURRENT project
   * readiness. A delivery for a call that has already been admitted must be answered from what
   * that admission froze -- refusing it because the organization's new project is not ready yet
   * would strand a call that was admitted perfectly well against the old one.
   */
  async existingAdmission(provider: string, providerCallId: string): Promise<
    { readonly state: string; readonly sipBindingId: string | null } | null
  > {
    const [row] = await this.database.db.select({
      state: inboundCallAdmissions.state,
      sipBindingId: inboundCallAdmissions.sipBindingId,
    }).from(inboundCallAdmissions).where(and(
      eq(inboundCallAdmissions.provider, provider),
      eq(inboundCallAdmissions.providerCallId, providerCallId),
    )).limit(1);
    return row ?? null;
  }

  /**
   * Claim this ringing phone, or discover somebody already has.
   *
   * `ON CONFLICT DO NOTHING` rather than a read-then-insert: two deliveries can reach two
   * processes in the same instant and both would pass a check.
   */
  private async claimTx(
    tx: InboundMediaTransaction,
    provider: string,
    providerCallId: string,
  ): Promise<
    | { kind: "claimed"; id: string }
    | { kind: "replay"; row: typeof inboundCallAdmissions.$inferSelect }
  > {
    const id = newId("inboundAdmission");
    const inserted = await tx.execute(sql`
      INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
      VALUES (${id}, ${provider}, ${providerCallId}, 'admitting')
      ON CONFLICT (provider, provider_call_id) DO NOTHING
      RETURNING id
    `);
    if ((inserted as unknown as unknown[]).length > 0) return { kind: "claimed", id };

    const [existing] = await tx.select().from(inboundCallAdmissions).where(and(
      eq(inboundCallAdmissions.provider, provider),
      eq(inboundCallAdmissions.providerCallId, providerCallId),
    )).limit(1);
    if (!existing) {
      // The row was claimed and then removed between the two statements. Nothing sane does
      // that, so this is treated as an inability to decide rather than as a fresh call.
      throw new Error("Inbound admission claim vanished between insert and read.");
    }
    return { kind: "replay", row: existing };
  }

  /**
   * Replay a decision already committed, without re-running admission.
   *
   * Every branch reads what the earlier delivery wrote. None re-resolves configuration, which
   * is the whole point: an operator fixing a number between two webhook deliveries must not
   * turn one refused call into an admitted one, and a publish between them must not move an
   * admitted call onto a newer Assistant version than the Call it already has.
   */
  private replay(row: typeof inboundCallAdmissions.$inferSelect): InboundIngressOutcome {
    switch (row.state) {
      case "refused":
        return {
          kind: "refuse",
          disposition: dispositionForRefusal(row.refusalCode as InboundRefusalCode),
          code: row.refusalCode as InboundRefusalCode,
          admissionId: row.id,
          replayed: true,
        };

      case "admitting":
        // Another delivery holds the claim and has not committed yet. We do not know the
        // answer, and guessing either way is worse than saying so: refusing would decline a
        // call that is about to be admitted, answering would connect one that may be refused.
        return {
          kind: "refuse",
          disposition: "temporary_failure",
          code: "admission_unavailable",
          replayed: true,
        };

      case "caller_abandoned":
      case "answer_failed":
      case "provisioning_failed":
        // Terminal after admission. The call is over; a retry must not resurrect it.
        return {
          kind: "refuse",
          disposition: "temporary_failure",
          code: "admission_unavailable",
          replayed: true,
        };

      default:
        // admitted, answer_requested, answered, provisioning, active -- all continue the SAME
        // Call. The answer is replayed; admission is not re-taken.
        return {
          kind: "answer",
          admissionId: row.id,
          callId: row.callId!,
          orgId: row.orgId!,
          // What the FIRST delivery froze. A replay never reconsiders it.
          sipBindingId: row.sipBindingId!,
          replayed: true,
        };
    }
  }

  /**
   * The whole inbound decision for one authenticated carrier call, in the order that is the
   * safety property: can this deployment carry a call at all, which binding (the frozen one for
   * a retry, the current one for a new call), admit, then freeze the room and commit
   * `answer_requested`. How the answer is expressed -- a TwiML response, a Telnyx command -- is
   * the carrier route's business; WHAT is decided is the same for every carrier.
   *
   * - `answer`: `answer_requested` is committed; the carrier must now be told to connect.
   * - `refuse`: a durable decision the carrier should hear (never `temporary_failure`).
   * - `forward`: refused, and the carrier must dial the number's fallback instead (a retry gets
   *   the same forward). Only offered when the route says it can render one (`canForward`).
   * - `defer`: nothing was decided; the carrier should try again or be told to (`recordable`
   *   tells the route whether the ledger may record it as deferred).
   */
  async decide(input: {
    provider: string;
    providerCallId: string;
    phoneNumberId: string;
    dialled: string;
    caller: string;
    credential: AuthenticatedCarrierCredential;
    /** The room a trunk-first caller is already ringing in; see `InboundMediaFreezeInput`. */
    trunkFirstRoomName?: string;
    /**
     * Whether this route can tell its carrier to dial a fallback before answering. False keeps a
     * forward from being decided -- and its minutes reserved -- for a call nobody will forward.
     */
    canForward: boolean;
  }): Promise<
    | { readonly kind: "answer"; readonly admissionId: string; readonly media: FrozenSipMediaTarget }
    | { readonly kind: "refuse"; readonly disposition: Exclude<CarrierDisposition, "temporary_failure"> }
    | { readonly kind: "forward"; readonly forward: InboundForward }
    | { readonly kind: "defer"; readonly recordable: boolean }
  > {
    // Asked after the signature verified, never before: an unauthenticated caller must not be
    // able to learn what this deployment can do.
    if (!this.transport.isInstalled()) return { kind: "defer", recordable: true };

    let sipBindingId: string;
    try {
      const existing = await this.existingAdmission(input.provider, input.providerCallId);
      if (existing && existing.state !== "admitting" && existing.sipBindingId) {
        sipBindingId = existing.sipBindingId;
      } else {
        const eligible = await this.transport.bindingForNewCall({ phoneNumberId: input.phoneNumberId });
        if (!eligible) return { kind: "defer", recordable: true };
        sipBindingId = eligible.bindingId;
      }
    } catch {
      return { kind: "defer", recordable: false };
    }

    let outcome: InboundIngressOutcome;
    try {
      outcome = await this.handle({
        provider: input.provider,
        providerCallId: input.providerCallId,
        dialled: input.dialled,
        caller: input.caller,
        credential: input.credential,
        sipBindingId,
      });
    } catch {
      return { kind: "defer", recordable: false };
    }
    if (outcome.kind === "refuse") {
      if (input.canForward && outcome.admissionId) {
        // Decided after the refusal committed; a failure here leaves the refusal standing.
        const forward = await this.fallback.resolve(outcome.admissionId).catch(() => null);
        if (forward) return { kind: "forward", forward };
      }
      return outcome.disposition === "temporary_failure"
        ? { kind: "defer", recordable: true }
        : { kind: "refuse", disposition: outcome.disposition };
    }

    let media: FrozenSipMediaTarget | null;
    try {
      media = await this.prepareAnswer(outcome.admissionId, input.trunkFirstRoomName);
    } catch {
      return { kind: "defer", recordable: false };
    }
    return media ? { kind: "answer", admissionId: outcome.admissionId, media } : { kind: "defer", recordable: true };
  }
}
