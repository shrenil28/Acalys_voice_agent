import { describe, expect, it } from "vitest";
import { CloudonixSipTerminationAdapter } from "../../src/modules/telephony/providers/cloudonix/cloudonix-sip-termination.adapter.js";
import { desiredOutboundTrunkSpec, outboundTrunkSpecRevision } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { OutboundTrunkUnavailableError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

const credentials = { domain: "acme.cloudonix.net", apiKey: "cloudonix-api-key-fixture" };
const ALIAS = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

function port(body: unknown, status = 200) {
  return new CloudonixSipTerminationAdapter(credentials, {
    fetch: async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  });
}

describe("Cloudonix outbound", () => {
  it("dials an alias resolved per pass, with no credential, so the alias is in no revision", () => {
    const spec = desiredOutboundTrunkSpec({ bindingId: "lkout_1", provider: "cloudonix", callerNumbers: ["+14155550123"], secretGeneration: 1 });
    expect(spec.livekit).toMatchObject({ address: "", authUsername: "", transport: "tcp", headers: {} });
    expect(spec.carrier).toMatchObject({ domainName: "sip.cloudonix.net", transferMode: null });
    expect(JSON.stringify(spec)).not.toContain(ALIAS);
    expect(outboundTrunkSpecRevision(spec)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads exactly one active auto alias, and never guesses", async () => {
    expect(await port({ domain: credentials.domain, aliases: [
      { alias: "acme-main", type: "main" }, { alias: ALIAS, type: "auto", active: true },
    ] }).inboundAlias()).toBe(ALIAS);
    expect(await port({ aliases: [{ alias: `${ALIAS}.sip.cloudonix.net`, type: "auto" }] }).inboundAlias()).toBe(ALIAS);
    expect(await port({ aliases: [{ alias: "x", type: "main" }] }).inboundAlias()).toBeNull();
    expect(await port({ domain: credentials.domain }).inboundAlias()).toBeNull();
    expect(await port({ aliases: [{ alias: ALIAS, type: "auto", active: false }] }).inboundAlias()).toBeNull();
    await expect(port({ aliases: [{ alias: ALIAS, type: "auto" }, { alias: "a1b2c3d4e5", type: "auto" }] }).inboundAlias())
      .rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(port({ aliases: [{ alias: "evil.example.com/x", type: "auto" }] }).inboundAlias()).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(port({}, 503).inboundAlias()).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
  });
});
