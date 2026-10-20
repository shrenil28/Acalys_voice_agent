import { describe, expect, it, vi } from "vitest";
import { PlivoApplicationAdapter, plivoApplicationDrift, plivoApplicationUrls } from "../../src/modules/telephony/providers/plivo/plivo-application.adapter.js";
import { PlivoNumberAdminAdapter, plivoApplicationIdFromUri } from "../../src/modules/telephony/providers/plivo/plivo-number-admin.adapter.js";
import { PlivoCallFactsAdapter, plivoCallStatus } from "../../src/modules/telephony/providers/plivo/plivo-call-facts.adapter.js";
import { plivoAnswerDocument, plivoRefusalDocument } from "../../src/modules/calls/inbound/plivo-inbound.xml.js";
import { carrierApplicationSpec } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { applicationNumberMismatches } from "../../src/modules/telephony/carrier-application/application-number.js";
import { decimalMicros } from "../../src/modules/telephony/providers/http/money.js";
import { OutboundTrunkAmbiguityError, OutboundTrunkRefusedError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { CarrierPermissionError, CarrierUnavailableError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import {
  applicationRoutedNumberAdminFactory,
  carrierApplicationBinding,
  carrierCallFactsFactory,
} from "../../src/modules/telephony/providers/telephony-provider-adapters.js";

const credentials = { authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };
const spec = carrierApplicationSpec({ applicationId: "tcapp_01", provider: "plivo", publicBaseUrl: "https://acalys.example" });
const urls = plivoApplicationUrls(spec);

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function remote(overrides: Record<string, unknown> = {}) {
  return {
    app_id: "20372631212782780", app_name: spec.name, answer_url: urls.answer, answer_method: "POST",
    hangup_url: urls.hangup, hangup_method: "POST", fallback_answer_url: "", ...overrides,
  };
}

describe("the Plivo application", () => {
  it("routes answer, hangup and dial to the application's own events routes", () => {
    expect(urls).toEqual({
      answer: "https://acalys.example/carrier/plivo/events/tcapp_01/answer",
      hangup: "https://acalys.example/carrier/plivo/events/tcapp_01/hangup",
      dial: "https://acalys.example/carrier/plivo/events/tcapp_01/dial",
    });
    expect(plivoApplicationDrift(remote(), spec)).toEqual([]);
    expect(plivoApplicationDrift(remote({
      answer_url: "https://previous.example/a", answer_method: "GET", hangup_url: "", fallback_answer_url: "https://previous.example/f",
    }), spec)).toEqual(["answer_url", "answer_method", "hangup_url", "fallback_url"]);
  });

  it("finds only the exact owned name among the prefix matches, and refuses to pick between two", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { objects: [
      remote({ app_id: "1", app_name: `${spec.name}-old` }), remote({ app_id: "2" }),
    ] }));
    await expect(new PlivoApplicationAdapter(credentials, { fetch }).find(spec)).resolves.toEqual({ id: "2", drift: [] });
    expect(decodeURIComponent(fetch.mock.calls[0]![0])).toContain(`app_name=${spec.name}`);
    await expect(new PlivoApplicationAdapter(credentials, { fetch: async () => respond(200, { objects: [remote(), remote()] }) }).find(spec))
      .rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
  });

  it("creates it with every setting Acalys owns, and updates by POST", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(201, { app_id: "99", message: "created" }));
    const adapter = new PlivoApplicationAdapter(credentials, { fetch });
    await expect(adapter.create(spec)).resolves.toEqual({ id: "99" });
    await adapter.update("99", spec);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
      app_name: spec.name, answer_url: urls.answer, answer_method: "POST", hangup_url: urls.hangup, hangup_method: "POST", fallback_answer_url: "",
    });
    expect(fetch.mock.calls[1]![0]).toBe(`https://api.plivo.com/v1/Account/${credentials.authId}/Application/99/`);
    expect(fetch.mock.calls[1]![1].method).toBe("POST");
    await expect(new PlivoApplicationAdapter(credentials, { fetch: async () => respond(401) }).find(spec)).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    expect(carrierApplicationBinding("plivo")).toMatchObject({ settingsVersion: "plivo-app.v1", eventsNameApplication: false });
  });
});

describe("Plivo numbers", () => {
  it("reads the linked application from its resource URI", () => {
    expect(plivoApplicationIdFromUri("/v1/Account/MA2025RK4E639VJFZAGV/Application/29986316244302815/")).toBe("29986316244302815");
    expect(plivoApplicationIdFromUri(null)).toBe("");
    expect(plivoApplicationIdFromUri("/v1/Account/MA/Endpoint/1/")).toBe("");
  });

  it("observes a number, routes it by app_id, and treats a missing one as absent", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => init.method === "GET"
      ? respond(200, { number: "918012345678", application: "/v1/Account/MA/Application/old/", voice_enabled: true })
      : respond(202, { message: "changed" }));
    const adapter = new PlivoNumberAdminAdapter(credentials, { fetch });
    const record = await adapter.observe("+918012345678");
    expect(record).toEqual({
      id: "918012345678", phoneNumber: "+918012345678", connectionId: "old", diversions: [], active: true, status: "voice_enabled",
    });
    expect(applicationNumberMismatches({ connectionId: "app-9" }, record!)).toEqual(["connection_id"]);
    await adapter.apply(record!, { connectionId: "app-9" });
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe(`https://api.plivo.com/v1/Account/${credentials.authId}/Number/918012345678/`);
    expect(JSON.parse(String(init.body))).toEqual({ app_id: "app-9" });
    await expect(new PlivoNumberAdminAdapter(credentials, { fetch: async () => respond(404) }).observe("+918012345678")).resolves.toBeNull();
    await expect(new PlivoNumberAdminAdapter(credentials, { fetch: async () => respond(403) }).observe("+918012345678"))
      .rejects.toBeInstanceOf(CarrierPermissionError);
    await expect(new PlivoNumberAdminAdapter(credentials, { fetch: async () => respond(502) }).observe("+918012345678"))
      .rejects.toBeInstanceOf(CarrierUnavailableError);
    // A number that cannot take calls is never ready.
    const disabled = { ...record!, connectionId: "app-9", active: false };
    expect(applicationNumberMismatches({ connectionId: "app-9" }, disabled)).toEqual(["number_status"]);
    expect(applicationRoutedNumberAdminFactory("plivo")).toBeDefined();
  });
});

describe("Plivo call cost", () => {
  it("reads how a call ended and what it cost, in exact USD millionths", async () => {
    const lookup = (body: unknown, status = 200) =>
      new PlivoCallFactsAdapter(credentials, { fetch: async () => respond(status, body) }).lookup("5607532d");
    await expect(lookup({ call_state: "ANSWER", bill_duration: 60, total_amount: "0.01667" })).resolves.toEqual({
      kind: "found", record: { status: "completed", durationSeconds: 60, answeredBy: null, price: { micros: 16_670, currency: "USD" } },
    });
    await expect(lookup({ call_state: "BUSY", bill_duration: 0 })).resolves.toMatchObject({ record: { status: "busy", price: null } });
    // A just-ended call's record can lag: retried, never final.
    await expect(lookup({}, 404)).resolves.toEqual({ kind: "unavailable", permanent: false });
    await expect(lookup({}, 401)).resolves.toEqual({ kind: "unavailable", permanent: true });
    expect(plivoCallStatus({ call_state: "SOMETHING_NEW", answer_time: "2024-01-15 14:29:00" })).toBe("completed");
    expect(plivoCallStatus({ call_state: "SOMETHING_NEW" })).toBe("failed");
    expect(decimalMicros("0.01667")).toBe(16_670);
    expect(carrierCallFactsFactory("plivo")).toBeDefined();
  });
});

describe("Plivo XML", () => {
  const plan = { kind: "sip" as const, uri: "sip:room-1@x.sip.livekit.cloud;transport=tcp", username: "acalys-in", password: 'p"<&>', headers: {} };

  it("dials the frozen room with the binding's digest credentials, escaped, and reports the leg", () => {
    expect(plivoAnswerDocument(plan, { dialCallbackUrl: "https://acalys.example/carrier/plivo/events/tcapp_01/dial" })).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + '<Dial callbackUrl="https://acalys.example/carrier/plivo/events/tcapp_01/dial" callbackMethod="POST" timeout="30">'
      + '<User sipAuthUsername="acalys-in" sipAuthPassword="p&quot;&lt;&amp;&gt;">sip:room-1@x.sip.livekit.cloud;transport=tcp</User>'
      + "</Dial></Response>",
    );
  });

  it("refuses without answering, as declined or busy", () => {
    expect(plivoRefusalDocument("reject")).toContain('<Hangup reason="rejected"/>');
    expect(plivoRefusalDocument("busy")).toContain('<Hangup reason="busy"/>');
  });
});
