import { describe, expect, it } from "vitest";
import {
  LiveKitEgressRecordingProvider,
  type LiveKitEgressGateway,
  type LiveKitEgressRecord,
  type LiveKitRecordingOutputResolver,
} from "../../src/modules/runtime/recording/adapters/livekit-egress-recording-provider.js";
import {
  deriveCallArtifactId,
  deriveRecordingOperationKey,
  deriveRecordingSegmentId,
} from "../../src/modules/runtime/recording/recording-identity.js";
import { recordingObjectKey } from "../../src/modules/runtime/recording/recording-storage.js";
import type { RecordingStorageTarget } from "../../src/modules/runtime/recording/recording-storage.js";

/**
 * The LiveKit adapter's contract, driven through a fake Egress gateway.
 *
 * This proves the adapter's real decisions -- which recording is ours, what state it is in,
 * and that credentials never reach the domain. It is explicitly NOT proof that LiveKit Egress
 * records anything: no production storage sink exists, so live Egress stays UNVERIFIED.
 */

const ORG = "org_01hzy3y5qw7kc7m0vp8eyz2g2a";
const CALL = "call_01hzy3y5qw7kc7m0vp8eyz2g2b";
const ARTIFACT = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
const SEGMENT = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId: ARTIFACT, sequence: 1 });
const OPERATION_KEY = deriveRecordingOperationKey(SEGMENT);
const OBJECT_KEY = recordingObjectKey({ organizationId: ORG, callId: CALL, segmentId: SEGMENT, format: "ogg" });
const ROOM = { provider: "livekit", name: "rts_01hzy3y5qw7kc7m0vp8eyz2g2c" };

function target(objectKey = OBJECT_KEY): RecordingStorageTarget {
  return {
    storageProfile: "test",
    objectKey,
    contentType: "audio/ogg",
    format: "ogg",
    targetRef: `test:${objectKey}`,
  };
}

function descriptor(storageTarget = target()) {
  return {
    operationKey: OPERATION_KEY,
    orgId: ORG,
    callId: CALL,
    artifactId: ARTIFACT,
    segmentId: SEGMENT,
    sequence: 1,
    room: ROOM,
    format: "ogg" as const,
    target: storageTarget,
  };
}

class FakeGateway implements LiveKitEgressGateway {
  readonly starts: Array<{ roomName: string; fileOutput: unknown }> = [];
  readonly stops: string[] = [];
  records: LiveKitEgressRecord[] = [];
  nextEgressId = "EG_live_1";

  async startRoomCompositeAudioEgress(input: { roomName: string; fileOutput: unknown }) {
    this.starts.push(input);
    return {
      egressId: this.nextEgressId,
      status: "starting" as const,
      requestedFilepaths: [(input.fileOutput as { filepath: string }).filepath],
      resultFilepaths: [],
    };
  }
  async stopEgress(egressId: string) { this.stops.push(egressId); }
  async listEgress(_roomName: string) { return this.records; }
}

/**
 * A resolver standing in for the infrastructure-side bridge. It receives only the safe target
 * and is the sole place a physical destination is known.
 */
const resolver: LiveKitRecordingOutputResolver = {
  resolveFileOutput: (storageTarget) => ({
    fileOutput: { filepath: storageTarget.objectKey, s3: { accessKey: "AKIA_SECRET", bucket: "private" } },
    filepath: storageTarget.objectKey,
  }),
};

function record(overrides: Partial<LiveKitEgressRecord>): LiveKitEgressRecord {
  return {
    egressId: "EG_live_1",
    status: "active",
    requestedFilepaths: [OBJECT_KEY],
    resultFilepaths: [],
    ...overrides,
  };
}

describe("LiveKit Egress recording provider", () => {
  it("starts an audio egress at the server-generated object key and returns its identity", async () => {
    const gateway = new FakeGateway();
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    const started = await provider.start(descriptor());

    expect(started.providerOperationId).toBe("EG_live_1");
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.starts[0]!.roomName).toBe(ROOM.name);
    expect((gateway.starts[0]!.fileOutput as any).filepath).toBe(OBJECT_KEY);
  });

  it("refuses to start when the resolver would write somewhere the segment cannot be found", async () => {
    const gateway = new FakeGateway();
    const wandering: LiveKitRecordingOutputResolver = {
      resolveFileOutput: () => ({ fileOutput: { filepath: "recordings/somewhere-else.ogg" }, filepath: "recordings/somewhere-else.ogg" }),
    };
    const provider = new LiveKitEgressRecordingProvider(gateway, wandering);

    // A recording written outside its own key could never be matched back to this segment, so
    // reconciliation would either lose it or adopt something else. Refuse rather than start.
    await expect(provider.start(descriptor())).rejects.toThrow(/does not carry the segment identity/);
    expect(gateway.starts).toHaveLength(0);
  });

  it("refuses a room that is not a LiveKit room", async () => {
    const provider = new LiveKitEgressRecordingProvider(new FakeGateway(), resolver);
    await expect(provider.start({ ...descriptor(), room: { provider: "other", name: "x" } }))
      .rejects.toThrow(/cannot record a other room/);
  });

  it("finds a running recording by its logical key before any provider id is durable", async () => {
    const gateway = new FakeGateway();
    gateway.records = [record({ status: "active" })];
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    // This is the adoption path: after a crash, the key is all that survives.
    await expect(provider.describe({ operationKey: OPERATION_KEY, room: ROOM }))
      .resolves.toEqual({ state: "running", providerOperationId: "EG_live_1" });
  });

  it("never adopts a recording that belongs to something else in the same room", async () => {
    const gateway = new FakeGateway();
    const other = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId: ARTIFACT, sequence: 2 });
    gateway.records = [
      // An operator-started or concurrent egress, plus one whose directory merely contains our
      // identity. Matching on containment rather than on the final path component would adopt
      // either of them.
      record({ egressId: "EG_foreign", requestedFilepaths: ["recordings/manual-capture.ogg"] }),
      record({ egressId: "EG_sibling", requestedFilepaths: [`recordings/${ORG}/${CALL}/${other}.ogg`] }),
      record({ egressId: "EG_nested", requestedFilepaths: [`recordings/${SEGMENT}/other.ogg`] }),
    ];
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    await expect(provider.describe({ operationKey: OPERATION_KEY, room: ROOM }))
      .resolves.toEqual({ state: "absent" });
  });

  it("prefers the durable provider identity over key matching once it exists", async () => {
    const gateway = new FakeGateway();
    gateway.records = [
      record({ egressId: "EG_ours", requestedFilepaths: [] }),
      record({ egressId: "EG_lookalike", requestedFilepaths: [OBJECT_KEY] }),
    ];
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    await expect(provider.describe({ operationKey: OPERATION_KEY, providerOperationId: "EG_ours", room: ROOM }))
      .resolves.toMatchObject({ providerOperationId: "EG_ours" });
  });

  it("reports a completed recording with the duration the provider observed", async () => {
    const gateway = new FakeGateway();
    gateway.records = [record({
      status: "complete",
      resultFilepaths: [OBJECT_KEY],
      startedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_012_000,
    })];
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    await expect(provider.describe({ operationKey: OPERATION_KEY, room: ROOM })).resolves.toEqual({
      state: "complete",
      providerOperationId: "EG_live_1",
      endedAt: new Date(1_700_000_012_000).toISOString(),
      durationMs: 12_000,
    });
  });

  it("treats an ending egress as still running rather than complete", async () => {
    const gateway = new FakeGateway();
    gateway.records = [record({ status: "ending" })];
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);

    // Finalizing here would claim a recording exists while its bytes are still being written.
    await expect(provider.describe({ operationKey: OPERATION_KEY, room: ROOM }))
      .resolves.toMatchObject({ state: "running" });
  });

  it("reports every unsuccessful terminal status as a failure, never as a completion", async () => {
    for (const status of ["failed", "aborted", "limit_reached"] as const) {
      const gateway = new FakeGateway();
      gateway.records = [record({ status, error: "upstream said no" })];
      const provider = new LiveKitEgressRecordingProvider(gateway, resolver);
      await expect(provider.describe({ operationKey: OPERATION_KEY, room: ROOM })).resolves.toMatchObject({
        state: "failed",
        code: `livekit_egress_${status}`,
      });
    }
  });

  it("stops by provider identity", async () => {
    const gateway = new FakeGateway();
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);
    await provider.stop({ operationKey: OPERATION_KEY, providerOperationId: "EG_live_1" });
    expect(gateway.stops).toEqual(["EG_live_1"]);
  });

  it("keeps storage credentials on the infrastructure side of the boundary", async () => {
    const gateway = new FakeGateway();
    const provider = new LiveKitEgressRecordingProvider(gateway, resolver);
    const started = await provider.start(descriptor());
    const observed = await provider.describe({ operationKey: OPERATION_KEY, room: ROOM });

    // The resolver's output carries a secret; nothing the adapter RETURNS may. Everything the
    // domain persists comes from these values, so this is what keeps secrets out of the rows.
    expect(JSON.stringify({ started, observed })).not.toContain("AKIA_SECRET");
    expect(JSON.stringify({ started, observed })).not.toContain("private");
  });
});
