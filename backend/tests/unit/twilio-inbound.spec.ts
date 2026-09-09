import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  answersBeforeRejecting,
  parseTwilioInboundEvent,
  twilioAnswerDocument,
  twilioRefusalDocument,
  twilioSignatureBase,
  verifyTwilioSignature,
} from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { dispositionForRefusal } from "../../src/modules/calls/inbound/inbound-disposition.js";
import {
  UnavailableInboundTelephonyTransport, selectInboundTelephonyTransport,
  type InboundAnswerPlan, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

/**
 * Proving a webhook is Twilio's, and refusing a call without answering it.
 *
 * Two different kinds of failure are guarded here. A signature check that can be fooled lets
 * the open internet create Calls on a customer's account. A refusal document that answers first
 * connects and bills the very call it was refusing -- silently, because it looks like a refusal
 * in every log.
 */

const AUTH_TOKEN = "12345678901234567890123456789012";
const URL = "https://acalys.example/webhooks/twilio/voice";

const sign = (url: string, params: Record<string, string>, token = AUTH_TOKEN) =>
  createHmac("sha1", token).update(Buffer.from(twilioSignatureBase(url, params), "utf8")).digest("base64");

describe("proving a webhook came from Twilio", () => {
  const params = { CallSid: "CA123", To: "+14155550100", From: "+14155559999" };

  it("accepts a signature over the exact url and sorted parameters", () => {
    expect(verifyTwilioSignature({
      url: URL, params, signature: sign(URL, params), authToken: AUTH_TOKEN,
    })).toBe(true);
  });

  it("refuses a signature computed for a different endpoint", () => {
    // The URL is part of what is signed precisely so a valid signature for one endpoint cannot
    // be replayed against another. Without this, a signature captured from a status callback
    // would authorise creating a Call.
    expect(verifyTwilioSignature({
      url: URL, params,
      signature: sign("https://acalys.example/webhooks/twilio/status", params),
      authToken: AUTH_TOKEN,
    })).toBe(false);
  });

  it("refuses when any parameter has been altered", () => {
    const tampered = { ...params, To: "+14155550999" };
    expect(verifyTwilioSignature({
      url: URL, params: tampered, signature: sign(URL, params), authToken: AUTH_TOKEN,
    })).toBe(false);
  });

  it("refuses a signature from a different account's token", () => {
    expect(verifyTwilioSignature({
      url: URL, params, signature: sign(URL, params, "ffffffffffffffffffffffffffffffff"),
      authToken: AUTH_TOKEN,
    })).toBe(false);
  });

  it("refuses an absent signature or an absent token rather than throwing", () => {
    // Hostile input reaches this before anything else. A crash here is a denial of service on
    // every inbound call, and a length mismatch passed to a constant-time compare throws.
    expect(verifyTwilioSignature({ url: URL, params, signature: "", authToken: AUTH_TOKEN })).toBe(false);
    expect(verifyTwilioSignature({ url: URL, params, signature: "short", authToken: AUTH_TOKEN })).toBe(false);
    expect(verifyTwilioSignature({ url: URL, params, signature: sign(URL, params), authToken: "" })).toBe(false);
  });

  it("sorts parameters by key rather than by insertion order", () => {
    // Twilio's canonical form is key-sorted. Two objects with the same pairs in a different
    // order must produce the same base string, or a valid request would fail depending on how
    // the body happened to be parsed.
    const a = twilioSignatureBase(URL, { b: "2", a: "1" });
    const b = twilioSignatureBase(URL, { a: "1", b: "2" });
    expect(a).toBe(b);
    expect(a).toBe(`${URL}a1b2`);
  });
});

describe("reading the event", () => {
  it("refuses to guess when the identifying fields are absent", () => {
    // A webhook with no CallSid is not a call this deployment can key an admission on.
    // Inventing a placeholder would create an admission for something that is not a call.
    expect(parseTwilioInboundEvent({ To: "+14155550100" })).toBeNull();
    expect(parseTwilioInboundEvent({ CallSid: "CA1" })).toBeNull();
    expect(parseTwilioInboundEvent({})).toBeNull();
  });

  it("reads the fields it needs and tolerates a missing caller", () => {
    // `From` can legitimately be absent or withheld. It is not part of the decision, so its
    // absence must not refuse a call that is otherwise fine.
    expect(parseTwilioInboundEvent({ CallSid: "CA1", To: "+14155550100" }))
      .toEqual({ providerCallId: "CA1", to: "+14155550100", from: "" });
  });
});

describe("refusing without answering", () => {
  it("emits Reject as the only instruction", () => {
    for (const disposition of ["reject", "busy"] as const) {
      const document = twilioRefusalDocument(disposition);
      expect(answersBeforeRejecting(document)).toBe(false);
      expect(document).not.toMatch(/<Say|<Play|<Pause|<Gather|<Dial/);
    }
  });

  it("distinguishes a policy refusal from a full line", () => {
    // A caller hears these differently, and they mean different things. Rendering a
    // configuration problem as a busy signal tells a customer to try again for a call that
    // will never work.
    expect(twilioRefusalDocument("reject")).toContain('reason="rejected"');
    expect(twilioRefusalDocument("busy")).toContain('reason="busy"');
  });

  it("detects an answering verb placed before Reject", () => {
    // The contract test's own teeth. Twilio answers the moment it executes any answering verb,
    // so a refusal document containing one connects and bills the call it was refusing.
    expect(answersBeforeRejecting(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry</Say><Reject reason="rejected"/></Response>',
    )).toBe(true);
    expect(answersBeforeRejecting(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Reject reason="busy"/></Response>',
    )).toBe(true);
    // An allow-list of one: a Twilio verb nobody here has heard of still trips it.
    expect(answersBeforeRejecting(
      '<?xml version="1.0" encoding="UTF-8"?><Response><SomeFutureVerb/><Reject reason="busy"/></Response>',
    )).toBe(true);
  });
});

describe("what the carrier is told", () => {
  it("renders configuration problems as reject, never as busy", () => {
    // `busy` invites a retry. A number that is unrouted or points at a deleted Assistant will
    // fail identically on every retry, so telling a caller to try again is a lie that costs
    // them time and the customer their caller.
    for (const code of [
      "number_unknown", "number_not_registered", "number_not_routed",
      "route_target_missing", "route_target_unpublished",
    ] as const) {
      expect(dispositionForRefusal(code), code).toBe("reject");
    }
  });

  it("renders a genuinely full line as busy", () => {
    expect(dispositionForRefusal("organization_concurrency_exhausted")).toBe("busy");
  });

  it("never blames the customer for an Acalys invariant breach", () => {
    // The organization has no concurrency allocation -- our data is broken, not their
    // configuration and not their capacity. Reporting it as `busy` would hide the breach in
    // carrier-side metrics that look like normal congestion.
    expect(dispositionForRefusal("concurrency_invariant_missing")).toBe("temporary_failure");
  });
});

describe("the answering document", () => {
  const plan = (overrides: Partial<InboundAnswerPlan> = {}): InboundAnswerPlan => ({
    kind: "sip",
    uri: "sip:8ad6d53b-1111-4222-8333-444455556666@acme.sip.livekit.cloud;transport=tcp",
    username: "acalys-lksip-abc",
    password: "s3cret-value",
    headers: {},
    ...overrides,
  });

  it("dials the SIP target and authenticates as the binding", () => {
    const document = twilioAnswerDocument(plan());
    expect(document).toContain('<Sip username="acalys-lksip-abc" password="s3cret-value">');
    expect(document).toContain(
      "sip:8ad6d53b-1111-4222-8333-444455556666@acme.sip.livekit.cloud;transport=tcp",
    );
  });

  it("escapes a credential that would otherwise close its own attribute", () => {
    // The password is generated bytes, not a chosen string. An unescaped quote would end the
    // attribute and let the rest of the secret be read as markup -- which is both a broken
    // document and a credential in an unexpected place.
    const document = twilioAnswerDocument(plan({ password: 'a"b&c<d' }));
    expect(document).toContain('password="a&quot;b&amp;c&lt;d"');
    expect(document).not.toContain('password="a"b');
  });

  it("omits the credential entirely rather than emitting an empty one", () => {
    // An empty username/password pair is not the same as no authentication, and a carrier
    // would offer it. A transport with no credential should produce a document with none.
    const document = twilioAnswerDocument(plan({ username: "", password: "" }));
    expect(document).not.toContain("username=");
    expect(document).toContain("<Sip>");
  });
});

describe("which transport a deployment installed", () => {
  const sip = { kind: "livekit-sip" } as unknown as InboundTelephonyTransport;

  it("installs the SIP transport only when it is configured", () => {
    expect(selectInboundTelephonyTransport("livekit-sip", sip)).toBe(sip);
  });

  it("refuses by default, which is the safety property rather than a fallback", () => {
    // A deployment that has not been configured for telephony answers no calls. Anything else
    // here would connect a caller to a media path that does not exist.
    const chosen = selectInboundTelephonyTransport("disabled", sip);
    expect(chosen).toBeInstanceOf(UnavailableInboundTelephonyTransport);
    expect(chosen.kind).toBe("disabled");
  });
});
