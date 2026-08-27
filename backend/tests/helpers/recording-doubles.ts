import type {
  RecordingOperationDescriptor,
  RecordingOperationStatus,
  RuntimeRecordingProvider,
} from "../../src/modules/runtime/recording/recording-provider.js";
import type { RecordingFormat } from "../../src/modules/runtime/recording/recording-plan.js";
import {
  recordingContentType,
  recordingObjectKey,
  type RecordingObjectStatus,
  type RecordingStorage,
  type RecordingStorageTarget,
} from "../../src/modules/runtime/recording/recording-storage.js";

/**
 * A deterministic storage sink for tests.
 *
 * It allocates synthetic targets through the SAME key builder production would use, so a test
 * that passes here cannot pass because the object key layout differed from the real one -- the
 * layout is what reconciliation matches on, so a divergence there would be invisible until
 * production.
 *
 * Deliberately not registered in any module. It is composed explicitly by tests, because a
 * deployment that silently fell back to this would report recordings that do not exist.
 */
export class DeterministicRecordingStorage implements RecordingStorage {
  readonly profile = "deterministic";
  readonly allocations: RecordingStorageTarget[] = [];
  private readonly objects = new Map<string, { sizeBytes: number; contentType: string }>();
  failNextAllocation: Error | null = null;
  /** A deployment with no sink at all: every allocation fails, not just the next one. */
  failAllAllocations: Error | null = null;

  async allocateSegmentTarget(input: {
    organizationId: string;
    callId: string;
    segmentId: string;
    operationKey: string;
    format: RecordingFormat;
  }): Promise<RecordingStorageTarget> {
    if (this.failAllAllocations) throw this.failAllAllocations;
    if (this.failNextAllocation) {
      const error = this.failNextAllocation;
      this.failNextAllocation = null;
      throw error;
    }
    const objectKey = recordingObjectKey({
      organizationId: input.organizationId,
      callId: input.callId,
      segmentId: input.segmentId,
      format: input.format,
    });
    const target: RecordingStorageTarget = {
      storageProfile: this.profile,
      objectKey,
      contentType: recordingContentType(input.format),
      format: input.format,
      // Opaque to the domain by contract. The shape is irrelevant to everything above the seam.
      targetRef: `deterministic:${objectKey}`,
    };
    this.allocations.push(target);
    return target;
  }

  async inspectObject(input: { targetRef: string }): Promise<RecordingObjectStatus> {
    const stored = this.objects.get(input.targetRef);
    return stored ? { present: true, ...stored } : { present: false };
  }

  /** Test affordance: pretend the recorder finished writing bytes to this target. */
  materialise(targetRef: string, sizeBytes = 1024): void {
    this.objects.set(targetRef, { sizeBytes, contentType: "audio/ogg" });
  }
}

type ExternalOperation = {
  operationKey: string;
  providerOperationId: string;
  roomName: string;
  objectKey: string;
  status: "running" | "complete" | "failed";
  startedAtMs: number;
  endedAtMs?: number;
  error?: string;
};

/**
 * A deterministic recorder that keeps its OWN external world.
 *
 * This is the point of the double. The external operations live in a map that Acalys' database
 * knows nothing about, so the three states the coordinator reconciles -- desired, observed,
 * durable -- can genuinely disagree. A fake that derived its answers from the database could
 * never disagree with it, and every reconciliation test written against such a fake would be
 * vacuous.
 *
 * It sits behind the same `RuntimeRecordingProvider` boundary as LiveKit; there is no shortcut
 * into the coordinator.
 */
export class DeterministicRecordingProvider implements RuntimeRecordingProvider {
  readonly provider = "deterministic";
  /** The external world, independent of any Acalys row. */
  readonly external = new Map<string, ExternalOperation>();
  readonly startCalls: RecordingOperationDescriptor[] = [];
  readonly stopCalls: Array<{ operationKey: string; providerOperationId: string }> = [];
  readonly describeCalls: string[] = [];

  /**
   * Create the external operation and THEN throw, reproducing the real crash window: the
   * provider took the request, and Acalys never learned its identity.
   */
  crashAfterStart = false;
  /** Throw without creating anything: the request genuinely never landed. */
  failStartBeforeEffect: Error | null = null;
  /** Accept the stop externally and then throw, so the caller cannot know it worked. */
  crashAfterStop = false;
  failStopBeforeEffect: Error | null = null;
  failDescribe: Error | null = null;
  /** Forget an operation entirely, as a provider with a short retention would. */
  vanishOnDescribe = false;

  private counter = 0;

  async start(descriptor: RecordingOperationDescriptor): Promise<{ providerOperationId: string }> {
    this.startCalls.push(descriptor);
    if (this.failStartBeforeEffect) {
      const error = this.failStartBeforeEffect;
      this.failStartBeforeEffect = null;
      throw error;
    }
    this.counter += 1;
    const providerOperationId = `EG_${this.counter}`;
    this.external.set(descriptor.operationKey, {
      operationKey: descriptor.operationKey,
      providerOperationId,
      roomName: descriptor.room.name,
      objectKey: descriptor.target.objectKey,
      status: "running",
      startedAtMs: 1_700_000_000_000 + this.counter * 1_000,
    });
    if (this.crashAfterStart) {
      this.crashAfterStart = false;
      throw new Error("The recorder accepted the request but the response was lost.");
    }
    return { providerOperationId };
  }

  async stop(input: { operationKey: string; providerOperationId: string }): Promise<void> {
    this.stopCalls.push(input);
    if (this.failStopBeforeEffect) {
      const error = this.failStopBeforeEffect;
      this.failStopBeforeEffect = null;
      throw error;
    }
    const operation = this.external.get(input.operationKey);
    if (operation && operation.status === "running") {
      // Addressed by provider identity, exactly as a real recorder is. A stop naming a
      // different operation must not be able to end this one.
      if (operation.providerOperationId !== input.providerOperationId) {
        throw new Error("The stop named an operation identity this recorder does not have.");
      }
      operation.status = "complete";
      operation.endedAtMs = operation.startedAtMs + 5_000;
    }
    if (this.crashAfterStop) {
      this.crashAfterStop = false;
      throw new Error("The recorder accepted the stop but the response was lost.");
    }
  }

  async describe(input: {
    operationKey: string;
    providerOperationId?: string | null;
    room: { provider: string; name: string };
  }): Promise<RecordingOperationStatus> {
    this.describeCalls.push(input.operationKey);
    if (this.failDescribe) {
      const error = this.failDescribe;
      this.failDescribe = null;
      throw error;
    }
    if (this.vanishOnDescribe) {
      this.vanishOnDescribe = false;
      this.external.delete(input.operationKey);
    }
    const operation = this.external.get(input.operationKey);
    // Answered by LOGICAL key, and scoped to the room, so a recording belonging to another
    // room can never be adopted as this segment's.
    if (!operation || operation.roomName !== input.room.name) return { state: "absent" };
    switch (operation.status) {
      case "running":
        return { state: "running", providerOperationId: operation.providerOperationId };
      case "complete":
        return {
          state: "complete",
          providerOperationId: operation.providerOperationId,
          ...(operation.endedAtMs ? { endedAt: new Date(operation.endedAtMs).toISOString() } : {}),
          ...(operation.endedAtMs ? { durationMs: operation.endedAtMs - operation.startedAtMs } : {}),
        };
      case "failed":
        return {
          state: "failed",
          providerOperationId: operation.providerOperationId,
          code: "deterministic_failure",
          message: operation.error ?? "The recorder failed.",
        };
    }
  }

  /** How many external recordings exist. The duplicate-recording assertion reads this. */
  operationCount(): number {
    return this.external.size;
  }

  failExternally(operationKey: string, message = "The recorder failed."): void {
    const operation = this.external.get(operationKey);
    if (!operation) throw new Error("No such external operation.");
    operation.status = "failed";
    operation.error = message;
  }
}
