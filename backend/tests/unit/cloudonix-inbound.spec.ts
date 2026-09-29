import { describe, expect, it } from "vitest";
import { FakeCloudonix } from "../helpers/fake-cloudonix.js";
import {
  CloudonixWebhookAdapter,
  CLOUDONIX_DIAL_ACTION_VARIANT,
  sameApplicationUrl,
} from "../../src/modules/telephony/providers/cloudonix/cloudonix-webhook.adapter.js";
import { CloudonixSessionsApi, CloudonixSessionsUnavailableError } from "../../src/modules/telephony/providers/cloudonix/cloudonix-sessions.js";
import { CloudonixApplicationAdapter } from "../../src/modules/telephony/providers/cloudonix/cloudonix-application.adapter.js";
import { CloudonixNumberAdminAdapter } from "../../src/modules/telephony/providers/cloudonix/cloudonix-number-admin.adapter.js";
import { carrierApplicationSpec } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { applicationNumberMismatches } from "../../src/modules/telephony/carrier-application/application-number.js";
import { cloudonixAnswerDocument, cloudonixRefusalDocument } from "../../src/modules/calls/inbound/cloudonix-inbound.cxml.js";
import { parseCarrierJsonScalars } from "../../src/modules/calls/inbound/carrier-webhook-body.js";
import { OutboundTrunkAmbiguityError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

const credentials = { domain: "acme.cloudonix.net", apiKey: "cloudonix-api-key-fixture" };
const APP_URL = "https://acalys.example/carrier/cloudonix/events/tcapp_1/answer";
const spec = carrierApplicationSpec({ applicationId: "tcapp_1", provider: "cloudonix", publicBaseUrl: "https://acalys.example" });

function setup() {
  const cloudonix = new FakeCloudonix(credentials.domain, credentials.apiKey);
  const sessions = new CloudonixSessionsApi(credentials, { fetch: cloudonix.fetch });
  cloudonix.sessions.set("tok-1", {
    token: "tok-1", domain: "acme.cloudonix.net", url: APP_URL, direction: "Inbound",
    destination: "918012345678", callerId: "919812345678", endTime: null,
  });
  return { cloudonix, adapter: new CloudonixWebhookAdapter(credentials, sessions) };
}

const answer = (params: Record<string, string>, headers: Record<string, string> = {}) => ({
  form: "api_confirmed" as const, eventKind: "inbound_call" as const, applicationUrl: APP_URL, params, headers,
});
const callParams = { Session: "tok-1", CallSid: "tok-1", Domain: "acme.cloudonix.net", Direction: "inbound", To: "918012345678", From: "919812345678" };

describe("confirming a Cloudonix request against its own session record", () => {
  it("admits a live inbound session executing Acalys' application, to and from the numbers claimed", async () => {
    const { adapter } = setup();
    const result = await adapter.authenticateAndNormalize(answer(callParams, { "x-cx-session": "tok-1" }));
    expect(result).toMatchObject({
      kind: "authenticated",
      event: { kind: "inbound_call", provider: "cloudonix", accountIdentifier: "acme.cloudonix.net", providerCallId: "tok-1", to: "+918012345678", from: "+919812345678" },
    });
  });

  it("rejects what Cloudonix does not confirm: another domain, another application, an unknown session, other numbers", async () => {
    const { cloudonix, adapter } = setup();
    const outcome = (params: Record<string, string>, headers: Record<string, string> = {}) => adapter.authenticateAndNormalize(answer(params, headers));
    await expect(outcome({ ...callParams, Domain: "evil.cloudonix.net" })).resolves.toEqual({ kind: "rejected" });
    await expect(outcome({ ...callParams, Session: "tok-unknown" })).resolves.toEqual({ kind: "rejected" });
    await expect(outcome(callParams, { "x-cx-session": "tok-other" })).resolves.toEqual({ kind: "rejected" });
    await expect(outcome({ ...callParams, To: "918012345679" })).resolves.toEqual({ kind: "rejected" });
    await expect(outcome({ ...callParams, From: "919800000000" })).resolves.toEqual({ kind: "rejected" });
    await expect(outcome({ ...callParams, Session: "bad token!" })).resolves.toEqual({ kind: "rejected" });
    cloudonix.sessions.get("tok-1")!.url = "https://somewhere.else/app";
    await expect(outcome(callParams)).resolves.toEqual({ kind: "rejected" });
    cloudonix.sessions.get("tok-1")!.url = APP_URL;
    cloudonix.sessions.get("tok-1")!.domain = "other.cloudonix.net";
    await expect(outcome(callParams)).resolves.toEqual({ kind: "rejected" });
    // The form of the request must be the one Cloudonix's route uses.
    await expect(adapter.authenticateAndNormalize({
      form: "form", eventKind: "inbound_call", canonicalUrl: APP_URL, signature: "", params: callParams,
    })).resolves.toEqual({ kind: "rejected" });
  });

  it("ignores a subscriber's or the API's call, and one already over; throws when Cloudonix cannot be asked", async () => {
    const { cloudonix, adapter } = setup();
    await expect(adapter.authenticateAndNormalize(answer({ ...callParams, Direction: "subscriber" })))
      .resolves.toMatchObject({ kind: "authenticated_ignored" });
    cloudonix.sessions.get("tok-1")!.endTime = "2026-09-29T10:00:00Z";
    await expect(adapter.authenticateAndNormalize(answer(callParams))).resolves.toMatchObject({ kind: "authenticated_ignored" });
    cloudonix.failures.set("GET /customers/self/domains/acme.cloudonix.net/sessions", 503);
    await expect(adapter.authenticateAndNormalize(answer(callParams))).rejects.toBeInstanceOf(CloudonixSessionsUnavailableError);
  });

  it("settles the dial action: completed is answered and over, the rest never connected", async () => {
    const { adapter } = setup();
    const dial = (status: string) => adapter.authenticateAndNormalize({
      form: "api_confirmed", eventKind: "voice_status", applicationUrl: APP_URL, headers: {},
      params: { Session: "tok-1", Domain: "acme.cloudonix.net", DialCallStatus: status, DialCallDuration: "42" },
      variant: CLOUDONIX_DIAL_ACTION_VARIANT,
    });
    expect(await dial("completed")).toMatchObject({
      kind: "authenticated",
      event: { kind: "voice_status", providerCallId: "tok-1", observation: { settlement: { kind: "answered" }, terminal: { connected: true } } },
      evidence: { facts: { status: "completed", durationSeconds: 42 } },
    });
    expect(await dial("no-answer")).toMatchObject({
      kind: "authenticated", event: { observation: { settlement: { kind: "not_answered", code: "carrier_reported_no_answer" } } },
    });
    expect(await dial("in-progress")).toMatchObject({ kind: "authenticated_ignored" });
    // The same request twice is the same evidence, so the ledger records it once.
    const first = await dial("busy");
    const second = await dial("busy");
    expect(first.kind === "authenticated" && second.kind === "authenticated" && first.evidence.identity.key === second.evidence.identity.key).toBe(true);
  });

  it("compares application URLs as Cloudonix may echo them", () => {
    expect(sameApplicationUrl(`${APP_URL}/`, APP_URL)).toBe(true);
    expect(sameApplicationUrl("https://ACALYS.example/carrier/cloudonix/events/tcapp_1/answer", APP_URL)).toBe(true);
    expect(sameApplicationUrl("https://acalys.example/carrier/cloudonix/events/tcapp_2/answer", APP_URL)).toBe(false);
    expect(sameApplicationUrl("not a url", APP_URL)).toBe(false);
  });
});

describe("CXML and request bodies", () => {
  it("dials the frozen room with the digest credential, escaped, and refuses with documented rejects", () => {
    const document = cloudonixAnswerDocument(
      { kind: "sip", uri: "sip:0b6a4c1e-7a4f-4c34-9d0f-2f1f7a9b1c2d@x.sip.livekit.cloud;transport=tcp", username: "acalys-u", password: "p&<\"'>", headers: {} },
      { dialActionUrl: "https://acalys.example/carrier/cloudonix/events/tcapp_1/dial" },
    );
    expect(document).toContain('<Dial action="https://acalys.example/carrier/cloudonix/events/tcapp_1/dial" method="POST" timeout="30">');
    expect(document).toContain('<Sip username="acalys-u" password="p&amp;&lt;&quot;&apos;&gt;">sip:0b6a4c1e-7a4f-4c34-9d0f-2f1f7a9b1c2d@x.sip.livekit.cloud;transport=tcp</Sip>');
    expect(cloudonixRefusalDocument("reject")).toContain('<Reject reason="rejected"/>');
    expect(cloudonixRefusalDocument("busy")).toContain('<Reject reason="busy"/>');
    expect(cloudonixRefusalDocument("temporary_failure")).toContain('<Reject reason="congestion"/>');
  });

  it("reads a JSON body's top-level scalars only, and nothing that could reach a prototype", () => {
    const parsed = parseCarrierJsonScalars(Buffer.from(JSON.stringify({
      Session: "tok", DialCallDuration: 12, Hidden: true, SessionData: { nested: "x" }, __proto__: { polluted: "yes" },
    })));
    expect(parsed).toEqual({ Session: "tok", DialCallDuration: "12", Hidden: "true" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parseCarrierJsonScalars(Buffer.from("[1,2]"))).toBeNull();
    expect(parseCarrierJsonScalars(Buffer.from("{bad"))).toBeNull();
  });
});

describe("the owned voice application and its DNIDs", () => {
  it("creates the CXML application, finds it by name, repairs drift, and refuses two", async () => {
    const cloudonix = new FakeCloudonix(credentials.domain, credentials.apiKey);
    const apps = new CloudonixApplicationAdapter(credentials, { fetch: cloudonix.fetch });
    expect(await apps.find(spec)).toBeNull();
    const { id } = await apps.create(spec);
    expect(cloudonix.applications.get(Number(id))).toMatchObject({ name: spec.name, type: "cxml", method: "POST", url: APP_URL });
    expect(await apps.find(spec)).toEqual({ id, drift: [] });
    Object.assign(cloudonix.applications.get(Number(id))!, { url: "https://elsewhere/app", method: "GET" });
    expect((await apps.get(id, spec))!.drift).toEqual(["url", "method"]);
    await apps.update(id, spec);
    expect(await apps.get(id, spec)).toEqual({ id, drift: [] });
    cloudonix.applications.set(999, { id: 999, name: spec.name, type: "cxml", url: APP_URL, method: "POST", active: true });
    await expect(apps.find(spec)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    cloudonix.applications.delete(999);
    await apps.delete(id);
    expect(await apps.get(id, spec)).toBeNull();
  });

  it("routes a number by an exact DNID it creates, moves it from another application, and releases it", async () => {
    const cloudonix = new FakeCloudonix(credentials.domain, credentials.apiKey);
    const apps = new CloudonixApplicationAdapter(credentials, { fetch: cloudonix.fetch });
    const numbers = new CloudonixNumberAdminAdapter(credentials, { fetch: cloudonix.fetch });
    const { id } = await apps.create(spec);
    const theirs = await apps.create({ ...spec, name: "their-ivr" });

    const unrouted = (await numbers.observe("+918012345678"))!;
    expect(unrouted).toMatchObject({ id: "", connectionId: "", active: true });
    await numbers.apply(unrouted, { connectionId: id });
    const routed = (await numbers.observe("+918012345678"))!;
    expect(routed.connectionId).toBe(id);
    expect(applicationNumberMismatches({ connectionId: id }, routed)).toEqual([]);
    expect([...cloudonix.dnids.values()][0]).toMatchObject({ dnid: "918012345678", source: "+918012345678", expression: false, prefix: false });

    cloudonix.dnids.get(Number(routed.id))!.applicationId = Number(theirs.id);
    const moved = (await numbers.observe("+918012345678"))!;
    await numbers.apply(moved, { connectionId: id });
    expect((await numbers.observe("+918012345678"))!.connectionId).toBe(id);
    expect(cloudonix.dnids.size).toBe(1);

    await numbers.apply((await numbers.observe("+918012345678"))!, { connectionId: "" });
    expect(cloudonix.dnids.size).toBe(0);
  });

  it("reports a customer's prefix DNID as a diversion, and never evaluates a customer's regex", async () => {
    const cloudonix = new FakeCloudonix(credentials.domain, credentials.apiKey);
    const numbers = new CloudonixNumberAdminAdapter(credentials, { fetch: cloudonix.fetch });
    cloudonix.dnids.set(1, { id: 1, dnid: "9180", source: "9180", applicationId: 5, active: true, expression: false, prefix: true });
    // A catastrophically backtracking pattern: were it compiled and run, this test would hang.
    cloudonix.dnids.set(2, { id: 2, dnid: "(a+)+$", source: "(a+)+$", applicationId: 5, active: true, expression: true, prefix: false });
    const observed = (await numbers.observe("+918012345678"))!;
    expect(observed.diversions).toEqual(["dnid_pattern"]);
    expect((await numbers.observe("+14155550123"))!.diversions).toEqual([]);
  });
});
