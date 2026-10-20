import { describe, expect, it } from "vitest";
import { FakeExotel } from "../helpers/fake-exotel.js";
import {
  ExotelApplicationAdapter,
  exotelTrunkName,
  normalizeExotelDestination,
} from "../../src/modules/telephony/providers/exotel/exotel-application.adapter.js";
import { ExotelNumberAdminAdapter } from "../../src/modules/telephony/providers/exotel/exotel-number-admin.adapter.js";
import { exotelData, exotelList } from "../../src/modules/telephony/providers/exotel/exotel-envelope.js";
import { carrierApplicationRevision, carrierApplicationSpec } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { applicationNumberMismatches } from "../../src/modules/telephony/carrier-application/application-number.js";
import { CarrierPermissionError, CarrierUnavailableError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import { OutboundTrunkAmbiguityError, OutboundTrunkUnavailableError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

const credentials = { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" } as const;
const destination = "abcd1234.sip.livekit.cloud:5060;transport=tcp";
const spec = carrierApplicationSpec({
  applicationId: "tcapp_01hzzzzzzzzzzzzzzzzzzzzzzz", provider: "exotel", publicBaseUrl: "https://acalys.example", sipDestination: destination,
});

function setup() {
  const exotel = new FakeExotel(credentials.accountSid, credentials.apiKey, credentials.apiToken);
  return {
    exotel,
    trunks: new ExotelApplicationAdapter(credentials, { fetch: exotel.fetch }),
    numbers: new ExotelNumberAdminAdapter(credentials, { fetch: exotel.fetch }),
  };
}

describe("the Exotel trunk Acalys owns", () => {
  it("is named within Exotel's rule and its revision covers the SIP destination only when there is one", () => {
    expect(exotelTrunkName(spec)).toMatch(/^acalys_[0-9a-f]{9}$/);
    expect(exotelTrunkName(spec)).toHaveLength(16);
    const webhookSpec = carrierApplicationSpec({ applicationId: "tcapp_x", provider: "vobiz", publicBaseUrl: "https://acalys.example" });
    expect(webhookSpec).not.toHaveProperty("sipDestination");
    expect(carrierApplicationRevision("exotel", "v", spec))
      .not.toBe(carrierApplicationRevision("exotel", "v", { ...spec, sipDestination: "other.sip.livekit.cloud:5060;transport=tcp" }));
    expect(normalizeExotelDestination("sip:ABCD1234.sip.LiveKit.cloud:5060;Transport=TCP")).toBe(normalizeExotelDestination(destination));
  });

  it("creates the trunk on the account's own domain with exactly the one destination, then finds and reads it as converged", async () => {
    const { exotel, trunks } = setup();
    expect(await trunks.find(spec)).toBeNull();
    const { id } = await trunks.create(spec);
    expect(exotel.trunks.get(id)).toMatchObject({ trunk_name: exotelTrunkName(spec), domain_name: "acmeindia1.pstn.exotel.com" });
    expect(exotel.destinations.get(id)!.map((entry) => entry.destination)).toEqual([destination]);
    expect(await trunks.find(spec)).toEqual({ id, drift: [] });
    expect(await trunks.get(id, spec)).toEqual({ id, drift: [] });
  });

  it("reports and repairs a renamed trunk and foreign or missing destinations, and leaves a suspended trunk as drift", async () => {
    const { exotel, trunks } = setup();
    const { id } = await trunks.create(spec);
    exotel.trunks.get(id)!.trunk_name = "renamed";
    exotel.destinations.set(id, [{ id: "1", destination: "evil.example:5060;transport=tcp" }, { id: "2", destination }]);
    expect((await trunks.get(id, spec))!.drift).toEqual(["name", "destination_uri"]);
    await trunks.update(id, spec);
    expect(await trunks.get(id, spec)).toEqual({ id, drift: [] });
    expect(exotel.destinations.get(id)!.map((entry) => entry.destination)).toEqual([destination]);

    exotel.destinations.set(id, []);
    await trunks.update(id, spec);
    expect((await trunks.get(id, spec))!.drift).toEqual([]);

    exotel.trunks.get(id)!.status = "inactive";
    expect((await trunks.get(id, spec))!.drift).toEqual(["status"]);
  });

  it("scans every page for its name, refuses two owned trunks, and treats a vanished trunk as absent", async () => {
    const { exotel, trunks } = setup();
    for (let index = 0; index < 120; index += 1) {
      exotel.trunks.set(`trcust${index}`, { trunk_sid: `trcust${index}`, trunk_name: `customer_${index}`, status: "active", domain_name: "x" });
    }
    const { id } = await trunks.create(spec);
    expect((await trunks.find(spec))!.id).toBe(id);
    exotel.trunks.set("trdup", { trunk_sid: "trdup", trunk_name: exotelTrunkName(spec), status: "active", domain_name: "x" });
    await expect(trunks.find(spec)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    exotel.trunks.delete("trdup");

    await trunks.delete(id);
    expect(exotel.trunks.has(id)).toBe(false);
    await trunks.delete(id);
    expect(await trunks.get(id, spec)).toBeNull();
  });

  it("never proceeds on an answer it cannot read, and names no carrier body in its failures", async () => {
    const { exotel, trunks } = setup();
    exotel.failures.set("GET /v2/accounts/acmeindia1/trunks", 503);
    await expect(trunks.find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    const unreadable = new ExotelApplicationAdapter(credentials, {
      fetch: async () => new Response(JSON.stringify({ response: [{ code: 500, status: "failure", data: null }] }), { status: 200 }),
    });
    await expect(unreadable.find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    expect(exotelList({ response: {} })).toBeNull();
    expect(exotelData({ response: [{ data: { a: 1 } }] })).toEqual({ a: 1 });
    expect(exotelData({ response: [{ data: {} }, { data: {} }] })).toBeNull();
  });
});

describe("an ExoPhone's route", () => {
  it("is null for a number that is not this account's ExoPhone, even among many", async () => {
    const { exotel, numbers } = setup();
    for (let index = 0; index < 150; index += 1) exotel.addExophone(`+9180400${String(index).padStart(5, "0")}`);
    expect(await numbers.observe("+918012345678")).toBeNull();
    exotel.addExophone("+918012345678");
    expect(await numbers.observe("+918012345678")).toMatchObject({ connectionId: "", active: true, diversions: [] });
  });

  it("maps to Acalys' trunk in pstn mode, moving it off another trunk and out of flow mode", async () => {
    const { exotel, trunks, numbers } = setup();
    const { id } = await trunks.create(spec);
    exotel.trunks.set("trcustomer", { trunk_sid: "trcustomer", trunk_name: "their_pbx", status: "active", domain_name: "x" });
    exotel.addExophone("+918012345678");
    exotel.mappings.set("+918012345678", { id: "77", trunk_sid: "trcustomer", mode: "pstn" });

    const before = (await numbers.observe("+918012345678"))!;
    expect(applicationNumberMismatches({ connectionId: id }, before)).toEqual(["connection_id"]);
    await numbers.apply(before, { connectionId: id });
    const after = (await numbers.observe("+918012345678"))!;
    expect(after).toMatchObject({ connectionId: id, diversions: [] });
    expect(applicationNumberMismatches({ connectionId: id }, after)).toEqual([]);

    exotel.mappings.get("+918012345678")!.mode = "flow";
    const flow = (await numbers.observe("+918012345678"))!;
    expect(applicationNumberMismatches({ connectionId: id }, flow)).toEqual(["trunk_mode"]);
    await numbers.apply(flow, { connectionId: id });
    expect(exotel.mappings.get("+918012345678")!.mode).toBe("pstn");

    // Released: unmapped from Acalys' trunk and nothing else.
    await numbers.apply((await numbers.observe("+918012345678"))!, { connectionId: "" });
    expect(exotel.mappings.has("+918012345678")).toBe(false);
  });

  it("reports a voice-disabled ExoPhone as inactive, and classifies refusals without carrier text", async () => {
    const { exotel, numbers } = setup();
    exotel.addExophone("+918012345679", false);
    expect(await numbers.observe("+918012345679")).toMatchObject({ active: false, status: "voice_disabled" });
    exotel.failures.set("GET /v2_beta/", 401);
    await expect(numbers.observe("+918012345679")).rejects.toBeInstanceOf(CarrierPermissionError);
    exotel.failures.set("GET /v2_beta/", 503);
    await expect(numbers.observe("+918012345679")).rejects.toBeInstanceOf(CarrierUnavailableError);
  });
});
