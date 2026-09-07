import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { canonicalJson } from "../../../common/security/canonical-json.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import { callRuntimeArrivals, runtimeSessions } from "../../../common/db/schema.js";
import {
  assertLiveExecutionOwner, validateExecutionAuthority, type RuntimeExecutionAuthority,
} from "../runtime-execution-fence.js";
import { deriveArrivalId, deriveArrivalOperationId } from "./arrival-identity.js";

export type ArrivalOrigin = "admitted" | "transient" | "dynamic";
export type ArrivalDestinationKind = "assistant" | "squad";

/** What a frozen arrival is, to every consumer. Deliberately free of any destination specifics. */
export type FrozenRuntimeArrival = {
  id: string;
  operationId: string;
  origin: ArrivalOrigin;
  destinationKind: ArrivalDestinationKind;
  sourceMemberName: string | null;
  frozenInputs: Record<string, unknown>;
  payloadFingerprint: string;
};

export type FreezeArrivalInput = {
  orgId: string;
  callId: string;
  /** Binds the invocation to the source conversation visit. */
  sourceHandoffGeneration: number;
  /** The model's own tool-call id: what makes a later invocation a NEW handoff, not a retry. */
  toolCallId: string;
  origin: ArrivalOrigin;
  destinationKind: ArrivalDestinationKind;
  sourceMemberName: string | null;
  /** Resolution INPUTS, never resolved output, and never decrypted secret material. */
  frozenInputs: Record<string, unknown>;
};

/**
 * Freezes what a handoff arrived at, before the transfer is allowed to happen.
 *
 * The property this exists to guarantee:
 *
 *   no successful transfer may leave an active destination without immutable arrival truth
 *
 * so a Call's configuration history can always be reconstructed exactly, rather than guessed at
 * from member names that two different destinations may legitimately share.
 *
 * Identity and content equivalence are kept apart on purpose:
 *
 *   operation id   "is this the same logical handoff?"
 *   fingerprint    "is this caller claiming the same immutable fact?"
 *
 * A retry of one logical handoff finds the committed arrival and replays it. A genuinely new
 * invocation has a different tool-call id, so it is a different arrival even to the same
 * destination from the same member.
 */
@Injectable()
export class ArrivalFreezeService {
  constructor(private readonly database: Database) {}

  /**
   * Read an arrival back by its logical identity, without authority and without writing.
   *
   * Deliberately unfenced: this only reads a fact the Call already owns, and refusing it for a
   * stale execution would push the caller toward re-asking a routing server -- the exact outcome
   * the frozen arrival exists to prevent. Nothing it returns can mutate anything.
   */
  async findFrozen(input: {
    orgId: string;
    callId: string;
    sourceHandoffGeneration: number;
    toolCallId: string;
  }): Promise<FrozenRuntimeArrival | null> {
    const operationId = deriveArrivalOperationId(input);
    const [existing] = await this.database.db.select().from(callRuntimeArrivals).where(and(
      eq(callRuntimeArrivals.orgId, input.orgId),
      eq(callRuntimeArrivals.callId, input.callId),
      eq(callRuntimeArrivals.operationId, operationId),
    )).limit(1);
    if (!existing) return null;
    return {
      id: existing.id,
      operationId: existing.operationId,
      origin: existing.origin,
      destinationKind: existing.destinationKind,
      sourceMemberName: existing.sourceMemberName,
      frozenInputs: existing.frozenInputs,
      payloadFingerprint: existing.payloadFingerprint,
    };
  }

  async freeze(
    authority: RuntimeExecutionAuthority,
    input: FreezeArrivalInput,
  ): Promise<FrozenRuntimeArrival> {
    const identity = {
      orgId: input.orgId, callId: input.callId,
      sourceHandoffGeneration: input.sourceHandoffGeneration, toolCallId: input.toolCallId,
    };
    const id = deriveArrivalId(identity);
    const operationId = deriveArrivalOperationId(identity);
    const fingerprint = fingerprintOf(input);
    const candidate: FrozenRuntimeArrival = {
      id, operationId, origin: input.origin, destinationKind: input.destinationKind,
      sourceMemberName: input.sourceMemberName, frozenInputs: input.frozenInputs,
      payloadFingerprint: fingerprint,
    };

    return this.database.db.transaction(async (tx) => {
      // Fenced against live database state before anything is written. A revoked lease token is
      // still a well-formed one, so validating the object's shape would let a stale worker
      // append to a Call it no longer owns.
      const session = await this.authorize(tx, authority, input);

      /**
       * INSERT first, and let the unique index be the linearization point.
       *
       * A read-then-write would race: two callers could both observe no row and both proceed.
       * The database decides who established the truth, and the loser reads what won.
       */
      const inserted = await tx.insert(callRuntimeArrivals).values({
        id, orgId: input.orgId, callId: input.callId, operationId,
        origin: input.origin, destinationKind: input.destinationKind,
        sourceMemberName: input.sourceMemberName, frozenInputs: input.frozenInputs,
        payloadFingerprint: fingerprint,
        // Provenance only. Never identity -- worker recovery must not turn one logical arrival
        // into two, so this column is deliberately absent from both derivations above.
        createdByExecutionAttempt: session.executionAttempt as number,
      }).onConflictDoNothing().returning();

      if (inserted.length > 0) return candidate;

      const [existing] = await tx.select().from(callRuntimeArrivals).where(and(
        eq(callRuntimeArrivals.orgId, input.orgId),
        eq(callRuntimeArrivals.callId, input.callId),
        eq(callRuntimeArrivals.operationId, operationId),
      )).limit(1);
      if (!existing) throw Errors.notFound("call_runtime_arrival");

      /**
       * The Call already owns the first frozen fact. A retry claiming a DIFFERENT one is an
       * invariant violation, never an update: deterministic identity buys retry safety, not
       * permission to rewrite history. This is also what stops an external routing server from
       * changing a Call's behaviour by answering differently the second time.
       */
      if (existing.payloadFingerprint !== fingerprint) {
        throw new ApiError(
          409,
          "RUNTIME_ARRIVAL_CONFLICT",
          "A runtime arrival already exists for this handoff with a different frozen configuration.",
          { operationId },
        );
      }
      return {
        id: existing.id,
        operationId: existing.operationId,
        origin: existing.origin,
        destinationKind: existing.destinationKind,
        sourceMemberName: existing.sourceMemberName,
        frozenInputs: existing.frozenInputs,
        payloadFingerprint: existing.payloadFingerprint,
      };
    });
  }

  /**
   * Prove this caller still owns the Call, against live state, inside the writing transaction.
   *
   * Locking the session row also serializes concurrent freezes for one Call, so the second
   * caller observes the first one's committed arrival rather than racing it.
   */
  private async authorize(
    tx: any,
    authority: RuntimeExecutionAuthority,
    scope: { orgId: string; callId: string },
  ) {
    const [session] = await tx.select().from(runtimeSessions).where(and(
      eq(runtimeSessions.orgId, scope.orgId),
      eq(runtimeSessions.callId, scope.callId),
    )).limit(1).for("update");
    if (!session) throw Errors.notFound("runtime_session");

    validateExecutionAuthority(authority);
    if (session.id !== authority.sessionId) {
      throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution authority names a different session.");
    }
    assertLiveExecutionOwner(session, authority);
    return session;
  }
}

/**
 * Covers every immutable semantic field, not just `frozenInputs`.
 *
 * Fingerprinting the inputs alone would call two arrivals equivalent when they shared JSON but
 * disagreed about the origin or the destination kind -- which is precisely the discrimination
 * C.1 established must never be inferred.
 */
function fingerprintOf(input: FreezeArrivalInput): string {
  return createHash("sha256").update(canonicalJson({
    origin: input.origin,
    destinationKind: input.destinationKind,
    sourceMemberName: input.sourceMemberName,
    frozenInputs: input.frozenInputs,
  }), "utf8").digest("hex");
}
