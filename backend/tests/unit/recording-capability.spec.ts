import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runtimeCapabilityReport } from "../../src/modules/runtime/recording/recording-capability.js";
import {
  RecordingProviderUnavailableError,
  UnavailableRecordingProvider,
} from "../../src/modules/runtime/recording/recording-provider.js";
import {
  RecordingStorageUnavailableError,
  UnavailableRecordingStorage,
} from "../../src/modules/runtime/recording/recording-storage.js";
import type { AppEnv } from "../../src/config/env.js";

function config(overrides: Partial<AppEnv> = {}): AppEnv {
  return { RUNTIME_REALTIME_PROVIDER: "livekit", ...overrides } as AppEnv;
}

describe("runtime recording capability", () => {
  it("says recording is implemented and NOT operational at the same time", () => {
    const report = runtimeCapabilityReport(config());

    // Both are true, and reporting only one of them would mislead. The lifecycle is built; a
    // deployment still cannot produce a recording, because there is no storage sink.
    expect(report.recordingRuntime).toBe("implemented");
    expect(report.recordingStorage).toBe("unavailable");
    expect(report.recordingEgress).toBe("unavailable");
    expect(report.recordingOperational).toBe(false);
    expect(report.blockers).toContain("recording_storage_not_implemented");
  });

  it("never reports egress as available while storage is not", () => {
    // Egress writes to a destination Acalys nominates; without one there is no such thing as
    // a startable Egress, so this can never be true ahead of storage.
    for (const realtime of ["livekit", "disabled"] as const) {
      const report = runtimeCapabilityReport(config({ RUNTIME_REALTIME_PROVIDER: realtime }));
      expect(report.recordingEgress).toBe("unavailable");
      expect(report.recordingOperational).toBe(false);
    }
  });

  it("reports the realtime transport separately from recording", () => {
    expect(runtimeCapabilityReport(config()).realtime).toBe("available");
    expect(runtimeCapabilityReport(config({ RUNTIME_REALTIME_PROVIDER: "disabled" })).realtime).toBe("unavailable");
    expect(runtimeCapabilityReport(config({ RUNTIME_REALTIME_PROVIDER: "disabled" })).blockers)
      .toContain("realtime_provider_not_configured");
  });

  it("reports outbound phone dialing as unavailable whatever the configuration, and names the blocker", () => {
    // No transport in this build creates an outbound SIP participant, so no setting can make dialing work
    // (production readiness R4). Saying so here is what keeps "outbound calls are implemented" from being read
    // as "outbound calls work".
    for (const realtime of ["livekit", "disabled"] as const) {
      const report = runtimeCapabilityReport(config({ RUNTIME_REALTIME_PROVIDER: realtime }));
      expect(report.outboundPhone).toBe("unavailable");
      expect(report.blockers).toContain("outbound_phone_transport_not_implemented");
    }
  });

  it("carries no configuration values, endpoints or secrets", () => {
    // The endpoint serving this is unauthenticated, so the report must be capability names and
    // blocker codes only.
    const serialized = JSON.stringify(runtimeCapabilityReport(config()));
    for (const leak of ["http", "wss", "://", "KEY", "SECRET", "password"]) {
      expect(serialized).not.toContain(leak);
    }
  });
});

describe("unavailable recording implementations", () => {
  it("refuse rather than degrading into something that records nothing", async () => {
    const storage = new UnavailableRecordingStorage();
    await expect(storage.allocateSegmentTarget()).rejects.toBeInstanceOf(RecordingStorageUnavailableError);
    await expect(storage.inspectObject()).rejects.toBeInstanceOf(RecordingStorageUnavailableError);

    const provider = new UnavailableRecordingProvider();
    await expect(provider.start()).rejects.toBeInstanceOf(RecordingProviderUnavailableError);
    await expect(provider.stop()).rejects.toBeInstanceOf(RecordingProviderUnavailableError);
  });

  it("refuses to answer `absent`, which the reconciler would act on", async () => {
    // Answering `absent` would assert knowledge this deployment does not have, and the
    // coordinator would respond by trying to start a recording. Throwing leaves the segment
    // open and visibly blocked, which is the truth.
    await expect(new UnavailableRecordingProvider().describe())
      .rejects.toBeInstanceOf(RecordingProviderUnavailableError);
  });
});

describe("production composition", () => {
  const runtimeModule = readFileSync(
    fileURLToPath(new URL("../../src/modules/runtime/runtime.module.ts", import.meta.url)),
    "utf8",
  );

  it("never registers a test recording implementation in the container", () => {
    // The failure this prevents: a deployment with recording enabled and no sink quietly
    // falling back to a test double, reporting recordings nobody could ever retrieve.
    expect(runtimeModule).toContain("UnavailableRecordingStorage");
    expect(runtimeModule).toContain("UnavailableRecordingProvider");
    expect(runtimeModule).not.toMatch(/Deterministic\w*Recording/);
    expect(runtimeModule).not.toMatch(/from "\.\.\/\.\.\/\.\.\/tests/);
  });
});
