import { Inject, Injectable, Logger } from "@nestjs/common";
import { CALL_TRANSPORT_PROVIDER, type CallTransportProvider } from "./call-transport-provider.js";
import { ARRIVAL_TRUTH_VERSION } from "../runtime/arrivals/arrival-identity.js";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  callStateTransitions,
  idempotencyKeys,
  organizationConcurrencyLimits,
  phoneNumbers,
  squadHandoffDestinations,
  squadHandoffTools,
  squadMembers,
  squads,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { CallSquadUniverseService } from "./call-squad-universe.service.js";
import { newId } from "../../common/security/ids.js";
import {
  ProviderAccountResolverService,
  type ProviderAccountResolution,
} from "../credentials/provider-account-resolver.service.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { normalizeTransientSquadForAdmission } from "../runtime/runtime-squad-resolution.service.js";
import { assertExecutableMembers, assertExecutablePipeline } from "../runtime/runtime-pipeline-support.js";
import { assertMemberConfigurationPublishable } from "../model-catalog/catalogue-conformance.js";
import { assertModelsNotRetiredTx } from "../model-catalog/model-lifecycle.js";
import {
  AssistantVersionSnapshotSchema as MemberSnapshotSchema,
  type AssistantVersionSnapshot as MemberSnapshot,
} from "../assistants/assistant-version.schemas.js";
import { RuntimeToolResolutionService } from "../runtime/runtime-tool-resolution.service.js";
import { StructuredOutputSchedulingService } from "../structured-outputs/structured-output-scheduling.service.js";
import { StructuredOutputArtifactService } from "../structured-outputs/structured-output-artifact.service.js";
import { runtimeToolSetIssues } from "../runtime/runtime-tools.js";
import { routeToolCall, usesToolCallEnvelope, type ToolCallRoute, type ToolCallRouteServer } from "../runtime/tool-call-routing.js";
import { readStoredPhoneNumberServer } from "../phone-numbers/phone-number-server.schemas.js";
import type { AssistantRuntimeConfiguration } from "../assistants/assistant-runtime.types.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { callExecutionIdempotencyKey } from "./call-dispatch-identity.js";
import { assertCallTransition } from "./call-state-machine.js";
import { serializeCall } from "./call.presenter.js";
import type { CreateCallInput } from "./call.schemas.js";
import type { CallAnswerKind, CallEntity, CallStatus, SubscriptionLimits } from "./call.types.js";
import { emitPlatformEvent, emitPlatformEvents } from "../../common/events/outbox-emitter.js";
import {
  assertProviderCompliance,
  handoffOverrideLayers,
  overrideLayerComplianceIssues,
  providerComplianceIssues,
  type ProviderSelections,
} from "../model-catalog/provider-compliance.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_DISPATCH_ATTEMPTS = 8;

class IdempotencyRaceError extends Error {}

type CreateContext = { principal: Principal; requestId?: string };
type CallRow = typeof calls.$inferSelect;
type ResolvedCallTarget = {
  targetKind: "assistant" | "squad";
  assistantId: string;
  squadId?: string;
};

function actor(context: CreateContext) {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

@Injectable()
export class CallService {
  private readonly logger = new Logger(CallService.name);

  constructor(
    private readonly database: Database,
    private readonly assistantRuntime: AssistantRuntimeResolver,
    private readonly squadUniverse: CallSquadUniverseService,
    private readonly providerAccounts: ProviderAccountResolverService,
    private readonly toolResolution: RuntimeToolResolutionService,
    private readonly structuredOutputScheduling: StructuredOutputSchedulingService,
    private readonly structuredOutputArtifacts: StructuredOutputArtifactService,
    @Inject(CALL_TRANSPORT_PROVIDER) private readonly transport: CallTransportProvider,
  ) {}

  /** Whether this deployment's Call transport can dial an outbound phone number (production readiness R4). */
  outboundPhoneAvailable(): boolean {
    return this.transport.capabilities.outboundPhone === "supported";
  }

  /**
   * Would a Call admitted for this Assistant right now be able to run?
   *
   * The same two judgments provisioning makes before it creates any provider resource -- an
   * executable pipeline, and every bound Tool resolvable -- against the version Call admission
   * would select at this moment. For a caller that is about to create MANY Calls and would
   * rather refuse once than have each one refused in turn. Throws the same error provisioning
   * throws, so a customer sees one failure contract for one condition.
   */
  async assertTargetExecutableTx(
    tx: any,
    orgId: string,
    assistantId: string,
    /**
     * The numbers the Calls will be placed through. A Tool whose calls inherit a phone number's
     * server must be routable through EVERY one of them, because each contact's Call is routed
     * from its own number. Empty judges a Call placed through no number.
     */
    phoneNumberIds: readonly string[] = [],
  ): Promise<void> {
    const runtime = await this.assistantRuntime.resolveTx(tx, orgId, assistantId, { source: "outbound" });
    assertExecutablePipeline(runtime.snapshot);
    for (const phoneNumberId of phoneNumberIds.length > 0 ? phoneNumberIds : [null]) {
      const routes = await this.toolCallRoutesTx(tx, orgId, runtime, phoneNumberId);
      const tools = await this.toolResolution.resolveAdmitted(
        orgId,
        runtime.reusableTools.map((tool) => ({
          toolId: tool.toolId,
          toolVersionId: tool.versionId,
          ...(routes.has(tool.versionId) ? { route: routes.get(tool.versionId)! } : {}),
        })),
        { assistantId, phoneNumberId },
      );
      const nameIssues = runtimeToolSetIssues(runtime.snapshot, tools.executable, tools.voicemail);
      if (tools.unresolvable.length > 0 || nameIssues.length > 0) {
        throw new ApiError(
          409,
          "RUNTIME_PIPELINE_UNSUPPORTED",
          "The Call references Tools that this runtime deployment cannot execute.",
          // Tool ids and refusal codes. Never a URL, header or credential: reasons are minted
          // from a closed vocabulary precisely so they can be shown to the customer.
          { unresolvable: tools.unresolvable, nameIssues },
        );
      }
    }
  }

  /**
   * Where each envelope Tool's calls are delivered for a Call admitted with `runtime` through
   * `phoneNumberId`, decided once, at admission (see `tool-call-routing.ts`).
   *
   * Keyed by Tool version id. The Assistant Runtime Server's subscription is read from the
   * admitted version's frozen snapshot; the phone number's from its current configuration, which
   * is what a number's server is. A Tool that is not routed, or that nothing can receive, has no
   * entry -- the runtime refuses the second with `no_tool_call_destination`.
   */
  async toolCallRoutesTx(
    tx: any,
    orgId: string,
    runtime: AssistantRuntimeConfiguration,
    phoneNumberId: string | null,
  ): Promise<Map<string, ToolCallRoute>> {
    const frozenServer = runtime.snapshot.runtimeServer;
    const assistantRuntimeServer: ToolCallRouteServer | null = frozenServer
      ? { url: frozenServer.url, messages: frozenServer.messages }
      : null;
    let phoneNumberServer: ToolCallRouteServer | null = null;
    // Read only when some Tool could actually inherit it: most Calls never need the row.
    const mayInherit = runtime.reusableTools.some((tool) =>
      usesToolCallEnvelope(tool.apiType, tool.document.fn.protocol) && tool.document.fn.serverUrl.trim() === "");
    if (phoneNumberId && mayInherit) {
      const [row] = await tx.select({ server: phoneNumbers.server }).from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, orgId),
        eq(phoneNumbers.id, phoneNumberId),
        isNull(phoneNumbers.deletedAt),
      )).limit(1);
      if (row) {
        const stored = readStoredPhoneNumberServer(row.server);
        phoneNumberServer = { url: stored.url, messages: stored.messages };
      }
    }
    const routes = new Map<string, ToolCallRoute>();
    for (const tool of runtime.reusableTools) {
      const route = routeToolCall({
        apiType: tool.apiType,
        protocol: tool.document.fn.protocol,
        toolServerUrl: tool.document.fn.serverUrl,
        assistantRuntimeServer,
        phoneNumberServer,
      });
      if (route) routes.set(tool.versionId, route);
    }
    return routes;
  }

  /**
   * The providers an admitted Assistant version actually drives.
   *
   * Used only to decide REFUSAL. The freeze itself deliberately covers more than this, so a
   * Squad handoff to a member with a different provider still finds a frozen account.
   */
  providersUsedBy(runtime: AssistantRuntimeConfiguration) {
    return [
      { kind: "transcriber" as const, providerKey: runtime.snapshot.transcriber.provider },
      { kind: "model" as const, providerKey: runtime.snapshot.model.provider },
      { kind: "voice" as const, providerKey: runtime.snapshot.voice.provider },
    ];
  }

  /**
   * Decide the provider accounts for an admission, and refuse if one the Call needs is missing.
   *
   * Kept here rather than inlined at each admission site so the create path and the dispatcher
   * path cannot drift into two different selection policies.
   */
  async resolveProviderAccountsTx(
    tx: any,
    orgId: string,
    runtime: AssistantRuntimeConfiguration,
    /**
     * The Call's own override document. Judged with the snapshot because a shallow-merged
     * `voice`/`model`/`transcriber` in it could replace an eligible provider with one that is not.
     */
    assistantOverrides?: Record<string, unknown> | null,
  ) {
    /**
     * HIPAA provider enforcement for the Assistant a Call runs, before any account is chosen.
     *
     * Here because every admission path -- create, campaign, both dispatcher paths and inbound --
     * resolves accounts through this one method. A published version from before the mode was
     * switched on still carries whatever it carried; this is the layer that stops it running.
     * Squad members are judged where their snapshots are resolved (`resolveSquadGraphTx`, and
     * `CallSquadUniverseService.freezeTx` for transient Squads).
     */
    const mode = await readComplianceModeTx(tx, orgId);
    assertProviderCompliance(mode, [
      ...providerComplianceIssues(mode, runtime.snapshot),
      ...overrideLayerComplianceIssues(mode, [{ path: "assistantOverrides", document: assistantOverrides }]),
    ]);
    /**
     * A known-retired model is refused at admission, including for a version published before it
     * was retired -- the Call would reach a model its provider no longer serves. Only an
     * authoritative registry record decides this; unknown lifecycle never blocks.
     */
    await assertModelsNotRetiredTx(tx, [{ snapshot: runtime.snapshot }]);
    const resolution = await this.providerAccounts.resolveTx(tx, orgId);
    this.providerAccounts.assertProviderAccounts(this.providersUsedBy(runtime), resolution.accounts);
    return resolution;
  }

  async create(
    orgId: string,
    input: CreateCallInput,
    context: CreateContext,
    rawIdempotencyKey?: string,
    idempotencyRoute = "POST /call",
  ): Promise<CallEntity | CallEntity[]> {
    this.assertSupportedTarget(input);
    const idempotencyKey = rawIdempotencyKey ? this.parseIdempotencyKey(rawIdempotencyKey) : undefined;
    const hash = requestHash(input);
    if (idempotencyKey) {
      const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash);
      if (replay) return replay;
    }

    const isWeb = input.transport?.type === "web";
    const customers = isWeb ? [undefined] : (input.customers ?? [input.customer!]);
    const batchId = customers.length > 1 ? newId("callBatch") : null;
    try {
      return await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);
        if (input.schedulePlan && new Date(input.schedulePlan.earliestAt) <= now) {
          throw Errors.validation({ schedulePlan: "schedulePlan.earliestAt must be in the future." });
        }
        if (idempotencyKey) {
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idempotencyRoute),
            eq(idempotencyKeys.key, idempotencyKey),
            sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"),
            orgId,
            key: idempotencyKey,
            route: idempotencyRoute,
            requestHash: hash,
            resourceType: customers.length > 1 ? "call_batch" : "call",
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) throw new IdempotencyRaceError();
        }

        const admitted = await this.admitTx(tx, orgId, input, context, now, batchId);
        const created = admitted.rows;
        const response = admitted.entities;
        const result: CallEntity | CallEntity[] = response.length === 1 ? response[0]! : response;
        if (idempotencyKey) {
          await tx.update(idempotencyKeys).set({
            resourceId: created.length === 1 ? created[0]!.id : batchId,
            responseStatus: 201,
            responseBody: result,
          }).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idempotencyRoute),
            eq(idempotencyKeys.key, idempotencyKey),
          ));
        }
        return result;
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idempotencyKey) {
        const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash, true);
        if (replay) return replay;
      }
      throw error;
    }
  }

  /**
   * Admit one or more Calls inside the CALLER'S transaction.
   *
   * This is the whole of what it means to create a Call: target resolution, runtime version
   * resolution, the frozen Squad universe, provider account selection, the Call rows, their
   * dispatch jobs, their first state transition, their platform events and their audit rows.
   *
   * Extracted rather than reimplemented so that Campaigns can create a Call without going
   * anywhere near HTTP. A campaign worker posting to its own `POST /call` would be two
   * transactions pretending to be one -- there would be a window in which a Call exists and
   * the contact that caused it does not know, and no amount of retrying closes it. Calling
   * this inside the same transaction that marks the contact dispatched closes it structurally.
   *
   * It is also what keeps a campaign's Call ORDINARY. There is no campaign-shaped Call path to
   * drift from this one, because there is only this one.
   *
   * The caller owns the transaction, the authority clock and any idempotency; this owns the
   * admission. It does not read or write `idempotency_keys` -- a campaign's exactly-once
   * guarantee comes from the contact's own state and the unique `call_id`, not from a key.
   */
  async admitTx(
    tx: any,
    orgId: string,
    input: CreateCallInput,
    context: CreateContext,
    now: Date,
    batchId: string | null = null,
  ): Promise<{ rows: CallRow[]; entities: CallEntity[] }> {
    this.assertSupportedTarget(input);
    const isWeb = input.transport?.type === "web";
    const customers = isWeb ? [undefined] : (input.customers ?? [input.customer!]);
    if (!isWeb) await this.assertPhoneNumberTx(tx, orgId, input.phoneNumberId!);
    const target = await this.resolveTargetTx(tx, orgId, input, context.principal);
    const assistantId = target.assistantId;

    let runtime: AssistantRuntimeConfiguration | undefined;
    if (input.schedulePlan) {
      await this.assistantRuntime.assertSchedulableTx(tx, orgId, assistantId, input.assistantVersion);
    } else {
      runtime = await this.assistantRuntime.resolveTx(tx, orgId, assistantId, {
        source: isWeb ? "web" : "outbound",
        ...(input.assistantVersion ? { assistantVersion: input.assistantVersion } : {}),
      });
    }

    // A Squad Call freezes its WHOLE graph, not just the member that answers first. Read
    // in the same transaction as the target, so a Squad edited concurrently produces one
    // serial result rather than a Call admitted against half of each version.
    const squadGraph = target.squadId && runtime
      ? await this.resolveSquadGraphTx(tx, orgId, target.squadId, isWeb ? "web" : "outbound")
      : null;

    const initialStatus: CallStatus = input.schedulePlan ? "scheduled" : "queued";
    const actorIdentity = actor(context);
    const plans = customers.map((customer) => ({ callId: newId("call"), customer }));
    const insertedRows = await tx.insert(calls).values(plans.map(({ callId, customer }) => ({
      id: callId,
      orgId,
      batchId,
      createdByActorType: actorIdentity.actorType,
      createdByActorId: actorIdentity.actorId,
      type: isWeb ? "webCall" as const : "outboundPhoneCall" as const,
      status: initialStatus,
      assistantId,
      targetKind: target.targetKind,
      squadId: target.squadId ?? null,
      assistantVersionRequested: input.assistantVersion ?? null,
      resolvedAssistantVersionId: runtime?.assistantVersionId ?? null,
      resolvedAssistantVersionLabel: runtime?.assistantVersion ?? null,
      phoneNumberId: isWeb ? null : input.phoneNumberId!,
      customer: customer ?? null,
      assistantOverrides: input.assistantOverrides,
      scheduleEarliestAt: input.schedulePlan ? new Date(input.schedulePlan.earliestAt) : null,
      scheduleLatestAt: input.schedulePlan?.latestAt ? new Date(input.schedulePlan.latestAt) : null,
      createdAt: now,
      updatedAt: now,
    }))).returning();
    if (insertedRows.length !== plans.length) {
      throw new Error("Call batch insert returned an unexpected row count.");
    }

    if (runtime) {
      // Resolved once for the batch: every Call in it shares one organization and one
      // admitted Assistant version, so they share one account selection. Resolving per Call
      // would open a window in which two Calls created by the same request froze different
      // accounts because a default changed between them.
      const providerAccounts = await this.resolveProviderAccountsTx(tx, orgId, runtime, input.assistantOverrides);
      // Every Call in the batch is placed through the same number, so they share one routing.
      const toolRoutes = await this.toolCallRoutesTx(tx, orgId, runtime, isWeb ? null : input.phoneNumberId!);
      await tx.insert(callRuntimeResolutions).values(
        plans.map(({ callId }) => this.runtimeResolutionValues(callId, runtime!, now, squadGraph, providerAccounts, toolRoutes)),
      );
      /**
       * Which REVISION of each structured output this Call runs, frozen with everything else it
       * is admitted against. Without it, an output edited between admission and call end would
       * explain a finished Call with configuration it never ran.
       */
      await this.structuredOutputScheduling.pinRevisionsForCallTx(
        tx,
        orgId,
        plans.map(({ callId }) => callId),
        [runtime!.assistantVersionId, ...(squadGraph?.members ?? []).map((member) => member.assistantVersionId)],
      );
      /**
       * Round C.4: freeze the whole reachable Squad universe, not only the admitted Squad.
       *
       * Inside this same transaction, so a Call has either its entire static universe or
       * none of it -- there is no state in which some Squads are frozen and the rest would
       * fall back to live control-plane storage.
       */
      if (squadGraph) {
        for (const { callId } of plans) {
          await this.squadUniverse.freezeTx(tx, {
            orgId,
            callId,
            admittedSquadId: squadGraph.squadId,
            loadSquad: (squadId) => this.resolveSquadGraphTx(tx, orgId, squadId, isWeb ? "web" : "outbound"),
            resolveTransient: (definition) => normalizeTransientSquadForAdmission(
              definition,
              (assistantId) => this.assistantRuntime.resolve(
                orgId, assistantId, { source: isWeb ? "web" : "outbound" },
              ),
            ),
          });
        }
      }
    }
    await tx.insert(callDispatchJobs).values(plans.map(({ callId }) => ({
      id: newId("callDispatchJob"),
      orgId,
      callId,
      state: "pending" as const,
      nextEligibleAt: input.schedulePlan ? new Date(input.schedulePlan.earliestAt) : now,
      attemptCount: 0,
      maxAttempts: DEFAULT_MAX_DISPATCH_ATTEMPTS,
      activeAttemptId: null,
      providerIdempotencyKey: callExecutionIdempotencyKey(callId),
      createdAt: now,
      updatedAt: now,
    })));
    await tx.insert(callStateTransitions).values(plans.map(({ callId }) => ({
      id: newId("callTransition"),
      orgId,
      callId,
      sequence: 1,
      fromStatus: null,
      toStatus: initialStatus,
      reason: input.schedulePlan ? "call.scheduled" : "call.created",
      actorType: actorIdentity.actorType,
      actorId: actorIdentity.actorId,
      metadata: {},
      createdAt: now,
    })));
    await emitPlatformEvents(tx, plans.map(({ callId }) => ({
      orgId,
      type: input.schedulePlan ? ("call.scheduled" as const) : ("call.queued" as const),
      aggregateId: callId,
      // A Call runs a specific Assistant, so that Assistant owns the routing decision.
      // Taken from the resolved target, never from the payload.
      routingAssistantId: assistantId,
      payload: {
        callId,
        targetKind: target.targetKind,
        assistantId,
        ...(target.squadId ? { squadId: target.squadId } : {}),
        status: initialStatus,
      },
      createdAt: now,
    })));
    await tx.insert(auditEvents).values(plans.map(({ callId }) => ({
      id: newId("audit"),
      orgId,
      actorType: actorIdentity.actorType,
      actorId: actorIdentity.actorId,
      action: "call.created",
      resourceType: "call",
      resourceId: callId,
      requestId: context.requestId,
      metadata: {
        type: isWeb ? "webCall" : "outboundPhoneCall",
        targetKind: target.targetKind,
        assistantId,
        ...(target.squadId ? { squadId: target.squadId } : {}),
        ...(input.assistantVersion ? { assistantVersion: input.assistantVersion } : {}),
        scheduled: Boolean(input.schedulePlan),
        batch: customers.length > 1,
      },
      createdAt: now,
    })));

    const subscriptionLimits = await this.readSubscriptionLimitsTx(tx, orgId);
    // Annotated because the transaction handle is untyped here: this primitive is called from
    // the Calls domain and from the Campaign worker, and typing the handle would couple it to
    // one caller's transaction type.
    const insertedById = new Map((insertedRows as CallRow[]).map((row) => [row.id, row]));
    const rows: CallRow[] = plans.map(({ callId }) => {
      const row = insertedById.get(callId);
      if (!row) throw new Error(`Call insert result is missing ${callId}.`);
      return row;
    });
    return {
      rows,
      entities: rows.map((row) => serializeCall(row, subscriptionLimits, { squadId: row.squadId })),
    };
  }

  async get(orgId: string, id: string, principal?: Principal): Promise<CallEntity> {
    const conditions: SQL<unknown>[] = [eq(calls.id, id), eq(calls.orgId, orgId)];
    if (principal?.authType === "apiKey" && principal.allowedAssistants?.length) {
      conditions.push(inArray(calls.assistantId, [...principal.allowedAssistants]));
    }
    const [row] = await this.database.db.select().from(calls).where(and(...conditions)).limit(1);
    if (!row) throw Errors.notFound("call");
    /**
     * The structured-output results, projected from the authoritative runs.
     *
     * Read here rather than stored on the Call: a second copy would be one more thing to keep
     * in step, and the first rerun that updated one and not the other would leave a customer
     * with two different answers to the same question.
     */
    const structuredOutputs = await this.structuredOutputArtifacts.projectForCall(orgId, row.id);
    return serializeCall(row, undefined, { squadId: row.squadId, structuredOutputs });
  }

  async transition(orgId: string, id: string, toStatus: CallStatus, options: {
    reason?: string;
    actorType: string;
    actorId?: string;
    endedReason?: string;
    resolvedAssistantVersionId?: string;
    resolvedAssistantVersionLabel?: string;
  }): Promise<CallEntity> {
    return this.database.db.transaction((tx) => this.transitionTx(tx, orgId, id, toStatus, options));
  }

  /**
   * Record who answered a Call, as observed by something that actually observed it.
   *
   * The first observation wins and is never overwritten. Carrier callbacks get replayed,
   * arrive out of order, and sometimes contradict each other; if a later message could rewrite
   * the classification then arrival order would decide what happened to the call, which is the
   * one thing it must never decide. A contradicting signal is a fact about the signal, so it is
   * logged and discarded rather than allowed to move a customer's numbers after the fact.
   *
   * Returns what the Call now says, so a caller can tell "I recorded this" from "something else
   * already had". Never throws on a losing race -- a duplicate callback is normal traffic, not
   * an error, and a webhook handler that 500s on its own retry is worse than one that shrugs.
   *
   * NOTE ON PRODUCERS: the platform has no carrier AMD wired to this yet, so in this deployment
   * nothing calls it outside tests. That is a missing PRODUCER, not a missing consumer -- the
   * evidence model, its invariants and the metrics that read it are all real, and a carrier or
   * runtime detector becomes a caller rather than a redesign. See the campaign ledger.
   */
  async recordAnswerDetection(orgId: string, id: string, observation: {
    kind: CallAnswerKind;
    /** What observed it: `carrier-amd`, `sip-signal`, `runtime-detector`. No whitespace. */
    source: string;
    /** 0..1 where the source reports one. Absent is not zero. */
    confidence?: number;
    /** When it was OBSERVED, not when it was stored. */
    observedAt: Date;
  }): Promise<{ recorded: boolean; kind: CallAnswerKind }> {
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(calls)
        .where(and(eq(calls.orgId, orgId), eq(calls.id, id))).limit(1).for("update");
      if (!row) throw Errors.notFound("call");

      if (row.answerKind !== null) {
        if (row.answerKind !== observation.kind) {
          this.logger.warn({
            event: "call_answer_detection_conflict",
            component: "call_answer_detection",
            orgId,
            callId: id,
            recordedKind: row.answerKind,
            recordedSource: row.answerDetectionSource,
            rejectedKind: observation.kind,
            rejectedSource: observation.source,
          });
        }
        return { recorded: false, kind: row.answerKind };
      }

      await tx.update(calls).set({
        answerKind: observation.kind,
        answerDetectionSource: observation.source,
        answerDetectionConfidence: observation.confidence ?? null,
        answerDetectionAt: observation.observedAt,
      }).where(eq(calls.id, id));

      return { recorded: true, kind: observation.kind };
    });
  }

  async transitionTx(tx: any, orgId: string, id: string, toStatus: CallStatus, options: {
    reason?: string;
    actorType: string;
    actorId?: string;
    endedReason?: string;
    resolvedAssistantVersionId?: string;
    resolvedAssistantVersionLabel?: string;
    now?: Date;
  }): Promise<CallEntity> {
    const [row] = await tx.select().from(calls)
      .where(and(eq(calls.orgId, orgId), eq(calls.id, id))).limit(1).for("update");
    if (!row) throw Errors.notFound("call");
    if (row.status === toStatus) return serializeCall(row, undefined, { squadId: row.squadId });
    assertCallTransition(row.status, toStatus);

    if ((options.resolvedAssistantVersionId === undefined) !== (options.resolvedAssistantVersionLabel === undefined)) {
      throw new Error("resolved assistant version id and label must be supplied together");
    }
    if (row.resolvedAssistantVersionId && options.resolvedAssistantVersionId && (
      row.resolvedAssistantVersionId !== options.resolvedAssistantVersionId
      || row.resolvedAssistantVersionLabel !== options.resolvedAssistantVersionLabel
    )) {
      throw new Error("resolved assistant version cannot change after selection");
    }

    const effectiveResolvedVersionId = row.resolvedAssistantVersionId ?? options.resolvedAssistantVersionId;
    if (["queued", "ringing", "in-progress", "forwarding"].includes(toStatus) && !effectiveResolvedVersionId) {
      throw new ApiError(
        409,
        "CALL_RUNTIME_VERSION_REQUIRED",
        "A Call must resolve an exact published Assistant version before it can enter an executable state.",
        { toStatus },
      );
    }

    const now = options.now ?? new Date();
    const [{ nextSequence = 2 } = { nextSequence: 2 }] = await tx.select({
      nextSequence: sql<number>`coalesce(max(${callStateTransitions.sequence}), 0)::int + 1`,
    }).from(callStateTransitions).where(eq(callStateTransitions.callId, id));
    const [updated] = await tx.update(calls).set({
      status: toStatus,
      ...(options.resolvedAssistantVersionId ? {
        resolvedAssistantVersionId: options.resolvedAssistantVersionId,
        resolvedAssistantVersionLabel: options.resolvedAssistantVersionLabel!,
      } : {}),
      ...(toStatus === "in-progress" && !row.startedAt ? { startedAt: now } : {}),
      ...(toStatus === "ended"
        ? { endedAt: now, endedReason: options.endedReason ?? row.endedReason ?? "unknown" }
        : {}),
      updatedAt: now,
    }).where(and(eq(calls.orgId, orgId), eq(calls.id, id))).returning();
    if (!updated) throw Errors.notFound("call");

    await tx.insert(callStateTransitions).values({
      id: newId("callTransition"),
      orgId,
      callId: id,
      sequence: nextSequence,
      fromStatus: row.status,
      toStatus,
      reason: options.reason ?? null,
      actorType: options.actorType,
      actorId: options.actorId ?? null,
      metadata: {},
      createdAt: now,
    });
    /**
     * Post-call analysis is scheduled HERE, in the transaction that makes the Call terminal.
     *
     * Same transaction, so a Call cannot reach `ended` without its analysis being scheduled and
     * an analysis cannot exist for a Call that never ended. It writes one row and does no work:
     * the Call's terminal state must commit promptly, and this must not be able to slow it down
     * or fail it. `transitionTx` already returns early when the status is unchanged, and the
     * insert is keyed by Call, so duplicate terminal events schedule nothing twice.
     */
    if (toStatus === "ended") {
      await this.structuredOutputScheduling.scheduleForCallTx(tx, orgId, id);
    }

    await emitPlatformEvent(tx, {
      orgId,
      type: "call.status.updated",
      aggregateId: id,
      // The locked Call row is the authority for which Assistant this Call belongs to.
      routingAssistantId: row.assistantId,
      payload: { callId: id, fromStatus: row.status, toStatus },
      createdAt: now,
    });
    return serializeCall(updated, undefined, { squadId: updated.squadId });
  }

  /**
   * Every member of a Squad, resolved to the published version this Call will execute.
   *
   * Recorded so a historical Call can be explained: without it, the members a Call actually
   * used stop being recoverable the moment somebody edits the Squad. Transient members carry
   * no Assistant and no version, which is why both are nullable rather than absent.
   */
  async resolveSquadGraphTx(
    tx: any,
    orgId: string,
    squadId: string,
    source: "web" | "outbound",
    entryAssistantIdOverride?: string,
  ): Promise<{
    squadId: string;
    /** The coherence token, re-verified before a frozen universe is committed. */
    revision: number;
    entryMemberName: string;
    overrides: Record<string, unknown>;
    variables: Array<{ name: string; value: string }>;
    policy: Record<string, unknown>;
    members: Array<{
      memberName: string;
      assistantId: string | null;
      assistantVersionId: string | null;
      handoffTools: unknown[];
      assistantOverrides: Record<string, unknown>;
      transientAssistant: Record<string, unknown> | null;
    }>;
  }> {
    const [squad] = await tx.select({
      entryAssistantId: squads.entryAssistantId,
      revision: squads.revision,
      overrides: squads.overrides,
      variables: squads.variables,
      policy: squads.handoffPolicy,
    }).from(squads).where(and(
      eq(squads.orgId, orgId),
      eq(squads.id, squadId),
      isNull(squads.deletedAt),
    )).limit(1).for("share");
    if (!squad) throw Errors.notFound("squad");

    const members = await tx.select({
      id: squadMembers.id,
      memberName: squadMembers.memberName,
      assistantId: squadMembers.assistantId,
      assistantOverrides: squadMembers.assistantOverrides,
      transientAssistant: squadMembers.transientAssistant,
    }).from(squadMembers).where(and(
      eq(squadMembers.orgId, orgId),
      eq(squadMembers.squadId, squadId),
    )).orderBy(asc(squadMembers.position), asc(squadMembers.id));

    // Routing is part of what the Call is admitted to. A member's reachable destinations
    // changing mid-conversation would send a caller somewhere this Call never agreed to, so
    // the topology is frozen here alongside the versions.
    const memberIds = members.map((member: { id: string }) => member.id);
    const toolRows = memberIds.length
      ? await tx.select().from(squadHandoffTools).where(and(
          eq(squadHandoffTools.orgId, orgId),
          inArray(squadHandoffTools.squadMemberId, memberIds),
        )).orderBy(asc(squadHandoffTools.position), asc(squadHandoffTools.id))
      : [];
    const destinationRows = toolRows.length
      ? await tx.select().from(squadHandoffDestinations).where(and(
          eq(squadHandoffDestinations.orgId, orgId),
          inArray(squadHandoffDestinations.handoffToolId, toolRows.map((tool: { id: string }) => tool.id)),
        )).orderBy(asc(squadHandoffDestinations.position), asc(squadHandoffDestinations.id))
      : [];

    const destinationsByTool = new Map<string, unknown[]>();
    for (const destination of destinationRows) {
      destinationsByTool.set(destination.handoffToolId, [
        ...(destinationsByTool.get(destination.handoffToolId) ?? []),
        {
          id: destination.id,
          kind: destination.destinationKind,
          toMemberName: destination.toMemberName,
          toAssistantId: destination.toAssistantId,
          toSquadId: destination.toSquadId,
          entryMemberName: destination.entryMemberName,
          server: destination.server ?? null,
          transientSquad: destination.transientSquad ?? null,
          parameters: destination.parameters ?? {},
          assistantOverrides: destination.assistantOverrides ?? {},
          squadOverrides: destination.squadOverrides ?? {},
          // Frozen with the same NULL-inherits meaning the live row carries, so a Squad edited
          // mid-call cannot change which plan an in-flight transfer runs under.
          contextEngineeringPlan: destination.contextEngineeringPlan ?? null,
          variableExtractionPlan: destination.variableExtractionPlan ?? null,
          condition: destination.condition,
          message: destination.message,
        },
      ]);
    }
    const toolsByMember = new Map<string, unknown[]>();
    for (const tool of toolRows) {
      toolsByMember.set(tool.squadMemberId, [
        ...(toolsByMember.get(tool.squadMemberId) ?? []),
        {
          id: tool.id,
          name: tool.name,
          parameters: tool.functionParameters ?? { type: "object", properties: {}, additionalProperties: false },
          defaultResultMessage: tool.defaultResultMessage,
          messages: tool.messages,
          rejectionPlan: tool.rejectionPlan,
          contextEngineeringPlan: tool.contextEngineeringPlan,
          variableExtractionPlan: tool.variableExtractionPlan,
          variableAliases: tool.variableAliases ?? [],
          destinations: destinationsByTool.get(tool.id) ?? [],
        },
      ]);
    }

    const resolved: Array<{
      memberName: string;
      assistantId: string | null;
      assistantVersionId: string | null;
      handoffTools: unknown[];
      assistantOverrides: Record<string, unknown>;
      transientAssistant: Record<string, unknown> | null;
    }> = [];
    /**
     * HIPAA provider enforcement for every member, saved or inline, of every saved Squad a Call
     * can reach -- this method loads the admitted Squad and each reachable one. Read once per Squad.
     */
    const complianceMode = await readComplianceModeTx(tx, orgId);
    /** Every member a handoff can reach, with the configuration that would run: judged together below. */
    const reachable: Array<{ memberName: string; snapshot: MemberSnapshot }> = [];
    for (const member of members) {
      const handoffTools = toolsByMember.get(member.id) ?? [];
      if (!member.assistantId) {
        assertProviderCompliance(complianceMode, providerComplianceIssues(
          complianceMode, (member.transientAssistant ?? {}) as ProviderSelections, member.memberName,
        ));
        /**
         * An inline member is never published, so the publish gates never ran on it. Held to them
         * here, so it cannot run a model, transcriber, voice or setting no published Assistant may.
         * Judged only when it parses: one that does not is refused, as today, where it is resolved.
         */
        const inline = MemberSnapshotSchema.safeParse(member.transientAssistant ?? {});
        if (inline.success) {
          assertMemberConfigurationPublishable(member.memberName, inline.data);
          reachable.push({ memberName: member.memberName, snapshot: inline.data });
        }
        resolved.push({
          memberName: member.memberName,
          assistantId: null,
          assistantVersionId: null,
          handoffTools,
          assistantOverrides: member.assistantOverrides ?? {},
          transientAssistant: member.transientAssistant ?? null,
        });
        continue;
      }
      // Published versions only, and it throws rather than skipping: a Squad where one member
      // cannot resolve is a different multi-agent system than the one configured.
      const memberRuntime = await this.assistantRuntime.resolveTx(tx, orgId, member.assistantId, { source });
      assertProviderCompliance(complianceMode, providerComplianceIssues(complianceMode, memberRuntime.snapshot, member.memberName));
      reachable.push({ memberName: member.memberName, snapshot: memberRuntime.snapshot });
      resolved.push({
        memberName: member.memberName,
        assistantId: member.assistantId,
        assistantVersionId: memberRuntime.assistantVersionId,
        handoffTools,
        assistantOverrides: member.assistantOverrides ?? {},
        transientAssistant: null,
      });
    }
    /**
     * Every override layer that could replace a member's provider once it is applied: the
     * Squad-wide overrides, each member's own, and each handoff destination's. Judged together, so
     * one refusal names every offending layer rather than the first one found.
     */
    /**
     * Every reachable member must be something this deployment can run -- not only the entry
     * version. A handoff to one that is not would otherwise fail mid-call, right after the caller
     * was told they are being connected.
     */
    assertExecutableMembers(reachable);
    await assertModelsNotRetiredTx(tx, reachable);
    assertProviderCompliance(complianceMode, overrideLayerComplianceIssues(complianceMode, [
      { path: "squad.overrides", document: squad.overrides },
      ...resolved.flatMap((member) => [
        { path: "assistantOverrides", document: member.assistantOverrides, member: member.memberName },
        ...handoffOverrideLayers(member.handoffTools, member.memberName),
      ]),
    ]));
    // Scheduled Calls choose their target when they are requested but resolve versions only
    // when they become executable. Preserve that requested entry across a later reorder; an
    // immediate Call omits the override and freezes the entry held by its locked Squad row.
    const entryAssistantId = entryAssistantIdOverride ?? squad.entryAssistantId;
    const entryMemberName = members.find((member: { assistantId: string | null }) =>
      member.assistantId === entryAssistantId)?.memberName;
    if (!entryMemberName) {
      throw Errors.conflict("SQUAD_ENTRY_MEMBER_MISSING", "The Squad entry member is unavailable.");
    }
    return {
      squadId,
      revision: squad.revision,
      entryMemberName,
      overrides: squad.overrides ?? {},
      variables: squad.variables ?? [],
      policy: squad.policy ?? {},
      members: resolved,
    };
  }

  runtimeResolutionValues(
    callId: string,
    runtime: AssistantRuntimeConfiguration,
    now = new Date(),
    squadGraph: {
      squadId: string;
      entryMemberName: string;
      overrides: Record<string, unknown>;
      variables: Array<{ name: string; value: string }>;
      policy: Record<string, unknown>;
      members: Array<{
        memberName: string;
        assistantId: string | null;
        assistantVersionId: string | null;
        handoffTools: unknown[];
        assistantOverrides: Record<string, unknown>;
        transientAssistant: Record<string, unknown> | null;
      }>;
    } | null = null,
    /**
     * Which provider account this Call is admitted against. Resolved by the caller inside the
     * admission transaction, because it is a database read and this builder is pure.
     */
    providerAccounts: ProviderAccountResolution = { accounts: [], unverifiedProviders: [] },
    /**
     * Where each envelope Tool's calls are delivered, keyed by Tool version id, from
     * `toolCallRoutesTx`. Resolved by the caller inside the admission transaction, like the
     * accounts above. The database allows only a destination kind and a URL hash here.
     */
    toolRoutes: ReadonlyMap<string, ToolCallRoute> = new Map(),
  ) {
    return {
      id: newId("callRuntimeResolution"),
      orgId: runtime.orgId,
      callId,
      assistantId: runtime.assistantId,
      assistantVersionId: runtime.assistantVersionId,
      assistantVersionLabel: runtime.assistantVersion,
      arrivalTruthVersion: ARRIVAL_TRUTH_VERSION,
      selectedBy: runtime.selectedBy,
      // Provenance, not configuration: enough to answer "which Tool version executed for this
      // Call, and was it pinned or whatever Latest was at admission" long after the Tool has been
      // republished, restored or deleted. A `latest` selection deliberately records no requested
      // label -- it asked for none -- so a floating reference never reads as retrospectively
      // pinned. The database enforces both that rule and the closed key allowlist.
      toolVersions: runtime.reusableTools.map((tool) => ({
        toolId: tool.toolId,
        toolVersionId: tool.versionId,
        toolVersion: tool.versionLabel,
        selectionMode: tool.versionMode,
        ...(tool.versionMode === "pinned" ? { requestedVersion: tool.versionLabel } : {}),
        configHash: tool.snapshotHash,
        ...(toolRoutes.has(tool.versionId) ? { route: toolRoutes.get(tool.versionId)! } : {}),
      })),
      // References only -- credential id and the secret version current at admission. Never
      // material: a key frozen here would outlive the customer's own rotation and revocation.
      providerCredentials: [...providerAccounts.accounts],
      warnings: [
        ...runtime.warnings.map((warning) => ({ code: warning.code, message: warning.message })),
        // Durable, not a log line: an operator asking months later why a Call failed at its
        // first synthesis needs to see that it ran on a credential nobody had confirmed. One
        // warning however many providers are unverified, because the message is pinned exactly
        // by the database allowlist and cannot carry a provider list.
        ...(providerAccounts.unverifiedProviders.length > 0
          ? [{
              code: "PROVIDER_CREDENTIAL_UNVERIFIED" as const,
              message: "This Call was admitted against a provider credential that has not been verified against its provider.",
            }]
          : []),
      ],
      ...(squadGraph && squadGraph.members.length > 0
        ? {
            squadId: squadGraph.squadId,
            squadEntryMemberName: squadGraph.entryMemberName,
            squadOverrides: squadGraph.overrides,
            squadVariables: squadGraph.variables,
            squadPolicy: squadGraph.policy,
            squadMembers: squadGraph.members,
          }
        : {}),
      resolvedAt: now,
      createdAt: now,
    };
  }

  private assertSupportedTarget(input: CreateCallInput): void {
    if (input.assistant || input.squad) {
      throw new ApiError(
        422,
        "CALL_TARGET_MODE_UNAVAILABLE",
        "This phase supports saved assistantId and saved squadId Call targets. Transient Assistant and Squad configurations require their future runtime resolvers.",
        {},
      );
    }
    if (!input.assistantId && !input.squadId) {
      throw new ApiError(
        422,
        "CALL_TARGET_MODE_UNAVAILABLE",
        "A saved assistantId or saved squadId Call target is required.",
        {},
      );
    }
    if (input.phoneNumber) {
      throw new ApiError(
        422,
        "TRANSIENT_PHONE_NUMBER_UNAVAILABLE",
        "This phase requires a saved organization phoneNumberId for outbound phone calls.",
        {},
      );
    }
  }

  private async resolveTargetTx(
    tx: any,
    orgId: string,
    input: CreateCallInput,
    principal: Principal,
  ): Promise<ResolvedCallTarget> {
    if (input.assistantId) {
      this.assertAssistantAllowlist(principal, input.assistantId, "assistant");
      return { targetKind: "assistant", assistantId: input.assistantId };
    }

    const [squad] = await tx.select({
      id: squads.id,
      entryAssistantId: squads.entryAssistantId,
    }).from(squads).where(and(
      eq(squads.orgId, orgId),
      eq(squads.id, input.squadId!),
      isNull(squads.deletedAt),
    )).limit(1).for("update");
    if (!squad) throw Errors.notFound("squad");

    const memberRows = await tx.select({ assistantId: squadMembers.assistantId })
      .from(squadMembers)
      .where(and(eq(squadMembers.orgId, orgId), eq(squadMembers.squadId, squad.id)));
    for (const member of memberRows) {
      if (member.assistantId) this.assertAssistantAllowlist(principal, member.assistantId, "squad");
    }
    return {
      targetKind: "squad",
      assistantId: squad.entryAssistantId,
      squadId: squad.id,
    };
  }

  private assertAssistantAllowlist(
    principal: Principal,
    assistantId: string,
    hiddenResource: "assistant" | "squad",
  ): void {
    if (principal.authType !== "apiKey") return;
    const allowed = principal.allowedAssistants ?? [];
    if (allowed.length > 0 && !allowed.includes(assistantId)) throw Errors.notFound(hiddenResource);
  }

  /**
   * Whether this organization's number may place an outbound call right now.
   *
   * Public because Campaigns ask the same question twice -- once at create time about every
   * number a campaign references, and again at dispatch about the one number a contact is
   * about to use. A second copy of the eligibility rule would be a second thing to update
   * when what makes a number dialable changes.
   */
  async assertPhoneNumberTx(tx: any, orgId: string, phoneNumberId: string): Promise<void> {
    // Checked first, before any lookup: no number is dialable while the transport cannot dial. Every
    // outbound phone door -- a Call, a batch, a Campaign's numbers, a contact at dispatch -- asks here.
    if (!this.outboundPhoneAvailable()) {
      throw new ApiError(
        422,
        "OUTBOUND_PHONE_CALLS_UNAVAILABLE",
        "This deployment cannot place outbound phone calls yet. Web calls and inbound phone calls are unaffected.",
        {},
      );
    }
    const [row] = await tx.select({ id: phoneNumbers.id, registrationStatus: phoneNumbers.registrationStatus }).from(phoneNumbers).where(and(
      eq(phoneNumbers.id, phoneNumberId),
      eq(phoneNumbers.orgId, orgId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1).for("share");
    if (!row) throw Errors.notFound("phone_number");
    if (row.registrationStatus === "requires_setup") {
      throw Errors.conflict("PHONE_NUMBER_NOT_ACTIVE", "Provider routing must be connected before this number can place calls.");
    }
  }

  /**
   * The organization's concurrency allocation, creating the default row if it is missing.
   *
   * Public because a Campaign's `maxConcurrency` is clamped against the same limit at create
   * time. Campaign capacity and organization capacity stay separate limits -- a campaign slot
   * reserves nothing here -- but a campaign allowed to promise more than the organization can
   * ever run would be advertising a number it cannot honour.
   */
  async readSubscriptionLimitsTx(tx: any, orgId: string): Promise<SubscriptionLimits> {
    await tx.insert(organizationConcurrencyLimits).values({ orgId, concurrencyLimit: 10 }).onConflictDoNothing();
    const [allocation] = await tx.select({
      concurrencyLimit: organizationConcurrencyLimits.concurrencyLimit,
      activeLeaseCount: organizationConcurrencyLimits.activeLeaseCount,
    })
      .from(organizationConcurrencyLimits)
      .where(eq(organizationConcurrencyLimits.orgId, orgId))
      .limit(1);
    if (!allocation) throw new Error("Organization concurrency allocation is missing.");
    const remaining = Math.max(0, allocation.concurrencyLimit - allocation.activeLeaseCount);
    return {
      concurrencyBlocked: remaining === 0,
      concurrencyLimit: allocation.concurrencyLimit,
      remainingConcurrentCalls: remaining,
    };
  }

  private parseIdempotencyKey(raw: string): string {
    try {
      return validateIdempotencyKey(raw);
    } catch (cause) {
      throw Errors.validation({
        idempotencyKey: cause instanceof Error ? cause.message : "Invalid Idempotency-Key.",
      });
    }
  }

  private async readIdempotencyReplay(
    orgId: string,
    route: string,
    key: string,
    hash: string,
    race = false,
  ): Promise<CallEntity | CallEntity[] | undefined> {
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, route),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) {
      throw Errors.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "Idempotency-Key was already used with a different Call request.",
      );
    }
    if (row.responseStatus === 201 && row.responseBody) {
      return row.responseBody as CallEntity | CallEntity[];
    }
    if (race) {
      throw Errors.conflict(
        "IDEMPOTENCY_REQUEST_IN_PROGRESS",
        "A request with this Idempotency-Key is still being committed. Retry the same request.",
      );
    }
    throw Errors.conflict(
      "IDEMPOTENCY_REQUEST_IN_PROGRESS",
      "A request with this Idempotency-Key is already in progress.",
    );
  }
}
