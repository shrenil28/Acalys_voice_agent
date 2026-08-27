import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenVerifier } from "livekit-server-sdk";
import { env } from "../../src/config/env.js";
import { LiveKitRoomAdapter } from "../../src/modules/runtime/adapters/livekit-room-adapter.js";

const apiKey = "test-livekit-key";
const apiSecret = "test-livekit-secret-at-least-sixteen";

function adapter() {
  return new LiveKitRoomAdapter({
    ...env(),
    RUNTIME_REALTIME_PROVIDER: "livekit",
    LIVEKIT_URL: "wss://rooms.example.test",
    LIVEKIT_API_KEY: apiKey,
    LIVEKIT_API_SECRET: apiSecret,
    LIVEKIT_PARTICIPANT_TOKEN_TTL_SECONDS: 120,
    LIVEKIT_ROOM_EMPTY_TIMEOUT_SECONDS: 300,
    LIVEKIT_ROOM_DEPARTURE_TIMEOUT_SECONDS: 60,
    LIVEKIT_REQUEST_TIMEOUT_SECONDS: 2,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("LiveKitRoomAdapter", () => {
  it("mints a short-lived room-bound microphone-only participant credential", async () => {
    const rooms = adapter();
    const before = Date.now();
    const minted = await rooms.mintParticipant({
      roomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a",
      identity: "web_stable_identity",
      name: "Web caller",
      metadata: JSON.stringify({ sessionId: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a" }),
    });
    const claims = await new TokenVerifier(apiKey, apiSecret).verify(minted.participantToken) as any;
    expect(claims.sub).toBe("web_stable_identity");
    expect(claims.video).toMatchObject({
      room: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a",
      roomJoin: true,
      canPublish: true,
      canPublishSources: ["microphone"],
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      roomAdmin: false,
      roomCreate: false,
      roomList: false,
      roomRecord: false,
    });
    expect(minted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 119_000);
    expect(minted.expiresAt.getTime()).toBeLessThanOrEqual(before + 121_000);
  });

  it("does not create a room when provider truth already contains the opaque room identity", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, _init) => new Response(JSON.stringify({
      rooms: [{ sid: "RM_test", name: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata: "{}", emptyTimeout: 300, departureTimeout: 60, maxParticipants: 2 }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await adapter().ensureRoom({ roomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata: "{}" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]![0])).toContain("ListRooms");
  });

  it("fails closed when an existing opaque room has incompatible metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      rooms: [{ sid: "RM_stale", name: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata: "{\"sessionId\":\"other\"}", maxParticipants: 2 }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(adapter().ensureRoom({ roomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata: "{}" }))
      .rejects.toThrow("incompatible immutable runtime metadata");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reuses the exact named agent dispatch instead of creating duplicate execution", async () => {
    const metadata = JSON.stringify({ sessionId: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a" });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      agentDispatches: [{ id: "AD_existing", agentName: "acalys-web-runtime", room: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(adapter().ensureAgentDispatch({
      roomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", agentName: "acalys-web-runtime", metadata,
    })).resolves.toEqual({ dispatchId: "AD_existing" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]![0])).toContain("ListDispatch");
  });

  it("reconciles an ambiguous agent-dispatch response from provider truth", async () => {
    const metadata = JSON.stringify({ sessionId: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a" });
    let listCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("ListDispatch")) {
        listCalls += 1;
        return new Response(JSON.stringify({ agentDispatches: listCalls === 1 ? [] : [
          { id: "AD_reconciled", agentName: "acalys-web-runtime", room: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", metadata },
        ] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "response lost" }), { status: 503, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(adapter().ensureAgentDispatch({
      roomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a", agentName: "acalys-web-runtime", metadata,
    })).resolves.toEqual({ dispatchId: "AD_reconciled" });
    expect(listCalls).toBe(2);
  });
});
