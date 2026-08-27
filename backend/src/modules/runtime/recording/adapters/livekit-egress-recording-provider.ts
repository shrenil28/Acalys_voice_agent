import { segmentIdFromOperationKey } from "../recording-identity.js";
import type {
  RecordingOperationDescriptor,
  RecordingOperationStatus,
  RuntimeRecordingProvider,
} from "../recording-provider.js";
import type { RecordingStorageTarget } from "../recording-storage.js";

/**
 * The normalised view of one Egress, as this adapter needs it.
 *
 * Deliberately narrow. The SDK's `EgressInfo` carries a protobuf oneof, bigint timestamps and
 * a status enum; translating all of that at the edge means the adapter's real logic -- which
 * recording is ours, and what state is it in -- can be driven by a plain object in tests
 * without standing up LiveKit.
 */
export type LiveKitEgressRecord = {
  readonly egressId: string;
  readonly status: "starting" | "active" | "ending" | "complete" | "failed" | "aborted" | "limit_reached";
  /** Filepaths the egress was REQUESTED with. Populated while it is still running. */
  readonly requestedFilepaths: readonly string[];
  /** Filepaths actually produced. Populated once it completes. */
  readonly resultFilepaths: readonly string[];
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly error?: string;
};

/** The seam over `EgressClient`, so the adapter can be contract-tested without the SDK. */
export interface LiveKitEgressGateway {
  startRoomCompositeAudioEgress(input: {
    roomName: string;
    fileOutput: unknown;
  }): Promise<LiveKitEgressRecord>;
  stopEgress(egressId: string): Promise<void>;
  listEgress(roomName: string): Promise<readonly LiveKitEgressRecord[]>;
}

/**
 * Turns a safe storage target into whatever the Egress SDK requires.
 *
 * This is the ONLY place credentials meet a recording. The domain layer hands over an opaque
 * `targetRef` and never learns what it resolves to, which is what keeps bucket names, access
 * keys and endpoints out of the durable rows and out of every log line that prints one.
 */
export interface LiveKitRecordingOutputResolver {
  resolveFileOutput(target: RecordingStorageTarget): { fileOutput: unknown; filepath: string };
}

/**
 * LiveKit Egress, behind the provider-neutral recording boundary.
 *
 * Note the absence of pause and resume: Egress has neither. That is not a limitation this
 * adapter works around -- it is the reason the whole model is expressed as ordered start/stop
 * segments rather than as a single recording that can be suspended.
 */
export class LiveKitEgressRecordingProvider implements RuntimeRecordingProvider {
  readonly provider = "livekit";

  constructor(
    private readonly gateway: LiveKitEgressGateway,
    private readonly outputs: LiveKitRecordingOutputResolver,
  ) {}

  async start(descriptor: RecordingOperationDescriptor): Promise<{ providerOperationId: string }> {
    if (descriptor.room.provider !== "livekit") {
      throw new Error(`LiveKit Egress cannot record a ${descriptor.room.provider} room.`);
    }
    const { fileOutput, filepath } = this.outputs.resolveFileOutput(descriptor.target);
    // The resolver must honour the server-generated object key. If it wrote somewhere else,
    // reconciliation could never match the recording back to this segment -- so this is
    // checked rather than trusted.
    if (!matchesSegment(filepath, descriptor.segmentId)) {
      throw new Error("The resolved Egress output path does not carry the segment identity.");
    }
    const record = await this.gateway.startRoomCompositeAudioEgress({
      roomName: descriptor.room.name,
      fileOutput,
    });
    if (!record.egressId) throw new Error("LiveKit Egress returned no operation identity.");
    return { providerOperationId: record.egressId };
  }

  async stop(input: { operationKey: string; providerOperationId: string }): Promise<void> {
    await this.gateway.stopEgress(input.providerOperationId);
  }

  /**
   * Answer by LOGICAL key, which is what makes crash adoption possible.
   *
   * When the provider's own id is already durable, it is authoritative and is matched first.
   * Otherwise the room is listed and matched on the segment identity carried in the object
   * key. Matching on "any egress in this room" was rejected: a concurrent or operator-started
   * recording would then be adopted as ours and later stopped as if we owned it.
   */
  async describe(input: {
    operationKey: string;
    providerOperationId?: string | null;
    room: { provider: string; name: string };
  }): Promise<RecordingOperationStatus> {
    const segmentId = segmentIdFromOperationKey(input.operationKey);
    const records = await this.gateway.listEgress(input.room.name);
    const match = input.providerOperationId
      ? records.find((record) => record.egressId === input.providerOperationId)
      : records.find((record) =>
          [...record.requestedFilepaths, ...record.resultFilepaths]
            .some((filepath) => matchesSegment(filepath, segmentId)));

    if (!match) return { state: "absent" };

    switch (match.status) {
      case "starting":
      case "active":
        return { state: "running", providerOperationId: match.egressId };
      case "ending":
        // Still running as far as anything we may do to it is concerned: a stop is already in
        // flight, so reporting `complete` here would finalize a segment whose bytes are not
        // written yet.
        return { state: "running", providerOperationId: match.egressId };
      case "complete":
        return {
          state: "complete",
          providerOperationId: match.egressId,
          ...(match.endedAtMs ? { endedAt: new Date(match.endedAtMs).toISOString() } : {}),
          ...(match.startedAtMs && match.endedAtMs && match.endedAtMs >= match.startedAtMs
            ? { durationMs: match.endedAtMs - match.startedAtMs }
            : {}),
        };
      case "failed":
      case "aborted":
      case "limit_reached":
        return {
          state: "failed",
          providerOperationId: match.egressId,
          code: `livekit_egress_${match.status}`,
          message: match.error ?? `LiveKit Egress ended as ${match.status}.`,
        };
    }
  }
}

/**
 * A path belongs to a segment when its final component is that segment's identity plus an
 * extension. Substring matching was rejected: a segment id appearing inside a directory name
 * would match a recording that is not ours.
 */
function matchesSegment(filepath: string, segmentId: string): boolean {
  if (typeof filepath !== "string" || filepath.length === 0) return false;
  const basename = filepath.slice(filepath.lastIndexOf("/") + 1);
  return basename.startsWith(`${segmentId}.`);
}
