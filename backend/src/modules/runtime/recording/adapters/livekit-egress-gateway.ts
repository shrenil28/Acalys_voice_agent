import { EgressClient } from "livekit-server-sdk";
import { EgressStatus, type EgressInfo } from "@livekit/protocol";
import type { LiveKitEgressGateway, LiveKitEgressRecord } from "./livekit-egress-recording-provider.js";

/**
 * The thin translation between `EgressClient` and the narrow shape the provider works with.
 *
 * Everything awkward about the SDK stops here: the protobuf oneof that carries the requested
 * output paths, bigint epoch timestamps, and a numeric status enum. Keeping the translation in
 * one small class is what lets the provider's real decisions be tested against plain objects.
 */
export class LiveKitEgressGatewayAdapter implements LiveKitEgressGateway {
  private readonly client: EgressClient;

  constructor(config: { LIVEKIT_URL: string; LIVEKIT_API_KEY: string; LIVEKIT_API_SECRET: string }) {
    // The Egress API is HTTP; the configured URL is a WebSocket endpoint for the media path.
    const host = config.LIVEKIT_URL.replace(/^ws/, "http");
    this.client = new EgressClient(host, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
  }

  async startRoomCompositeAudioEgress(input: { roomName: string; fileOutput: unknown }): Promise<LiveKitEgressRecord> {
    const info = await this.client.startRoomCompositeEgress(
      input.roomName,
      input.fileOutput as never,
      { audioOnly: true },
    );
    return toRecord(info);
  }

  async stopEgress(egressId: string): Promise<void> {
    await this.client.stopEgress(egressId);
  }

  async listEgress(roomName: string): Promise<readonly LiveKitEgressRecord[]> {
    const infos = await this.client.listEgress({ roomName });
    return infos.map(toRecord);
  }
}

function toRecord(info: EgressInfo): LiveKitEgressRecord {
  return {
    egressId: info.egressId,
    status: toStatus(info.status),
    requestedFilepaths: requestedFilepaths(info),
    resultFilepaths: info.fileResults?.map((file) => file.filename).filter(isNonEmpty) ?? [],
    ...(info.startedAt ? { startedAtMs: Number(info.startedAt / 1_000_000n) } : {}),
    ...(info.endedAt ? { endedAtMs: Number(info.endedAt / 1_000_000n) } : {}),
    ...(info.error ? { error: info.error } : {}),
  };
}

/**
 * The output paths an egress was STARTED with, read back from its own request.
 *
 * This is what makes a still-running recording identifiable: `fileResults` is empty until the
 * egress completes, so without the requested path there would be no way to recognise our own
 * in-flight recording after a crash.
 */
function requestedFilepaths(info: EgressInfo): string[] {
  const request = info.request;
  if (!request || request.case === undefined) return [];
  const value = request.value as { fileOutputs?: Array<{ filepath?: string }>; file?: { filepath?: string } };
  const paths = [
    ...(value.fileOutputs ?? []).map((output) => output.filepath),
    value.file?.filepath,
  ];
  return paths.filter(isNonEmpty);
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * An unrecognised status maps to `failed`, never to `complete`.
 *
 * A future SDK could add a status this build has never seen. Treating the unknown as success
 * would finalize a segment whose recording may not exist; treating it as failure is
 * recoverable and visible.
 */
function toStatus(status: EgressStatus): LiveKitEgressRecord["status"] {
  switch (status) {
    case EgressStatus.EGRESS_STARTING: return "starting";
    case EgressStatus.EGRESS_ACTIVE: return "active";
    case EgressStatus.EGRESS_ENDING: return "ending";
    case EgressStatus.EGRESS_COMPLETE: return "complete";
    case EgressStatus.EGRESS_ABORTED: return "aborted";
    case EgressStatus.EGRESS_LIMIT_REACHED: return "limit_reached";
    case EgressStatus.EGRESS_FAILED:
    default:
      return "failed";
  }
}
