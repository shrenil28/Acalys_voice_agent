import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";
import { LiveKitWebCallTransportProvider } from "../../src/modules/runtime/livekit-web-call-transport.provider.js";

/*
 * Production readiness R4 (owner decision, 15 September 2026): admission refuses outbound phone Calls while
 * the deployment's transport cannot dial. That refusal is only as honest as what each transport declares.
 */

describe("which Call transports can dial an outbound phone number", () => {
  it("declares that the LiveKit web transport cannot: it provisions a runtime room and never dials", () => {
    const transport = new LiveKitWebCallTransportProvider({} as never);
    expect(transport.capabilities.outboundPhone).toBe("unsupported");
  });

  it("keeps the LiveKit transport source free of outbound SIP dialing, so the declaration cannot go stale silently", () => {
    // If outbound dialing is added to this transport, this test fails and the declaration above has to be
    // revisited in the same change -- rather than a real dialer shipping while admission still refuses, or
    // the reverse.
    const source = readFileSync(
      fileURLToPath(new URL("../../src/modules/runtime/livekit-web-call-transport.provider.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toMatch(/createSipParticipant|SipClient|outboundTrunk/);
  });

  it("lets the test double model both kinds of deployment", () => {
    expect(new StubCallTransportProvider().capabilities.outboundPhone).toBe("supported");
    expect(new StubCallTransportProvider({ outboundPhone: "unsupported" }).capabilities.outboundPhone).toBe("unsupported");
  });
});
