import { describe, expect, it } from "vitest";
import {
  assertProjectIsServed,
  normalizeProjectUrl,
  servedProjectUrls,
} from "../../src/modules/runtime/livekit-project.js";

/**
 * Which LiveKit project a Call's media may live in.
 *
 * The failure these assertions exist to prevent is not an error. A room created in a project
 * no Acalys worker is registered with is a room nothing ever joins -- the Call rings forever
 * and no exception is raised anywhere. Every check here is about turning that silence into a
 * refusal the customer sees while they are still configuring.
 */

describe("reading a LiveKit project address", () => {
  it("compares projects by origin, so one server is never mistaken for two", () => {
    // A trailing slash and a path are the same server. Treating them as different strings
    // would silently un-serve a deployment that listed its own project the other way.
    expect(normalizeProjectUrl("wss://acme.livekit.cloud")).toBe("wss://acme.livekit.cloud");
    expect(normalizeProjectUrl("wss://acme.livekit.cloud/")).toBe("wss://acme.livekit.cloud");
    expect(normalizeProjectUrl("  wss://acme.livekit.cloud  ")).toBe("wss://acme.livekit.cloud");
    // A port is part of the identity: two projects on one host are two projects.
    expect(normalizeProjectUrl("ws://localhost:7880")).toBe("ws://localhost:7880");
  });

  it("refuses anything that is not a bare server address", () => {
    // Credentials, a query or a fragment in a server URL are either a mistake or an attempt to
    // smuggle something past the comparison. Either way it is not a project address.
    for (const rejected of [
      "https://acme.livekit.cloud",
      "wss://user:pass@acme.livekit.cloud",
      "wss://acme.livekit.cloud?token=abc",
      "wss://acme.livekit.cloud#fragment",
      "acme.livekit.cloud",
      "",
      "   ",
    ]) {
      expect(normalizeProjectUrl(rejected), rejected).toBe("");
    }
  });
});

describe("which projects this deployment can answer rooms in", () => {
  it("always serves its own project without it being listed twice", () => {
    const served = servedProjectUrls({
      LIVEKIT_URL: "wss://platform.livekit.cloud",
      LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: "",
    });
    expect([...served]).toEqual(["wss://platform.livekit.cloud"]);
  });

  it("adds the projects an operator has declared workers for", () => {
    const served = servedProjectUrls({
      LIVEKIT_URL: "wss://platform.livekit.cloud",
      LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: "wss://acme.livekit.cloud/, ws://localhost:7880",
    });
    expect([...served].sort()).toEqual([
      "ws://localhost:7880",
      "wss://acme.livekit.cloud",
      "wss://platform.livekit.cloud",
    ]);
  });

  it("drops an unreadable entry rather than serving something it cannot parse", () => {
    // A typo in operator configuration must not widen what is considered served. Narrowing
    // fails a Call loudly at save time; widening produces the silent ringing failure.
    const served = servedProjectUrls({
      LIVEKIT_URL: "wss://platform.livekit.cloud",
      LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: "not-a-url, https://wrong-scheme.example, ",
    });
    expect([...served]).toEqual(["wss://platform.livekit.cloud"]);
  });
});

describe("refusing a project no worker is registered with", () => {
  const served = servedProjectUrls({
    LIVEKIT_URL: "wss://platform.livekit.cloud",
    LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: "wss://acme.livekit.cloud",
  });

  it("accepts a declared project, however it is written", () => {
    expect(() => assertProjectIsServed("wss://acme.livekit.cloud/", served)).not.toThrow();
    expect(() => assertProjectIsServed("  wss://acme.livekit.cloud  ", served)).not.toThrow();
  });

  it("refuses a project this deployment runs no worker for", () => {
    expect(() => assertProjectIsServed("wss://stranger.livekit.cloud", served))
      .toThrowError(/never be answered/i);
  });

  it("separates an unreadable address from an unserved one", () => {
    // Different problems with different fixes: one is a malformed value, the other is a
    // correctly-formed project this deployment cannot reach. Reporting both the same way
    // would send a customer to check their typing when the address was fine.
    let invalid: unknown;
    try { assertProjectIsServed("not-a-url", served); } catch (error) { invalid = error; }
    expect(invalid).toMatchObject({ code: "LIVEKIT_PROJECT_URL_INVALID" });

    let unserved: unknown;
    try { assertProjectIsServed("wss://stranger.livekit.cloud", served); } catch (error) { unserved = error; }
    expect(unserved).toMatchObject({ code: "LIVEKIT_PROJECT_NOT_SERVED" });
  });

  it("never tells a customer which other projects this deployment serves", () => {
    // The served list is operator configuration. Echoing it back would disclose which other
    // deployments and customers exist to anyone who can submit a wrong URL.
    let thrown: any;
    try { assertProjectIsServed("wss://stranger.livekit.cloud", served); } catch (error) { thrown = error; }
    const rendered = `${thrown.message} ${JSON.stringify(thrown.details ?? {})}`;
    expect(rendered).not.toContain("platform.livekit.cloud");
    expect(rendered).not.toContain("acme.livekit.cloud");
    // Only the address the customer themselves submitted comes back.
    expect(thrown.details).toMatchObject({ url: "wss://stranger.livekit.cloud" });
  });
});
