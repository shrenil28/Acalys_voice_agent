import { describe, expect, it, vi } from "vitest";
import {
  TELNYX_APPLICATION_SETTINGS,
  TelnyxCallControlApplicationAdapter,
  telnyxApplicationDrift,
} from "../../src/modules/telephony/providers/telnyx/telnyx-call-control-application.adapter.js";
import {
  carrierApplicationRevision,
  carrierApplicationSpec,
} from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { carrierApplicationBinding } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";

const spec = carrierApplicationSpec({ applicationId: "tcapp_01", provider: "telnyx", publicBaseUrl: "https://acalys.example/" });

/** The application as Telnyx reports it when every setting is what Acalys requires. */
function remote(overrides: Record<string, unknown> = {}) {
  return {
    record_type: "call_control_application",
    id: "1293384261075731499",
    application_name: spec.name,
    webhook_event_url: spec.eventsUrl,
    webhook_event_failover_url: null,
    webhook_api_version: "2",
    first_command_timeout: true,
    first_command_timeout_secs: 30,
    active: true,
    anchorsite_override: "Latency",
    dtmf_type: "RFC 2833",
    redact_dtmf_debug_logging: true,
    call_cost_in_webhooks: true,
    ...overrides,
  };
}

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function adapter(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  return new TelnyxCallControlApplicationAdapter("KEY_test_0123456789abcdef", { fetch });
}

describe("the Telnyx Call Control application spec", () => {
  it("names the application after the row and sends its events to the row's route", () => {
    expect(spec).toEqual({ name: "acalys-tcapp_01", eventsUrl: "https://acalys.example/carrier/telnyx/events/tcapp_01" });
    const revision = carrierApplicationRevision("telnyx", "v1", spec);
    expect(carrierApplicationRevision("telnyx", "v1", spec)).toBe(revision);
    expect(carrierApplicationRevision("telnyx", "v2", spec)).not.toBe(revision);
  });

  it("reports every setting Acalys owns that has drifted, in a fixed order", () => {
    expect(telnyxApplicationDrift(remote(), spec)).toEqual([]);
    expect(telnyxApplicationDrift(remote({ webhook_event_failover_url: "" }), spec)).toEqual([]);
    expect(telnyxApplicationDrift(remote({
      webhook_event_url: "https://previous-vendor.example/hooks",
      webhook_api_version: "1",
      webhook_event_failover_url: "https://previous-vendor.example/failover",
      first_command_timeout: false,
      active: false,
      redact_dtmf_debug_logging: false,
      call_cost_in_webhooks: false,
    }), spec)).toEqual([
      "events_url", "webhook_api_version", "failover_url", "first_command_timeout", "inactive", "dtmf_logging", "call_cost",
    ]);
    expect(telnyxApplicationDrift(remote({ first_command_timeout_secs: 120 }), spec)).toEqual(["first_command_timeout"]);
  });
});

describe("the Telnyx Call Control application adapter", () => {
  it("finds only the exact owned name among what the contains-filter returns", async () => {
    const fetch = vi.fn(async () => respond(200, { data: [
      remote({ id: "1", application_name: `${spec.name}-copy` }),
      remote({ id: "2" }),
    ] }));
    await expect(adapter(fetch).find(spec)).resolves.toEqual({ id: "2", drift: [] });
    const [url] = fetch.mock.calls[0] as unknown as [string];
    expect(decodeURIComponent(url)).toContain(`filter[application_name][contains]=${spec.name}`);
  });

  it("refuses to choose between two applications with the owned name", async () => {
    const fetch = async () => respond(200, { data: [remote({ id: "1" }), remote({ id: "2" })] });
    await expect(adapter(fetch).find(spec)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
  });

  it("creates and updates with every setting Acalys owns", async () => {
    const fetch = vi.fn(async () => respond(200, { data: remote() }));
    await expect(adapter(fetch).create(spec)).resolves.toEqual({ id: "1293384261075731499" });
    await adapter(fetch).update("1293384261075731499", spec);
    for (const [, init] of fetch.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(JSON.parse(String(init.body))).toEqual({
        application_name: spec.name, webhook_event_url: spec.eventsUrl, ...TELNYX_APPLICATION_SETTINGS,
      });
    }
    expect((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].method).toBe("PATCH");
  });

  it("treats a missing application as absent, and deleting one already gone as done", async () => {
    await expect(adapter(async () => respond(404)).get("1", spec)).resolves.toBeNull();
    await expect(adapter(async () => respond(404)).delete("1")).resolves.toBeUndefined();
  });

  it("classifies a refusal as needing a person and an outage as retryable", async () => {
    await expect(adapter(async () => respond(401)).find(spec)).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(adapter(async () => respond(422)).create(spec)).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(adapter(async () => respond(503)).find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(adapter(async () => { throw new Error("socket"); }).find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
  });

  it("is bound for Telnyx only", () => {
    expect(carrierApplicationBinding("telnyx")?.settingsVersion).toBe("telnyx-ccapp.v2");
    expect(carrierApplicationBinding("twilio")).toBeUndefined();
    expect(carrierApplicationBinding("__proto__")).toBeUndefined();
  });
});
