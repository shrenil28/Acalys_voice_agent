import { ApiError } from "../../../common/errors/api-error.js";
import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";
import type {
  CompleteHandoffStructureInput,
  PrepareHandoffStructureInput,
} from "./context-snapshot.service.js";

/**
 * Where structural handoff truth goes, as a seam rather than a service.
 *
 * Declared here for the same reason `RuntimeMessageSink` is declared away from
 * `TranscriptCaptureService`: `RuntimeSession` must stay constructible without a database, and
 * a session that depended on the Nest provider could not be unit tested at all. The input types
 * are imported from the service so the two cannot drift into disagreeing about what a prepare
 * carries.
 */
export type RuntimeContextHistorySink = {
  prepare(input: PrepareHandoffStructureInput): Promise<{ boundaryId: string } | null>;
  complete(input: CompleteHandoffStructureInput): Promise<void>;
};

/** Re-exported so a caller wiring the seam does not have to reach into the fence itself. */
export type { RuntimeExecutionAuthority };

/**
 * The codes `ContextSnapshotService` raises when the caller does not own the Call.
 *
 * `RUNTIME_EXECUTION_LEASE_STALE` is the live fence in `authorize()`; the same code also covers
 * a session row that names a different execution. `HANDOFF_BOUNDARY_EXECUTION_STALE` is
 * `complete()` refusing a successor attempt that never performed the transfer.
 * `RUNTIME_SESSION_NOT_FOUND` is `authorize()` failing to find the row it fences against at
 * all -- ownership unproven, which is not the same as ownership held.
 */
const OWNERSHIP_FAILURE_CODES: ReadonlySet<string> = new Set([
  "RUNTIME_EXECUTION_LEASE_STALE",
  "HANDOFF_BOUNDARY_EXECUTION_STALE",
  "RUNTIME_SESSION_NOT_FOUND",
]);

/**
 * `VALIDATION_ERROR` is raised for two unrelated reasons, so the code alone cannot classify it.
 *
 * These three detail keys are the authority checks -- the recorded attempt disagreeing with the
 * authority's (`executionAttempt`), and the two shape checks the fence runs before it trusts a
 * token (`executionAuthority`, `executionOwner`). A projection that names one message twice is
 * also a `VALIDATION_ERROR` and is deliberately NOT here: it is a caller bug in the artifact
 * path, and dropping a live caller over it would be the wrong trade.
 */
const OWNERSHIP_FAILURE_DETAIL_KEYS: readonly string[] = [
  "executionAttempt",
  "executionAuthority",
  "executionOwner",
];

/**
 * Whether a structural-persistence failure means this worker no longer owns the Call.
 *
 * The two failure classes have opposite policies and must never be conflated. An artifact write
 * that fails is best-effort: a live conversation outranks its artifact, so the caller is
 * transferred anyway and the record degrades. A FENCE failure is the opposite -- it says this
 * execution has lost the Call, and a worker without a lease must not go on mutating a live
 * session. Swallowing it would let a lease-less worker keep driving a conversation another
 * worker already owns, which is exactly what the fence exists to prevent.
 *
 * Classified by code (and, for validation, by which check produced it) in one place, so the
 * decision is auditable rather than spread across comparisons at each call site.
 */
export function isExecutionOwnershipFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (OWNERSHIP_FAILURE_CODES.has(error.code)) return true;
  return error.code === "VALIDATION_ERROR"
    && OWNERSHIP_FAILURE_DETAIL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(error.details, key));
}
