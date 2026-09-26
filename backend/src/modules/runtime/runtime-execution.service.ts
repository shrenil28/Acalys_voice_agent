import type { VoicemailEndOutcome, VoicemailVerdictReason } from "./voicemail/voicemail-detection-machine.js";
import { Injectable, Optional } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { assistantVersions, callRuntimeResolutions, calls, phoneNumbers, runtimeSessions } from "../../common/db/schema.js";
import { ProviderUsageService } from "../usage/provider-usage.service.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { durableFailureCode } from "./runtime-provider-failures.js";
import { randomToken, sha256 } from "../../common/security/hashing.js";
import { env } from "../../config/env.js";
import { verifyAssistantVersionSnapshot } from "../assistants/assistant-version-integrity.js";
import {
  assertHistoricalExecutionOwner,
  assertLiveExecutionOwner,
  validateExecutionAuthority,
  validateExecutionOwner,
  type RuntimeExecutionAuthority,
} from "./runtime-execution-fence.js";
import type { AdmittedAssistantRuntime, RuntimeSessionEnd } from "./runtime-session.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";
import { CallLifecycleService } from "../calls/call-lifecycle.service.js";

export type { RuntimeExecutionAuthority };

export type RuntimeExecutionClaim = {
  admission: AdmittedAssistantRuntime;
  attempt: number;
  leaseToken: string;
  leaseExpiresAt: string;
};

/** PostgreSQL-owned fencing lease for one media worker execution. */
/** Provenance for a machine answer the Assistant's voicemail Tool established. */
export const VOICEMAIL_TOOL_DETECTION_SOURCE = "assistant-voicemail-tool";
/** Acalys' own automatic answering-machine detector. */
export const RUNTIME_DETECTOR_SOURCE = "runtime-detector";

/** What automatic voicemail detection concluded for one call. Never its raw inputs. */
export type VoicemailDetectionReport = {
  readonly answerKind: "human" | "machine" | "unknown";
  readonly reason: VoicemailVerdictReason;
  readonly confidence: number;
  readonly beepObserved: boolean;
  readonly deliveryOutcome: VoicemailEndOutcome | null;
  /** How long the detector listened, metered as Acalys detection time. */
  readonly monitoringSeconds: number;
  /** Model classifications made, per provider they ran on (a squad member may differ from the first). */
  readonly classifications: ReadonlyArray<{ readonly providerKey: string; readonly count: number }>;
};

@Injectable()
export class RuntimeExecutionService {
  constructor(
    private readonly database: Database,
    private readonly usage: ProviderUsageService,
    @Optional() private readonly lifecycle?: CallLifecycleService,
  ) {}

  async claim(
    sessionId: string,
    workerId: string,
    jobId: string,
    options: { leaseMs?: number } = {},
  ): Promise<RuntimeExecutionClaim> {
    this.validateOwner(workerId, jobId);
    const leaseMs = options.leaseMs ?? env().RUNTIME_EXECUTION_LEASE_SECONDS * 1_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) {
      throw Errors.validation({ leaseMs: "Runtime execution lease must be 1-300000 milliseconds." });
    }
    const [identity] = await this.database.db.select({ orgId: runtimeSessions.orgId, callId: runtimeSessions.callId })
      .from(runtimeSessions).where(eq(runtimeSessions.id, sessionId)).limit(1);
    if (!identity) throw Errors.notFound("runtime_session");

    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(identity.orgId, identity.callId)]);
      const [call] = await tx.select().from(calls).where(and(
        eq(calls.orgId, identity.orgId), eq(calls.id, identity.callId),
      )).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [phoneNumber] = call.phoneNumberId
        ? await tx.select({
            id: phoneNumbers.id,
            number: phoneNumbers.number,
            name: phoneNumbers.name,
            provider: phoneNumbers.provider,
          }).from(phoneNumbers).where(and(
            eq(phoneNumbers.orgId, call.orgId),
            eq(phoneNumbers.id, call.phoneNumberId),
          )).limit(1)
        : [];
      const [session] = await tx.select().from(runtimeSessions).where(and(
        eq(runtimeSessions.orgId, identity.orgId), eq(runtimeSessions.id, sessionId),
      )).limit(1).for("update");
      if (!session) throw Errors.notFound("runtime_session");
      if (call.status === "ended" || session.state === "ended") {
        throw Errors.conflict("RUNTIME_EXECUTION_TERMINAL", "An ended runtime cannot be claimed.");
      }
      if (!session.providerAgentDispatchId) {
        throw Errors.conflict("RUNTIME_AGENT_DISPATCH_REQUIRED", "Runtime execution requires a committed agent dispatch identity.");
      }
      const [resolution] = await tx.select().from(callRuntimeResolutions).where(and(
        eq(callRuntimeResolutions.orgId, session.orgId), eq(callRuntimeResolutions.callId, session.callId),
      )).limit(1);
      if (!resolution || resolution.assistantVersionId !== session.assistantVersionId || call.resolvedAssistantVersionId !== session.assistantVersionId) {
        throw Errors.conflict("RUNTIME_EXECUTION_VERSION_CONFLICT", "Runtime execution no longer matches the Call's durable resolution.");
      }
      const [version] = await tx.select().from(assistantVersions).where(and(
        eq(assistantVersions.orgId, session.orgId),
        eq(assistantVersions.assistantId, call.assistantId),
        eq(assistantVersions.id, session.assistantVersionId),
      )).limit(1);
      if (!version?.publishedAt) throw Errors.conflict("RUNTIME_VERSION_UNPUBLISHED", "Runtime version is no longer published.");
      const snapshot = verifyAssistantVersionSnapshot(version);
      const now = await databaseAuthorityNow(tx);
      if (session.state === "active" && (!session.executionLeaseExpiresAt || session.executionLeaseExpiresAt > now)) {
        throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_OWNED", "Another media worker owns the live execution lease.", {}, true);
      }
      if (session.state !== "ready" && session.state !== "active") {
        throw Errors.conflict("RUNTIME_EXECUTION_NOT_CLAIMABLE", "Runtime session is not claimable for execution.");
      }
      if (session.executionAttempt >= 1000) {
        throw Errors.conflict("RUNTIME_EXECUTION_ATTEMPTS_EXHAUSTED", "Runtime execution exhausted its recovery budget.");
      }

      const attempt = session.executionAttempt + 1;
      const leaseToken = randomToken(32);
      const leaseExpiresAt = new Date(now.getTime() + leaseMs);
      const [active] = await tx.update(runtimeSessions).set({
        state: "active",
        executionAttempt: attempt,
        executionWorkerId: workerId,
        executionJobId: jobId,
        executionLeaseTokenHash: sha256(leaseToken),
        executionHeartbeatAt: now,
        executionLeaseExpiresAt: leaseExpiresAt,
        ...(session.activeAt ? {} : { activeAt: now }),
        updatedAt: now,
      }).where(eq(runtimeSessions.id, session.id)).returning();
      if (!active) throw new Error("Runtime execution claim did not return a row.");
      return {
        admission: {
          orgId: session.orgId,
          callId: call.id,
          sessionId: session.id,
          assistantVersionId: version.id,
          snapshot,
          assistantOverrides: call.assistantOverrides,
          customer: call.customer,
          call: {
            type: call.type,
            status: call.status,
            assistantId: call.assistantId,
            ...(call.startedAt ? { startedAt: call.startedAt.toISOString() } : {}),
          },
          assistant: { id: call.assistantId, name: snapshot.name },
          ...(phoneNumber ? { phoneNumber } : {}),
          transport: {
            type: call.type === "webCall" ? "web" : "phone",
            conversationType: "voice",
            ...(phoneNumber?.provider ? { provider: phoneNumber.provider } : {}),
          },
          // The account this Call bills, read from the durable resolution like everything else
          // here. References only; the worker decrypts.
          providerAccounts: resolution.providerCredentials,
          // Read inside the claim transaction and frozen for this execution: the worker never asks
          // the database mid-call, and an organization switched to HIPAA during a Call does not
          // half-apply to it. The next claim reads the new mode.
          complianceMode: await readComplianceModeTx(tx, session.orgId),
          // Read from the durable resolution, never from current Squad state.
          ...(resolution.squadId && resolution.squadEntryMemberName
            ? {
                squad: {
                  squadId: resolution.squadId,
                  entryMemberName: resolution.squadEntryMemberName,
                  overrides: resolution.squadOverrides,
                  variables: resolution.squadVariables,
                  policy: resolution.squadPolicy,
                  members: resolution.squadMembers,
                },
              }
            : {}),
        },
        attempt,
        leaseToken,
        leaseExpiresAt: leaseExpiresAt.toISOString(),
      };
    });
  }

  async heartbeat(authority: RuntimeExecutionAuthority): Promise<{ outcome: "extended" | "terminal"; leaseExpiresAt?: string }> {
    this.validateAuthority(authority);
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, authority.sessionId)).limit(1).for("update");
      if (!session) throw Errors.notFound("runtime_session");
      if (session.state === "ended" || session.state === "failed") {
        this.assertHistoricalOwner(session, authority);
        return { outcome: "terminal" };
      }
      this.assertLiveOwner(session, authority);
      const now = await databaseAuthorityNow(tx);
      if (!session.executionLeaseExpiresAt || session.executionLeaseExpiresAt <= now) {
        throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_EXPIRED", "Runtime execution lease expired before its heartbeat committed.");
      }
      const nextExpiry = new Date(now.getTime() + env().RUNTIME_EXECUTION_LEASE_SECONDS * 1_000);
      const [updated] = await tx.update(runtimeSessions).set({
        executionHeartbeatAt: now,
        executionLeaseExpiresAt: nextExpiry,
        updatedAt: now,
      }).where(eq(runtimeSessions.id, session.id)).returning();
      if (!updated) throw new Error("Runtime execution heartbeat did not return a row.");
      return { outcome: "extended", leaseExpiresAt: nextExpiry.toISOString() };
    });
  }

  async finish(authority: RuntimeExecutionAuthority, outcome: RuntimeSessionEnd): Promise<{ state: "ended" | "failed"; alreadyTerminal: boolean }> {
    this.validateAuthority(authority);
    return this.database.db.transaction(async (tx) => {
      const [identity] = await tx.select({ orgId: runtimeSessions.orgId, callId: runtimeSessions.callId })
        .from(runtimeSessions).where(eq(runtimeSessions.id, authority.sessionId)).limit(1);
      if (!identity) throw Errors.notFound("runtime_session");
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(identity.orgId, identity.callId)]);
      const [session] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, authority.sessionId)).limit(1).for("update");
      if (!session) throw Errors.notFound("runtime_session");
      if (session.state === "ended" || session.state === "failed") {
        this.assertHistoricalOwner(session, authority);
        return { state: session.state, alreadyTerminal: true };
      }
      this.assertLiveOwner(session, authority);
      const now = await databaseAuthorityNow(tx);
      const failed = outcome.reason === "failed";
      const reason = this.sanitizeReason(outcome.reason);
      const [terminal] = await tx.update(runtimeSessions).set(failed ? {
        state: "failed",
        executionLeaseTokenHash: null,
        executionLeaseExpiresAt: null,
        failedAt: now,
        // A specific, closed-taxonomy code when a provider refused, and the flat one only when
        // nothing provider-shaped did. This value reaches the Call's customer-visible
        // endedReason, so it is minted from the taxonomy rather than from provider text.
        failureCode: durableFailureCode(outcome.failure),
        failureMessage: sanitizeDiagnosticMessage(outcome.error, { fallback: "Runtime execution failed.", limit: 1000 }),
        updatedAt: now,
      } : {
        state: "ended",
        executionLeaseTokenHash: null,
        executionLeaseExpiresAt: null,
        failedAt: null,
        failureCode: null,
        failureMessage: null,
        endedAt: now,
        endedReason: reason,
        updatedAt: now,
      }).where(eq(runtimeSessions.id, session.id)).returning();
      if (!terminal) throw new Error("Runtime execution terminal update did not return a row.");
      await this.recordCallDuration(tx, session, now);
      if (outcome.reason === "voicemail") {
        // The Assistant's voicemail Tool is a documented way of recognising a machine: the model
        // identified a mailbox from what it heard and left the configured message. That is
        // evidence, so it lands on the Call's answer classification in the SAME transaction
        // that ends it -- and only when nothing observed the answer first. A carrier AMD verdict
        // already recorded outranks a model's judgment and is never overwritten; the column is
        // immutable once set, and this write never asks to change it.
        await tx.update(calls).set({
          answerKind: "machine",
          answerDetectionSource: VOICEMAIL_TOOL_DETECTION_SOURCE,
          answerDetectionConfidence: null,
          answerDetectionAt: now,
        }).where(and(
          eq(calls.orgId, session.orgId),
          eq(calls.id, session.callId),
          isNull(calls.answerKind),
        ));
      }
      await tx.update(calls).set({
        artifactVariableValues: outcome.variableValues ?? null,
        artifactVariableProvenance: outcome.variableProvenance ?? null,
        updatedAt: now,
      }).where(and(eq(calls.orgId, session.orgId), eq(calls.id, session.callId)));
      const [parentCall] = await tx.select({ type: calls.type }).from(calls).where(and(
        eq(calls.orgId, session.orgId),
        eq(calls.id, session.callId),
      )).limit(1);
      if (parentCall?.type === "inboundPhoneCall") {
        if (!this.lifecycle) {
          throw new Error("Inbound runtime completion requires the Call lifecycle service.");
        }
        await this.lifecycle.transitionTx(tx, session.orgId, session.callId, "ended", {
          actorType: "worker",
          actorId: authority.workerId,
          reason: "call.inbound.runtime_terminal",
          endedReason: failed ? (terminal.failureCode ?? "runtime_failed") : reason,
          now,
        });
      }
      return { state: terminal.state as "ended" | "failed", alreadyTerminal: false };
    });
  }

  /**
   * Bill the Call's duration to every provider account it was admitted against.
   *
   * ## Why every account, not one
   *
   * A Call runs a model, a voice and a transcriber concurrently, and each charges for the same
   * wall-clock duration. Recording one row would attribute the whole Call to whichever provider
   * happened to be named first and leave the rest uncounted.
   *
   * ## Why the FROZEN accounts
   *
   * The resolution is what the Call was admitted against, and it is what the worker actually
   * authenticated with. Reading current configuration instead would attribute a Call to a
   * credential added after it started -- the same reason every other read here goes through the
   * durable resolution rather than live state.
   *
   * ## Why in the terminal transaction
   *
   * It commits with the state change or not at all. A usage row written outside it could
   * survive a rolled-back end and bill for a Call that never finished, and one written after it
   * would be lost whenever the worker died between the two.
   *
   * A Call that never became active is billed nothing: `activeAt` is when media began, and
   * before that no provider was engaged.
   */
  private async recordCallDuration(
    tx: Transaction,
    session: typeof runtimeSessions.$inferSelect,
    now: Date,
  ): Promise<void> {
    if (!session.activeAt) return;
    const seconds = (now.getTime() - session.activeAt.getTime()) / 1000;
    // A clock that went backwards must not produce negative consumption, which would cancel
    // real usage out of a quota total.
    if (!Number.isFinite(seconds) || seconds <= 0) return;

    const [resolution] = await tx.select({ providerCredentials: callRuntimeResolutions.providerCredentials })
      .from(callRuntimeResolutions).where(and(
        eq(callRuntimeResolutions.orgId, session.orgId),
        eq(callRuntimeResolutions.callId, session.callId),
      )).limit(1);

    for (const account of resolution?.providerCredentials ?? []) {
      await this.usage.record({
        orgId: session.orgId,
        providerKey: account.providerKey,
        unit: "seconds",
        quantity: Number(seconds.toFixed(6)),
        account: account.source === "organization"
          ? { kind: "organization", credentialId: account.credentialId }
          : { kind: "platform" },
        resourceKind: "call",
        resourceId: session.callId,
      }, tx);
    }
  }

  private validateOwner(workerId: string, jobId: string): void {
    validateExecutionOwner(workerId, jobId);
  }

  private validateAuthority(authority: RuntimeExecutionAuthority): void {
    validateExecutionAuthority(authority);
  }

  private assertHistoricalOwner(session: typeof runtimeSessions.$inferSelect, authority: RuntimeExecutionAuthority): void {
    assertHistoricalExecutionOwner(session, authority);
  }

  /**
   * Record automatic voicemail detection's verdict, its facts and its metering, once.
   *
   * Fenced by the live execution lease: a worker that lost ownership cannot write a verdict for
   * a call another worker now carries. The verdict lands only if nothing observed the answer
   * first (the answer classification is immutable), and the detector's facts only with its own
   * verdict. Usage is written in the same transaction so it exists exactly when the result does.
   */
  async recordVoicemailDetection(authority: RuntimeExecutionAuthority, report: VoicemailDetectionReport): Promise<{ recorded: boolean }> {
    this.validateAuthority(authority);
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(runtimeSessions).where(eq(runtimeSessions.id, authority.sessionId)).limit(1).for("update");
      if (!session) throw Errors.notFound("runtime_session");
      this.assertLiveOwner(session, authority);
      const now = await databaseAuthorityNow(tx);
      const updated = await tx.update(calls).set({
        answerKind: report.answerKind,
        answerDetectionSource: RUNTIME_DETECTOR_SOURCE,
        answerDetectionConfidence: Math.max(0, Math.min(1, report.confidence)),
        answerDetectionAt: now,
        voicemailDetectionReason: report.reason,
        voicemailBeepObserved: report.beepObserved,
        voicemailDeliveryOutcome: report.answerKind === "machine" ? report.deliveryOutcome : null,
        updatedAt: now,
      }).where(and(
        eq(calls.orgId, session.orgId),
        eq(calls.id, session.callId),
        isNull(calls.answerKind),
      )).returning({ id: calls.id });

      if (report.monitoringSeconds > 0) {
        await this.usage.record({
          orgId: session.orgId,
          providerKey: "acalys",
          unit: "seconds",
          quantity: Number(report.monitoringSeconds.toFixed(6)),
          account: { kind: "platform" },
          resourceKind: "voicemail_detection",
          resourceId: session.callId,
        }, tx);
      }
      const classifications = report.classifications.filter((entry) => entry.count > 0);
      const [resolution] = classifications.length === 0 ? [] : await tx
        .select({ providerCredentials: callRuntimeResolutions.providerCredentials })
        .from(callRuntimeResolutions).where(and(
          eq(callRuntimeResolutions.orgId, session.orgId),
          eq(callRuntimeResolutions.callId, session.callId),
        )).limit(1);
      for (const classification of classifications) {
        // Billed to the account the call resolved for that provider: the organization's own key
        // when it brought one, otherwise the platform's.
        const account = resolution?.providerCredentials.find((entry) => entry.providerKey === classification.providerKey);
        await this.usage.record({
          orgId: session.orgId,
          providerKey: classification.providerKey,
          unit: "requests",
          quantity: classification.count,
          account: account?.source === "organization"
            ? { kind: "organization", credentialId: account.credentialId }
            : { kind: "platform" },
          resourceKind: "voicemail_detection",
          resourceId: session.callId,
        }, tx);
      }
      return { recorded: updated.length > 0 };
    });
  }

  private assertLiveOwner(session: typeof runtimeSessions.$inferSelect, authority: RuntimeExecutionAuthority): void {
    assertLiveExecutionOwner(session, authority);
  }

  private sanitizeReason(reason: RuntimeSessionEnd["reason"]): string {
    return `runtime_${reason}`.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 256);
  }
}
