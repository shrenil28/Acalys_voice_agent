import type { RecordingFormat } from "./recording-plan.js";

/**
 * The storage seam.
 *
 * Acalys does not upload recording bytes. A physical recorder writes them directly to a
 * destination Acalys nominates, which means the abstraction the domain needs is an OUTPUT
 * DESTINATION ALLOCATOR, not a generic file writer. Modelling it as `put(bytes)` would have
 * described a data path that does not exist.
 *
 * What crosses this boundary into the domain is deliberately inert: a logical profile name, a
 * server-generated object key, an expected content type, and an opaque reference. What does
 * NOT cross it, ever: access keys, secrets, bucket names, endpoints, signed URLs, or any
 * provider SDK structure. The infrastructure-side output resolver turns the opaque reference
 * back into whatever a specific recorder requires; the domain layer cannot leak what it
 * cannot see.
 */
export type RecordingStorageTarget = {
  /** Logical profile, e.g. `primary`. Never a bucket. Persisted and safe to show an operator. */
  readonly storageProfile: string;
  /**
   * Server-generated. The caller never supplies a path. It embeds the deterministic segment
   * identity, which is what lets reconciliation match an external operation to THIS segment
   * rather than to whatever recording happens to exist in the room.
   */
  readonly objectKey: string;
  readonly contentType: string;
  readonly format: RecordingFormat;
  /**
   * Opaque handle the infrastructure side resolves back to a physical destination. Treated by
   * the domain as an identifier and nothing else -- it is never parsed, joined, or displayed.
   */
  readonly targetRef: string;
};

export type RecordingObjectStatus = {
  readonly present: boolean;
  readonly sizeBytes?: number;
  readonly contentType?: string;
};

export interface RecordingStorage {
  /** Logical profile this implementation serves. Persisted on the artifact. */
  readonly profile: string;

  allocateSegmentTarget(input: {
    organizationId: string;
    callId: string;
    segmentId: string;
    operationKey: string;
    format: RecordingFormat;
  }): Promise<RecordingStorageTarget>;

  /**
   * Whether the object a segment was pointed at actually materialised. Finalization uses this
   * to distinguish "the recorder says it completed" from "there is a recording"; those are not
   * the same claim, and only the second one is worth showing a customer.
   */
  inspectObject(input: { targetRef: string }): Promise<RecordingObjectStatus>;

  /** Optional: only implementations that can safely delete need to offer it. */
  deleteObject?(input: { targetRef: string }): Promise<void>;
}

export const RECORDING_STORAGE = Symbol("RECORDING_STORAGE");

/**
 * Build the object key for a segment.
 *
 * Shared by every implementation so the key layout is defined once and cannot drift between
 * a test double and a production sink -- if it drifted, reconciliation would match in tests
 * and fail in production, which is the worst possible place for that difference to appear.
 *
 * Only immutable identifiers go in. Assistant, Squad and member names are deliberately absent:
 * renaming one must not change the key an in-flight recording is being written to.
 */
export function recordingObjectKey(input: {
  organizationId: string;
  callId: string;
  segmentId: string;
  format: RecordingFormat;
}): string {
  for (const [field, value] of Object.entries({
    organizationId: input.organizationId,
    callId: input.callId,
    segmentId: input.segmentId,
  })) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      throw new Error(`Recording object key component ${field} is not a safe identifier.`);
    }
  }
  return `recordings/${input.organizationId}/${input.callId}/${input.segmentId}.${input.format}`;
}

export function recordingContentType(format: RecordingFormat): string {
  switch (format) {
    case "ogg":
      return "audio/ogg";
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported recording format ${String(exhaustive)}.`);
    }
  }
}

/**
 * The production default until a real sink is configured.
 *
 * It refuses rather than degrading. Substituting a test implementation here -- so that a
 * deployment with `recordingEnabled = true` and no storage appeared to work -- would produce
 * Calls that report a recording nobody can ever retrieve. Failing at allocation keeps the
 * durable record honest: the segment never leaves `planned`, and the capability report says
 * why.
 */
export class UnavailableRecordingStorage implements RecordingStorage {
  readonly profile = "unconfigured";

  async allocateSegmentTarget(): Promise<RecordingStorageTarget> {
    throw new RecordingStorageUnavailableError();
  }

  async inspectObject(): Promise<RecordingObjectStatus> {
    throw new RecordingStorageUnavailableError();
  }
}

export class RecordingStorageUnavailableError extends Error {
  readonly code = "RECORDING_STORAGE_UNAVAILABLE";

  constructor() {
    super("No recording storage sink is configured for this deployment.");
    this.name = "RecordingStorageUnavailableError";
  }
}
