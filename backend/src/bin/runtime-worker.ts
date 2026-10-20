import { RuntimeProviderSecretsService } from "../modules/runtime/runtime-provider-secrets.service.js";
import { RedisService } from "../common/redis/redis.service.js";
import { EncryptionService } from "../common/crypto/encryption.service.js";
import { TtsCache, redisTtsCacheStore } from "../modules/runtime/speech/tts-cache.js";
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { Logger, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AutoSubscribe, ServerOptions, cli, defineAgent, type JobContext } from "@livekit/agents";
import { z } from "zod";
import { runtimeWorkerEnv } from "../config/env.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { LiveKitRealtimeAdapter } from "../modules/runtime/adapters/livekit-realtime-adapter.js";
import {
  createModelAdapter,
  createTranscriberAdapter,
  createVoiceAdapter,
  type RuntimeAdapterCredentials,
} from "../modules/runtime/runtime-adapter-factory.js";
import { RuntimeExecutionService } from "../modules/runtime/runtime-execution.service.js";
import { RecordingCoordinatorService, type RecordingAuthority } from "../modules/runtime/recording/recording-coordinator.service.js";
import { RecordingReconciliationService } from "../modules/runtime/recording/recording-reconciliation.service.js";
import { deriveEffectiveRecordingPlan } from "../modules/runtime/recording/recording-plan.js";
import { TranscriptCaptureService } from "../modules/runtime/transcript/transcript-capture.service.js";
import { deriveEffectiveTranscriptPlan } from "../modules/runtime/transcript/transcript-plan.js";
import { LogCaptureService } from "../modules/runtime/logging/log-capture.service.js";
import { ContextSnapshotService } from "../modules/runtime/context-history/context-snapshot.service.js";
import { deriveEffectiveLoggingPlan } from "../modules/runtime/logging/log-plan.js";
import { RuntimeToolResolutionService } from "../modules/runtime/runtime-tool-resolution.service.js";
import { RuntimeMediaReleaseService } from "../modules/runtime/runtime-media-release.service.js";
import { MessagingService } from "../modules/messaging/messaging.service.js";
import { CallTransferService } from "../modules/telephony/transfer/call-transfer.service.js";
import { ToolExecutionService } from "../modules/runtime/tool-execution.service.js";
import { PinnedHttpToolClient } from "../modules/runtime/runtime-http-tool-client.js";
import { parseStaticEgressConfiguration } from "../common/security/static-egress.js";
import { buildRuntimeToolSet, runtimeToolSetIssues } from "../modules/runtime/runtime-tools.js";
import { CanonicalActiveMemberService } from "../modules/runtime/effective-member/canonical-active-member.service.js";
import { RecordingRestatementService } from "../modules/runtime/recording/recording-restatement.service.js";
import { ArrivalFreezeService } from "../modules/runtime/arrivals/arrival-freeze.service.js";
import { DynamicUniverseFreezeService } from "../modules/runtime/arrivals/dynamic-universe-freeze.service.js";
import { RuntimeSquadResolutionService } from "../modules/runtime/runtime-squad-resolution.service.js";
import { RuntimeGraphDirectory } from "../modules/runtime/runtime-graph-directory.js";
import { RuntimeDynamicDestinationService } from "../modules/runtime/runtime-dynamic-destination.service.js";
import { RuntimeSession, type RuntimeSessionEnd } from "../modules/runtime/runtime-session.js";
import { RuntimeWorkerModule } from "../runtime-worker.module.js";
import { InboundRuntimeBridgeService } from "../modules/calls/inbound/inbound-runtime-bridge.service.js";
import { OutboundDialService, type OutboundDialDecision } from "../modules/telephony/outbound/outbound-dial.service.js";
import { isFrozenRoom, isSipParticipant } from "../modules/calls/inbound/sip-participant.js";
import { endUnadmittedSipRoom, SipRoomNotAdmittedError } from "../modules/calls/inbound/sip-room-refusal.js";
import { RoomEvent } from "@livekit/rtc-node";

const JobMetadataSchema = z.union([
  z.object({ sessionId: z.string().regex(/^rts_[0-9a-hjkmnp-tv-z]{26}$/) }).strict(),
  // A trunk-first dispatch rule names its address trunk; the room is still the per-call identity.
  z.object({ trunkFirst: z.string().regex(/^lkip_[0-9a-hjkmnp-tv-z]{26}$/) }).strict(),
]);

/** How long a trunk-first caller may ring while the control plane decides. */
const TRUNK_FIRST_DECISION_DEADLINE_MS = 25_000;
const TRUNK_FIRST_DECISION_POLL_MS = 150;

function parseJobMetadata(raw: string): z.infer<typeof JobMetadataSchema> {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { throw new Error("Runtime job metadata is not valid JSON."); }
  return JobMetadataSchema.parse(decoded);
}

/**
 * Which session this job is for.
 *
 * Two dispatch paths reach this worker, and they identify the session differently on purpose.
 *
 * A WEB Call is dispatched per call by `RuntimeProvisioningService`, which knows the session id
 * and puts it in the job metadata.
 *
 * A PHONE call is dispatched by a LiveKit SIP dispatch rule, which is long-lived configuration
 * shared by every call on its trunk -- so its metadata is the same string for all of them and
 * cannot name a session. The room name is the per-call identity there, and it is a better one:
 * Acalys chose it, committed it before the carrier was answered, and it is unique across every
 * session by database constraint. A worker in a room no Call froze gets nothing back rather
 * than being attached to the nearest plausible session.
 */
type ResolvedJobSession = {
  readonly sessionId: string;
  readonly sip: {
    readonly orgId: string;
    readonly callId: string;
    readonly roomName: string;
    /** Admitted from the SIP participant while it rang; LiveKit answers once audio flows. */
    readonly trunkFirst: boolean;
  } | null;
};

async function resolveJobSession(
  ctx: JobContext,
  bridge: InboundRuntimeBridgeService,
): Promise<ResolvedJobSession> {
  const metadata = ctx.job.metadata ? parseJobMetadata(ctx.job.metadata) : null;
  if (metadata && "sessionId" in metadata) return { sessionId: metadata.sessionId, sip: null };
  const roomName = ctx.job.room?.name ?? "";
  if (roomName === "") throw new Error("Runtime job names neither a session nor a room.");
  // Binds the worker to the Call and moves the admission to `provisioning` in one transaction.
  // Both are the same fact -- the runtime is being brought up for this call -- and committing
  // them apart would leave a session nothing will claim, or an admission claiming a runtime
  // that was never attached.
  let attached = await bridge.attachSipDispatch(roomName, ctx.job.id);
  if (!attached && metadata && "trunkFirst" in metadata) {
    attached = await awaitTrunkFirstDecision(bridge, roomName, metadata.trunkFirst, ctx.job.id);
  }
  if (!attached) throw new SipRoomNotAdmittedError("No inbound call froze this room.");
  return {
    sessionId: attached.sessionId,
    sip: { orgId: attached.orgId, callId: attached.callId, roomName, trunkFirst: attached.trunkFirst },
  };
}

/**
 * A caller is ringing in a trunk-first room and no Call has it yet: record the arrival and wait,
 * bounded, for the control plane to admit or refuse it.
 *
 * The worker decides nothing. It holds no audio in the room while it waits, so the caller keeps
 * ringing (LiveKit answers only once it hears audio), and a refusal ends their leg unanswered.
 */
async function awaitTrunkFirstDecision(
  bridge: InboundRuntimeBridgeService,
  roomName: string,
  ipTrunkId: string,
  jobId: string,
): Promise<Awaited<ReturnType<InboundRuntimeBridgeService["attachSipDispatch"]>>> {
  const recorded = await bridge.recordTrunkFirstArrival({ roomName, ipTrunkId, jobId });
  if (!recorded) throw new SipRoomNotAdmittedError("This room is not a trunk-first arrival this deployment routed.");
  const deadline = Date.now() + TRUNK_FIRST_DECISION_DEADLINE_MS;
  for (;;) {
    const attached = await bridge.attachSipDispatch(roomName, jobId);
    if (attached) return attached;
    const arrival = await bridge.trunkFirstArrival(roomName);
    if (!arrival || arrival.state === "refused") throw new SipRoomNotAdmittedError("The trunk-first caller was not admitted.");
    if (Date.now() >= deadline) throw new SipRoomNotAdmittedError("No admission decision arrived for the trunk-first caller.");
    await new Promise<void>((resolve) => { setTimeout(resolve, TRUNK_FIRST_DECISION_POLL_MS); });
  }
}

let workerContext: Promise<INestApplicationContext> | null = null;

/**
 * One application context per worker PROCESS, not per job.
 *
 * Each context opens its own PostgreSQL pool of up to 20 connections. Building one per call
 * meant N concurrent conversations held 20N connections, so a handful of simultaneous calls
 * could exhaust `max_connections` and take the control plane down with them. LiveKit runs many
 * jobs in one process, so this is created once and shared, and lives until the process exits.
 */
function applicationContext(): Promise<INestApplicationContext> {
  workerContext ??= NestFactory.createApplicationContext(RuntimeWorkerModule, {
    logger: ["error", "warn", "log"],
  }).catch((error: unknown) => {
    // A failed bootstrap must not poison every later job on this worker.
    workerContext = null;
    throw error;
  });
  return workerContext;
}

async function execute(ctx: JobContext): Promise<void> {
  const config = runtimeWorkerEnv();
  const application = await applicationContext();
  const executions = application.get(RuntimeExecutionService);
  const bridge = application.get(InboundRuntimeBridgeService);
  const session = await resolveJobSession(ctx, bridge).catch(async (error: unknown) => {
    // The caller of a room Acalys will not serve is still on the line: end it with the refusal.
    await endUnadmittedSipRoom(error, ctx.job.room?.name ?? "", (roomName) => ctx.deleteRoom(roomName));
    throw error;
  });
  // Not wrapped to close the context on failure: it is shared with every other job on this
  // worker, so one rejected claim must not tear down the calls running beside it.
  const claim = await executions.claim(session.sessionId, ctx.workerId, ctx.job.id);
  const authority = {
    sessionId: session.sessionId,
    attempt: claim.attempt,
    workerId: ctx.workerId,
    jobId: ctx.job.id,
    leaseToken: claim.leaseToken,
  };
  const recordingAuthority: RecordingAuthority = { kind: "execution", ...authority };
  const recording = application.get(RecordingCoordinatorService);
  let runtime: RuntimeSession | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let shutdownRequested = false;

  const stopHeartbeat = (): void => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };
  const shutdown = async (): Promise<void> => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    stopHeartbeat();
    await runtime?.stop().catch(() => undefined);
  };
  ctx.addShutdownCallback(shutdown);

  heartbeat = setInterval(() => {
    void executions.heartbeat(authority).then(async (result) => {
      if (result.outcome === "terminal") {
        stopHeartbeat();
        await runtime?.stop();
      }
    }).catch(async () => {
      stopHeartbeat();
      await runtime?.stop().catch(() => undefined);
      ctx.shutdown("runtime execution authority lost");
    });
  }, config.RUNTIME_EXECUTION_HEARTBEAT_SECONDS * 1_000);
  heartbeat.unref?.();

  let outcome: RuntimeSessionEnd = { reason: "failed", error: new Error("Runtime worker exited before session completion.") };
  try {
    /**
     * Establish the durable recording artifact BEFORE the caller is connected, from the
     * ADMITTED version snapshot rather than from the Assistant's current configuration.
     *
     * Doing it first means a Call that dies seconds later still has durable evidence of what
     * it was admitted to record. The id is derived, so a restarted worker finds this row
     * instead of creating a rival one.
     */
    const plan = deriveEffectiveRecordingPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await recording.ensureArtifact({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      plan,
    });
    if (artifact.created) {
      // Arm crash recovery immediately. If this process dies at any point after here, the
      // reconciler is already scheduled to converge whatever was left behind.
      await application.get(RecordingReconciliationService)
        .arm(claim.admission.orgId, claim.admission.callId);
    }

    /**
     * The durable transcript artifact, established from the same ADMITTED snapshot.
     *
     * The sink is bound to THIS execution attempt: a re-claimed execution restarts the
     * conversation, and its messages are new rather than replays of the previous attempt's.
     */
    const transcripts = application.get(TranscriptCaptureService);
    const transcriptArtifact = await transcripts.ensureArtifact({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      plan: deriveEffectiveTranscriptPlan({
        assistantVersionId: claim.admission.assistantVersionId,
        snapshot: claim.admission.snapshot,
      }),
    });
    const messageSink = transcripts.createSink({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      artifactId: transcriptArtifact.artifactId,
      executionAttempt: claim.attempt,
    });

    /**
     * The customer Call log artifact, from the same ADMITTED snapshot.
     *
     * Independent of the transcript: an Assistant may keep its words private while still
     * contributing a timeline, or the reverse. Neither flag controls the other.
     */
    const logs = application.get(LogCaptureService);
    const logArtifact = await logs.ensureArtifact({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      plan: deriveEffectiveLoggingPlan({
        assistantVersionId: claim.admission.assistantVersionId,
        snapshot: claim.admission.snapshot,
      }),
    });
    /**
     * The gate reads the session's CURRENT member at append time, through a closure rather
     * than a captured value -- the logger is constructed before the session exists, and the
     * answer legitimately changes at every handoff. It fails closed while the session is not
     * yet built, so nothing can be recorded before a policy is known.
     */
    const artifactLogger = logs.createLogger({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      artifactId: logArtifact.artifactId,
      executionAttempt: claim.attempt,
    }, () => runtime?.loggingEnabled() ?? false);

    /**
     * Durable structural handoff truth, fenced by the SAME authority the heartbeat and the
     * terminal report already use. Deliberately not a second, equivalent-looking object: one
     * lost lease has to invalidate the structural writes and the heartbeat together, and two
     * authorities would eventually disagree about which execution owns this Call.
     */
    const contextHistory = application.get(ContextSnapshotService);

    // Resolve again immediately before execution and before joining the room. Provisioning
    // already checked this contract, but a credential can be rotated/deleted or an encrypted
    // row can be damaged between dispatch and worker claim. A caller must not join a runtime
    // whose model would be offered a silently smaller Tool set.
    const resolvedTools = await application.get(RuntimeToolResolutionService)
      .resolve(claim.admission.orgId, claim.admission.callId);
    if (
      resolvedTools.unresolvable.length > 0
      || runtimeToolSetIssues(claim.admission.snapshot, resolvedTools.executable, resolvedTools.voicemail, resolvedTools.control).length > 0
    ) {
      throw new Error("The admitted runtime Tool set is no longer executable.");
    }
    await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
    /**
     * An outbound phone Call dials only NOW: the agent is in the room, so the first thing the
     * callee hears is the Assistant rather than silence. The dial blocks until the callee
     * answers or the carrier gives a final answer, and the conversation is bound to exactly the
     * participant that dial created -- never to the first participant that happens to appear,
     * which during ringing would be a SIP leg nobody has picked up.
     */
    let dialedIdentity: string | undefined;
    if (claim.admission.call?.type === "outboundPhoneCall") {
      const decision = await application.get(OutboundDialService).dial({
        sessionId: authority.sessionId,
        leaseToken: authority.leaseToken,
      });
      if (decision.kind !== "answered") throw new DialNotConnected({ reason: DIAL_END_REASONS[decision.state] });
      dialedIdentity = decision.participantIdentity;
    }
    const caller = await waitForCaller(ctx, config.RUNTIME_PARTICIPANT_WAIT_SECONDS * 1_000, dialedIdentity);
    /**
     * `active` means BOTH halves of the bridge are in the room Acalys froze.
     *
     * A room existing proves nothing -- LiveKit creates one the moment a SIP participant
     * arrives, with or without an agent, and an agent can be dispatched into a room no caller
     * ever reached. So this is asserted from inside the room, on the participant that actually
     * joined, against the room name the Call committed before the carrier was answered.
     *
     * Not fatal when it does not hold. The call is running and the caller can hear the
     * Assistant; what is wrong is our evidence, and failing the call over a bookkeeping
     * mismatch would be worse than leaving the admission for the sweep to settle.
     */
    // A trunk-first caller is not answered yet -- LiveKit answers once the Assistant's audio
    // flows -- so its bridge is settled after the runtime starts, below.
    if (session.sip && !session.sip.trunkFirst) {
      const inFrozenRoom = isFrozenRoom(ctx.room.name ?? "", session.sip.roomName);
      if (inFrozenRoom && isSipParticipant(caller)) {
        await bridge.markActive(session.sip.orgId, session.sip.callId).catch(() => undefined);
      }
    }
    const toolSet = buildRuntimeToolSet(claim.admission.snapshot, {
      tools: resolvedTools.executable,
      voicemail: resolvedTools.voicemail,
      control: resolvedTools.control ?? [],
      client: new PinnedHttpToolClient(parseStaticEgressConfiguration({
        proxyUrl: config.OUTBOUND_STATIC_EGRESS_PROXY_URL,
        advertisedPublicAddresses: config.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
      })),
      context: { callId: claim.admission.callId, sessionId: claim.admission.sessionId },
      /**
       * Durable acceptance for async Tools: persisted before the model is acknowledged, then carried
       * out by the tool-execution worker whether or not this Call is still live. Read lazily at
       * acceptance, so the member active at that moment decides logging and attribution.
       */
      asyncExecutions: application.get(ToolExecutionService).acceptorFor(() => ({
        orgId: claim.admission.orgId,
        callId: claim.admission.callId,
        loggingEnabled: runtime?.loggingEnabled() ?? false,
        ...(runtime?.activeLogAttribution() ?? { memberName: null, assistantVersionId: claim.admission.assistantVersionId }),
      })),
    });
    // A Squad Call routes from the graph it was ADMITTED with. Built once, here, so no
    // database read happens mid-conversation and an edit cannot reroute a live caller.
    const squadResolution = application.get(RuntimeSquadResolutionService);
    const directory = claim.admission.squad
      ? new RuntimeGraphDirectory(
          await squadResolution.resolveAdmittedSquad(claim.admission.orgId, claim.admission.squad),
          claim.admission.orgId,
          // Squad-to-Squad and inline destinations reach outside the admitted graph, so the
          // directory needs a way to resolve them -- scoped to this Call's organization.
          squadResolution,
          application.get(RuntimeDynamicDestinationService),
          {
            callId: claim.admission.callId,
            // Read at ask-time, so a routing server sees what has actually been said.
            messages: () => runtime?.history() ?? [],
          },
          /**
           * A routed Squad joins this Call's universe once, under the same live authority that
           * fences every other runtime mutation. A response that arrives after this worker has
           * lost the Call is inert: the fence is at the write, not before the request.
           */
          (squadId) => application.get(DynamicUniverseFreezeService).admitRoutedSquad(authority, {
            orgId: claim.admission.orgId,
            callId: claim.admission.callId,
            squadId,
            source: "web",
          }).then(() => undefined),
        )
      : undefined;
    /**
     * The account this Call bills becomes a secret HERE, in the worker, and nowhere else.
     *
     * Resolved once before the session starts rather than lazily per synthesis: a key that
     * cannot be resolved must stop the Call before a caller is connected, not part-way through
     * a sentence. Held only as a lookup function -- `secrets` has no enumerable key material,
     * so nothing that serializes a session, an admission or an adapter can sweep it up.
     */
    const secrets = await application.get(RuntimeProviderSecretsService).resolve(
      claim.admission.orgId,
      claim.admission.providerAccounts ?? [],
      { openai: config.OPENAI_API_KEY, deepgram: config.DEEPGRAM_API_KEY },
    );

    /**
     * One lookup for every adapter this Call builds. The adapter factory chooses each adapter by
     * the provider the admitted snapshot names -- the model adapter was once OpenAI's whatever the
     * Assistant said -- and refuses a provider it has no adapter for, which admission has already
     * ruled out.
     */
    const adapterCredentials: RuntimeAdapterCredentials = {
      secretForProvider: (providerKey) => secrets.forProvider(providerKey),
      managedVoiceModel: config.ACALYS_MANAGED_VOICE_MODEL,
    };

    /**
     * The production TTS cache, shared by every Call this worker runs through Redis.
     *
     * Built only when the deployment enables it. Whether a given chunk may use it -- the voice's
     * `cachingEnabled`, HIPAA, a privacy-mode member, a voicemail -- is the session's decision.
     * A fault is an operational signal (operation and reason only, never content) and never
     * reaches the Call: a failed read is a miss and a failed write is dropped.
     */
    const ttsCacheLogger = new Logger("TtsCache");
    const ttsCache = config.TTS_CACHE_ENABLED
      ? new TtsCache(
          redisTtsCacheStore(application.get(RedisService).client),
          application.get(EncryptionService),
          {
            ttlSeconds: config.TTS_CACHE_TTL_SECONDS,
            maxEntryBytes: config.TTS_CACHE_MAX_ENTRY_BYTES,
            readBudgetMs: config.TTS_CACHE_READ_BUDGET_MS,
            onFault: (operation, reason) => ttsCacheLogger.warn({ event: "tts_cache_fault", operation, reason }),
          },
        )
      : undefined;

    runtime = new RuntimeSession(claim.admission, {
      realtime: new LiveKitRealtimeAdapter(ctx, caller),
      transcriber: createTranscriberAdapter(claim.admission.snapshot.transcriber.provider, adapterCredentials),
      model: createModelAdapter(claim.admission.snapshot.model.provider, adapterCredentials),
      voice: createVoiceAdapter(claim.admission.snapshot.voice.provider, adapterCredentials),
      /**
       * Builds the adapter for a fallback voice.
       *
       * Cheap by construction: the secrets for every executable provider were resolved before
       * the session started, so this reaches no database while a caller is waiting. That is
       * the payoff of Round 2 freezing the organization's whole account selection rather than
       * only the providers the admitted snapshot named.
       */
      voiceFor: (providerKey) => createVoiceAdapter(providerKey, adapterCredentials),
      // A Squad member on another model or transcriber provider is driven through its own adapter,
      // from the same factory and the same secrets resolved above -- no database access mid-call.
      modelFor: (providerKey) => createModelAdapter(providerKey, adapterCredentials),
      transcriberFor: (providerKey) => createTranscriberAdapter(providerKey, adapterCredentials),
      ...(ttsCache ? { ttsCache } : {}),
    }, toolSet, directory, undefined, messageSink, artifactLogger,
    // The same attempt the sink above was bound to. Every committed message's logical
    // identity carries it, so a session that disagreed with its own producer would mint
    // ids for rows that were written under a different attempt.
    claim.attempt,
    contextHistory,
    authority,
    /**
     * Recording desire, restated at every transfer from the arriving member's frozen plan.
     *
     * The coordinator already owns convergence and the segment model; the session only says
     * what the active member wants. Before this, recording was decided once from the ENTRY
     * member below and never revisited, so a Squad member that disabled it was recorded anyway.
     */
    {
      restate: (input) => application.get(RecordingRestatementService).restate(input.authority, {
        orgId: input.orgId,
        callId: input.callId,
        entry: {
          memberName: claim.admission.squad?.entryMemberName ?? "",
          snapshot: claim.admission.snapshot,
          assistantVersionId: claim.admission.assistantVersionId,
        },
      }),
    },
    /**
     * Immutable arrival truth, frozen before any transfer is allowed to happen.
     *
     * The same canonical authority the heartbeat, recording and structural persistence use, so a
     * worker that has lost the Call cannot append to its configuration history.
     */
    {
        findFrozen: (lookup) => application.get(ArrivalFreezeService).findFrozen(lookup).then((arrival) => {
          if (!arrival) return null;
          const inputs = arrival.frozenInputs as {
            resolvedMemberName?: string; resolvedSquadNodeKey?: string | null;
            squadOverrides?: Record<string, unknown>; assistantOverrides?: Record<string, unknown>;
          };
          return {
            id: arrival.id,
            resolvedMemberName: inputs.resolvedMemberName ?? null,
            resolvedSquadNodeKey: inputs.resolvedSquadNodeKey ?? null,
            squadOverrides: inputs.squadOverrides ?? {},
            assistantOverrides: inputs.assistantOverrides ?? {},
          };
        }),
      freeze: (input) => application.get(ArrivalFreezeService).freeze(input.authority, {
        orgId: input.orgId,
        callId: input.callId,
        sourceHandoffGeneration: input.sourceHandoffGeneration,
        toolCallId: input.toolCallId,
        origin: input.origin,
        destinationKind: input.destinationKind,
        sourceMemberName: input.sourceMemberName,
        frozenInputs: input.frozenInputs,
      }),
    },
    /**
     * Transcript and logging plans re-derived from structural truth after each transfer, so the
     * durable record -- not the target the session resolved -- decides who is being captured.
     */
    {
      resolve: (input) => application.get(CanonicalActiveMemberService).resolveActive({
        orgId: input.orgId,
        callId: input.callId,
        entry: {
          memberName: claim.admission.squad?.entryMemberName ?? "",
          snapshot: claim.admission.snapshot,
          assistantVersionId: claim.admission.assistantVersionId,
        },
      }),
    },
    /**
     * Automatic voicemail detection's verdict, written once under this execution's authority,
     * with its metering: detector time as Acalys usage, model classifications against the
     * Call's model provider.
     */
    (outcome) => executions.recordVoicemailDetection(authority, {
      answerKind: outcome.decision.answerKind,
      reason: outcome.decision.reason,
      confidence: outcome.decision.confidence,
      beepObserved: outcome.beepObserved,
      deliveryOutcome: outcome.deliveryOutcome,
      monitoringSeconds: outcome.monitoringSeconds,
      classifications: outcome.classificationsByProvider,
    }).then(() => undefined),
    /**
     * Transfers, fenced by this execution's lease like every other durable write: a worker that
     * lost the Call cannot hand its caller anywhere.
     */
    {
      transfer: (request) => application.get(CallTransferService).transfer(authority, request),
      completeTransfer: (transferId) => application.get(CallTransferService).complete(transferId),
      handOverTransfer: (transferId, caller) => application.get(CallTransferService).handOver(authority, transferId, caller),
      abandonTransfer: (transferId, caller, code) =>
        application.get(CallTransferService).abandon(authority, transferId, caller, code),
      // The SMS Tool (T7 4b): the recipient is decided from the Call's records, and the lease
      // fences it like a transfer.
      sendSms: (request) => application.get(MessagingService).sendForCall(
        claim.admission.orgId, claim.admission.callId, request, authority,
      ),
    });
    await runtime.start();
    /**
     * A trunk-first caller's answer is LiveKit's, and it is observable: the SIP participant's
     * `sip.callStatus` turns `active` once it hears the Assistant. That -- in the room this Call
     * froze, on the caller's own SIP leg -- is the evidence for `answered`, and then `active`.
     * A caller who hangs up first never produces it, and the settlement below says so.
     */
    if (session.sip?.trunkFirst) {
      const answer = isFrozenRoom(ctx.room.name ?? "", session.sip.roomName) && isSipParticipant(caller)
        ? await waitForSipAnswered(ctx, caller, config.RUNTIME_PARTICIPANT_WAIT_SECONDS * 1_000)
        : "timeout";
      // Never carry on for a caller whose leg did not go live: the runtime would be talking to
      // nobody, and the unsettled sweep would end the Call under it minutes later.
      if (answer === "left") throw new TrunkFirstNotAnswered({ reason: "participant_left" });
      if (answer === "timeout") {
        throw new TrunkFirstNotAnswered({ reason: "failed", error: new Error("The trunk-first caller's leg never went live.") });
      }
      await bridge.markTrunkFirstAnswered(session.sip.orgId, session.sip.callId).catch(() => undefined);
      await bridge.markActive(session.sip.orgId, session.sip.callId).catch(() => undefined);
    }
    /**
     * Converge recording once the media session is live.
     *
     * Failures here do NOT fail the Call. A caller mid-conversation must not be disconnected
     * because a recorder could not be started; the durable segment records the failure and the
     * artifact reports it, which is the honest outcome for a Call that happened but was not
     * recorded.
     */
    if (artifact.desiredCapture) {
      await recording.converge(recordingAuthority, {
        orgId: claim.admission.orgId,
        callId: claim.admission.callId,
      }).catch(() => undefined);
    }
    outcome = await runtime.waitForEnd();
  } catch (error) {
    outcome = error instanceof DialNotConnected || error instanceof TrunkFirstNotAnswered
      ? error.end
      : { reason: "failed", error: error instanceof Error ? error : new Error("Runtime worker execution failed.") };
  } finally {
    /**
     * Converge recording BEFORE terminalizing the execution, while the lease this worker holds
     * is still live -- `finish` clears it, and the coordinator would then have no authority.
     *
     * A failure here is not fatal and is not retried inline: the reconciler already armed for
     * this Call owns that, and blocking terminalization on a provider round trip would leave
     * the Call itself stuck.
     */
    await recording.finalizeCall(recordingAuthority, {
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
    }).catch(() => undefined);
    // Closes the transcript artifact. Every message it holds was already durable when it was
    // captured, so this records completeness rather than flushing anything.
    await application.get(TranscriptCaptureService).finalize({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
    }).catch(() => undefined);
    // Records completeness; every event it holds was already durable when it was appended.
    await application.get(LogCaptureService).finalize({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
    }).catch(() => undefined);
    stopHeartbeat();
    /**
     * A phone call that never reached `active` is a bridge that failed.
     *
     * Written here, in the one place that runs whatever happened, because the shapes of
     * failure are many -- the caller never joined, tools stopped resolving, the worker threw
     * before connecting -- and they all mean the same thing to the admission: it was answered
     * and could not be carried. A row left at `answered` or `provisioning` reads identically
     * to a call still being brought up, which is the one distinction an operator needs.
     *
     * `markProvisioningFailed` is scoped to those two states, so a call that DID reach `active`
     * is untouched by this and ends as the Call's own history records.
     */
    try {
      await executions.finish(authority, outcome);
    } catch {
      // The thrown value can originate at a provider boundary and may carry a credential,
      // header or transcript. The durable failure code is recorded by the execution service;
      // logs intentionally contain only this stable, secret-free signal.
      Logger.error("Runtime terminal state could not be committed.", undefined, "RuntimeWorker");
    }
    if (session.sip) {
      /**
       * Settle bridge evidence AFTER runtime terminalization. `finish` owns the runtime's
       * durable failed/ended state and, for inbound Calls, the parent Call's terminal history.
       * Ending the Call first would cause the Call-end trigger to close the runtime session and
       * erase the more specific failure before `finish` could record it.
       */
      // A trunk-first call still at `answer_requested` was never answered: settled as such.
      // Scoped to that state, so an answered one is untouched and falls through to below.
      if (session.sip.trunkFirst) {
        await bridge.markTrunkFirstUnanswered(
          session.sip.orgId,
          session.sip.callId,
          outcome.reason === "participant_left" ? "caller_left_before_answer" : "runtime_never_answered",
        ).catch(() => undefined);
      }
      /**
       * A caller answered and never carried is handed to the number's fallback before the room is
       * released (T7 slice 2b). The service decides from durable state whether this is that case
       * -- the admission never reached `active` -- so a call that WAS carried is untouched, and it
       * records why when it cannot help (no fallback, no cold transfer on this carrier, policy).
       */
      const fallback = outcome.reason === "participant_left"
        ? null
        : await application.get(CallTransferService).transferToNumberFallback({
            orgId: session.sip.orgId,
            callId: session.sip.callId,
            requireNoWorker: false,
          }).catch(() => null);
      const settle = outcome.reason === "participant_left"
        ? bridge.markCallerAbandoned(session.sip.orgId, session.sip.callId, "caller_left_during_bridge")
        : bridge.markProvisioningFailed(
            session.sip.orgId,
            session.sip.callId,
            fallback?.kind === "referred" ? "runtime_bridge_failed_fallback_transferred" : "runtime_bridge_failed",
            fallback?.kind === "referred"
              ? "The runtime worker ended before the call was carried; the caller was transferred to the number's fallback."
              : "The runtime worker ended before the call was carried.",
          );
      await settle.catch(() => undefined);
    }
    /**
     * Hang up. Ending the runtime stops the Assistant; only releasing the room ends the caller's
     * leg (a SIP BYE) and the carrier's billing. Right away, so the caller is not left in silence;
     * the orchestrator's sweep retries if this process cannot.
     */
    // A bridged transfer is complete once the session is; one still being placed is canceled.
    await application.get(CallTransferService).closeForSession(authority.sessionId).catch(() => undefined);
    await application.get(RuntimeMediaReleaseService).release(authority.sessionId).catch(() => undefined);
    // The application context is deliberately NOT closed here: it belongs to the process and
    // is shared by every concurrent job.
  }
}

/** A dial that ended without an answer: the runtime ends with this reason and never speaks. */
class DialNotConnected extends Error {
  constructor(readonly end: RuntimeSessionEnd) {
    super("The outbound dial ended without an answer.");
    this.name = "DialNotConnected";
  }
}

/** A trunk-first caller whose leg never went live: the call ends as never answered. */
class TrunkFirstNotAnswered extends Error {
  constructor(readonly end: RuntimeSessionEnd) {
    super("The trunk-first caller was never answered.");
    this.name = "TrunkFirstNotAnswered";
  }
}

const DIAL_END_REASONS: Record<Exclude<OutboundDialDecision, { kind: "answered" }>["state"], RuntimeSessionEnd["reason"]> = {
  no_answer: "customer_did_not_answer",
  busy: "customer_busy",
  declined: "customer_declined",
  invalid_destination: "invalid_destination",
  failed: "dial_failed",
  outcome_unknown: "dial_outcome_unknown",
  // Cancelled while ringing: the Call already ended through its own history.
  canceled: "stopped",
};

/**
 * Whether the caller's SIP leg went live (`sip.callStatus` `active`) within the deadline, or left
 * first, or neither -- never an exception, because a caller hanging up while it rings is
 * ordinary traffic.
 */
async function waitForSipAnswered(
  ctx: JobContext,
  caller: Awaited<ReturnType<JobContext["waitForParticipant"]>>,
  timeoutMs: number,
): Promise<"answered" | "left" | "timeout"> {
  if (caller.attributes["sip.callStatus"] === "active") return "answered";
  return new Promise((resolve) => {
    const finish = (answered: "answered" | "left" | "timeout"): void => {
      clearTimeout(timer);
      ctx.room.off(RoomEvent.ParticipantAttributesChanged, onAttributes);
      ctx.room.off(RoomEvent.ParticipantDisconnected, onLeft);
      resolve(answered);
    };
    const onAttributes = (_changed: Record<string, string>, participant: { identity: string; attributes: Record<string, string> }): void => {
      if (participant.identity === caller.identity && participant.attributes["sip.callStatus"] === "active") finish("answered");
    };
    const onLeft = (participant: { identity: string }): void => {
      if (participant.identity === caller.identity) finish("left");
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
    ctx.room.on(RoomEvent.ParticipantAttributesChanged, onAttributes);
    ctx.room.on(RoomEvent.ParticipantDisconnected, onLeft);
    // Re-read after subscribing, so a change between the first read and `on` is not missed.
    if (caller.attributes["sip.callStatus"] === "active") finish("answered");
  });
}

async function waitForCaller(
  ctx: JobContext,
  timeoutMs: number,
  identity?: string,
): Promise<Awaited<ReturnType<JobContext["waitForParticipant"]>>> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      ctx.waitForParticipant(identity),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("No caller joined the runtime before the admission deadline.")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default defineAgent({ entry: execute });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Crash-only (production readiness R12) for the supervising process. LiveKit runs each job in a child
  // process that imports this module without passing this guard, so a job's own failure policy is LiveKit's.
  installCrashOnlyHandlers({ component: "runtime_worker" });
  const config = runtimeWorkerEnv();
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: config.RUNTIME_AGENT_NAME,
    wsURL: config.LIVEKIT_URL,
    apiKey: config.LIVEKIT_API_KEY,
    apiSecret: config.LIVEKIT_API_SECRET,
    production: config.NODE_ENV === "production",
  }));
}
