import type { RecordingFormat } from "./recording-plan.js";
import type { RecordingStorageTarget } from "./recording-storage.js";

/**
 * The provider-neutral recording boundary.
 *
 * Note what is NOT here: `pause` and `resume`. Physical recorders expose start and stop, so a
 * paused recording is represented as one segment stopped and the next started. Offering a
 * pause the boundary cannot honour would push a lie down to every adapter.
 */
export type RecordingOperationDescriptor = {
  readonly operationKey: string;
  readonly orgId: string;
  readonly callId: string;
  readonly artifactId: string;
  readonly segmentId: string;
  readonly sequence: number;
  readonly room: { readonly provider: string; readonly name: string };
  readonly format: RecordingFormat;
  readonly target: RecordingStorageTarget;
};

/**
 * The OBSERVED side of the desired/observed/durable invariant: what the provider says is true
 * right now, which is not necessarily what Acalys durably believes.
 */
export type RecordingOperationStatus =
  | { readonly state: "absent" }
  | { readonly state: "running"; readonly providerOperationId: string }
  | {
      readonly state: "complete";
      readonly providerOperationId: string;
      readonly endedAt?: string;
      readonly durationMs?: number;
    }
  | {
      readonly state: "failed";
      readonly providerOperationId?: string;
      readonly code: string;
      readonly message: string;
    };

export interface RuntimeRecordingProvider {
  /** Stable, lowercase provider slug persisted on each segment. */
  readonly provider: string;

  start(descriptor: RecordingOperationDescriptor): Promise<{ providerOperationId: string }>;

  /**
   * Stop is addressed by provider identity, which is why no state that could need a stop is
   * allowed to exist without one.
   */
  stop(input: { operationKey: string; providerOperationId: string }): Promise<void>;

  /**
   * Look an operation up by its LOGICAL key.
   *
   * This is the method that makes crash recovery possible. After a process dies between
   * "provider created the recording" and "Acalys persisted its id", the only thing the
   * restarted worker still has is the deterministic key -- so the boundary must be able to
   * answer "does the operation named X exist?" without being told the provider's own id.
   *
   * Matching on the logical key rather than on "any recording in this room" is deliberate: a
   * concurrent or foreign recording must never be adopted as ours.
   */
  describe(input: {
    operationKey: string;
    providerOperationId?: string | null;
    room: { provider: string; name: string };
  }): Promise<RecordingOperationStatus>;
}

export const RUNTIME_RECORDING_PROVIDER = Symbol("RUNTIME_RECORDING_PROVIDER");

/**
 * The production default until a recorder is wired to a real storage sink.
 *
 * Registered instead of, never alongside, a working implementation. A deployment that cannot
 * record must fail loudly at the boundary rather than quietly recording nothing.
 */
export class UnavailableRecordingProvider implements RuntimeRecordingProvider {
  readonly provider = "unavailable";

  async start(): Promise<{ providerOperationId: string }> {
    throw new RecordingProviderUnavailableError();
  }

  async stop(): Promise<void> {
    throw new RecordingProviderUnavailableError();
  }

  /**
   * Answering `absent` would assert knowledge this deployment does not have, and the
   * reconciler would act on it by starting a recording. Refusing keeps the segment where it
   * belongs: open, unresolved, and visibly blocked.
   */
  async describe(): Promise<RecordingOperationStatus> {
    throw new RecordingProviderUnavailableError();
  }
}

export class RecordingProviderUnavailableError extends Error {
  readonly code = "RECORDING_PROVIDER_UNAVAILABLE";

  constructor() {
    super("No recording provider is configured for this deployment.");
    this.name = "RecordingProviderUnavailableError";
  }
}
