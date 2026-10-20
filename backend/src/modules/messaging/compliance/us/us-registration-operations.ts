import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../../../../common/db/database.js";
import { isPostgresConstraint } from "../../../../common/db/postgres-error.js";
import { messagingRegistrationOperations, type RegistrationOperationKind } from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { sha256Hex } from "../../../../common/security/hashing.js";
import { newId } from "../../../../common/security/ids.js";
import type { ComplianceMutationResult } from "../compliance-provider.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
export type OperationRow = typeof messagingRegistrationOperations.$inferSelect;

export type OperationScope = {
  readonly orgId: string;
  readonly registrationId: string;
  readonly endpointId: string | null;
  readonly provider: string;
  readonly providerAccountId: string;
  readonly operation: RegistrationOperationKind;
  readonly actorId: string | null;
  /** The caller's Idempotency-Key, when it gave one: a retry with it replays instead of acting again. */
  readonly idempotencyKey: string | null;
  /** What the request asked for, so the same key with a different request is refused. */
  readonly request: unknown;
};

export type OperationOutcome<T> =
  | { readonly kind: "performed"; readonly operation: OperationRow; readonly result: ComplianceMutationResult<T> }
  | { readonly kind: "replayed"; readonly operation: OperationRow };

/**
 * Run one provider mutation under the journal (SMS phase 3A).
 *
 * None of the provider's registration APIs takes an idempotency key, so the protection is Acalys':
 *  1. the operation is committed as `started` BEFORE the provider is asked -- at most one of a kind
 *     per registration (and sender) can be in flight, by unique index;
 *  2. the provider is asked once;
 *  3. the answer is recorded: `succeeded`, `refused` (nothing happened), or `outcome_unknown` (it
 *     may have). `onSettled` runs in the same transaction, so the registration and the journal
 *     never disagree.
 * An `outcome_unknown` (or a `started` left behind by a crash) blocks another attempt until
 * reconciliation finds the resource or proves it absent. Nothing here retries.
 */
export async function runRegistrationOperation<T>(
  db: Database["db"],
  scope: OperationScope,
  call: () => Promise<ComplianceMutationResult<T>>,
  onSettled: (tx: Transaction, operation: OperationRow, result: ComplianceMutationResult<T>) => Promise<void>,
  resourceIdOf: (value: T) => string | null,
): Promise<OperationOutcome<T>> {
  const keyHash = scope.idempotencyKey ? sha256Hex(`us-registration:${scope.idempotencyKey}`) : null;
  const requestHash = sha256Hex(JSON.stringify([scope.operation, scope.registrationId, scope.endpointId, scope.request]));

  let started: { row: OperationRow; inserted: boolean };
  try {
    started = await db.transaction(async (tx) => {
      if (keyHash) {
        const [existing] = await tx.select().from(messagingRegistrationOperations).where(and(
          eq(messagingRegistrationOperations.orgId, scope.orgId), eq(messagingRegistrationOperations.idempotencyKeyHash, keyHash),
        )).limit(1);
        if (existing) {
          if (existing.requestHash !== requestHash) {
            throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different registration action.");
          }
          return { row: existing, inserted: false };
        }
      }
      const [row] = await tx.insert(messagingRegistrationOperations).values({
        id: newId("messagingRegistrationOperation"),
        orgId: scope.orgId,
        registrationId: scope.registrationId,
        endpointId: scope.endpointId,
        provider: scope.provider,
        telephonyProviderAccountId: scope.providerAccountId,
        operation: scope.operation,
        idempotencyKeyHash: keyHash,
        requestHash,
        state: "started",
        actorId: scope.actorId,
      }).returning();
      return { row: row!, inserted: true };
    });
  } catch (error) {
    if (isPostgresConstraint(error, "23505", "messaging_registration_operations_in_flight_idx")) {
      throw new ApiError(409, "US_REGISTRATION_OPERATION_IN_PROGRESS",
        "The same action is already in progress for this registration, or its outcome is still being confirmed with the provider.");
    }
    if (isPostgresConstraint(error, "23505", "messaging_registration_operations_idempotency_idx")) {
      throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key is in use by a concurrent request.");
    }
    throw error;
  }
  // Only the request that committed the intent asks the provider. A replay -- however far along the
  // first attempt is, even still running -- reports that attempt and never acts again.
  if (!started.inserted) return { kind: "replayed", operation: started.row };
  const operationId = started.row.id;

  let result: ComplianceMutationResult<T>;
  try {
    result = await call();
  } catch {
    result = { type: "outcome_unknown" };
  }
  const settled = await db.transaction(async (tx) => {
    const [row] = await tx.update(messagingRegistrationOperations).set({
      state: result.type === "succeeded" ? "succeeded" : result.type === "refused" ? "refused" : "outcome_unknown",
      providerResourceId: result.type === "succeeded" ? resourceIdOf(result.value) : null,
      failureCode: result.type === "refused" ? result.code : null,
      completedAt: result.type === "outcome_unknown" ? null : sql`clock_timestamp()` as unknown as Date,
    }).where(and(eq(messagingRegistrationOperations.id, operationId), eq(messagingRegistrationOperations.state, "started"))).returning();
    const operation = row ?? (await tx.select().from(messagingRegistrationOperations).where(eq(messagingRegistrationOperations.id, operationId)).limit(1))[0]!;
    await onSettled(tx, operation, result);
    return operation;
  });
  return { kind: "performed", operation: settled, result };
}

/**
 * Close an operation whose outcome was unknown, from what the provider shows now: the resource is
 * there (`succeeded`), or it provably is not (`verified_absent`, which frees the registration for
 * another attempt).
 */
export async function resolveUnknownOperationTx(
  tx: Transaction,
  operationId: string,
  found: { resourceId: string } | null,
): Promise<OperationRow | null> {
  const [row] = await tx.update(messagingRegistrationOperations).set({
    state: found ? "succeeded" : "verified_absent",
    providerResourceId: found?.resourceId ?? null,
    failureCode: found ? null : "verified_absent",
    completedAt: sql`clock_timestamp()` as unknown as Date,
  }).where(and(
    eq(messagingRegistrationOperations.id, operationId),
    inArray(messagingRegistrationOperations.state, ["started", "outcome_unknown"]),
  )).returning();
  return row ?? null;
}
