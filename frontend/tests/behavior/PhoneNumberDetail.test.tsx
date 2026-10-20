import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A saved number used to show a label and an SMS toggle, so everything that decides what
 * actually HAPPENS on a call -- who answers it, where it falls back to, where Acalys reports
 * on it and how those requests authenticate -- had no surface at all.
 *
 * What is asserted here is the part that is easy to get wrong once the surface exists: that a
 * save sends only what changed, that a write-only header value is not blanked by a save that
 * never touched it, that a number cannot be pointed at two answerers, and that a capability
 * the platform does not have cannot be switched on from the dashboard.
 */

const api = vi.hoisted(() => ({
  listAssistants: vi.fn(),
  listSquads: vi.fn(),
  listCredentials: vi.fn(),
  fetchProviderCatalog: vi.fn(),
}));

vi.mock("@/lib/api/assistants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/assistants")>("@/lib/api/assistants");
  return { ...actual, listAssistants: api.listAssistants };
});
vi.mock("@/lib/api/squads", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/squads")>("@/lib/api/squads");
  return { ...actual, listSquads: api.listSquads };
});
vi.mock("@/lib/api/credentials", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/credentials")>("@/lib/api/credentials");
  return { ...actual, listCredentials: api.listCredentials };
});
vi.mock("@/lib/api/catalog", () => ({ fetchProviderCatalog: api.fetchProviderCatalog }));

import { PhoneNumberDetail } from "@/features/phone-numbers/PhoneNumberDetail";
import { AcalysApiError } from "@/lib/api/client";
import type { PhoneNumberProviderCapabilities, ProviderCatalogEntry } from "@/lib/api/catalog";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";

const phoneCatalogEntry = (
  phoneNumberCapabilities: PhoneNumberProviderCapabilities,
): ProviderCatalogEntry => ({
  id: "provider_phone_twilio",
  kind: "phone",
  key: "twilio",
  name: "Twilio",
  capabilities: {},
  acceptsCredential: false,
  credentialFields: [],
  executable: false,
  selectable: false,
  phoneNumberCapabilities,
});

const US_LONG_CODE_SMS = {
  available: true, inbound: true, outbound: true, deliveryReceipts: true, country: "US",
  senderClass: "long_code", registrationType: "a2p_10dlc", certification: "fake_tested",
} as const;
const NO_SMS = {
  available: false, inbound: false, outbound: false, deliveryReceipts: false, country: "IN",
  senderClass: "long_code", registrationType: "india_dlt", certification: "untested",
} as const;

function numberRow(overrides: Partial<AcalysPhoneNumber> = {}): AcalysPhoneNumber {
  return {
    id: "pn_1",
    provider: "twilio",
    number: "+17722569385",
    label: "Support",
    smsEnabled: false,
    revision: 3,
    status: "requires_setup",
    hasProviderCredentials: true,
    telephony: { status: "not_provisioned", failureCode: null },
    lifecycle: "connecting",
    release: null,
    smsCapability: US_LONG_CODE_SMS,
    inboundTarget: { kind: "none" },
    fallbackDestination: "",
    server: { url: "", timeoutSeconds: 20, credentialId: null, headers: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

async function mounted(row = numberRow(), onSave = vi.fn().mockResolvedValue(undefined)) {
  render(<PhoneNumberDetail number={row} disabled={false} onSave={onSave} onDelete={vi.fn()} />);
  // The pickers load their options before anything can be chosen from them.
  await waitFor(() => expect(api.listAssistants).toHaveBeenCalled());
  return { onSave };
}

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

beforeEach(() => {
  vi.clearAllMocks();
  api.listAssistants.mockResolvedValue([{ id: "asst_1", name: "Riley" }]);
  api.listSquads.mockResolvedValue([{ id: "squad_1", name: "Front desk" }]);
  api.listCredentials.mockResolvedValue([{ id: "cred_1", name: "Partner API" }]);
  api.fetchProviderCatalog.mockResolvedValue([phoneCatalogEntry({
    registration: { available: true, reasonCode: null },
    inboundVoice: true,
    outboundVoice: false,
    sms: false,
  })]);
});

describe("Telling a customer whether their number can take a call", () => {
  /**
   * The failure this banner exists for is silent.
   *
   * A number whose provider still points at a previous vendor never reaches Acalys: no request
   * arrives, nothing logs, and the only symptom the customer experiences is a phone that does
   * not ring. This is the one place they can find out, so each state has to say what is true
   * and what they would do about it.
   */
  it("says the number is connected once the provider delivers its calls", async () => {
    await mounted(numberRow({ telephony: { status: "ready", failureCode: null } }));
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("Connected");
    expect(banner.textContent).toContain("delivering calls");
  });

  it("names what to do when the stored credentials cannot configure the number", async () => {
    await mounted(numberRow({
      telephony: { status: "requires_setup", failureCode: "carrier_permission_denied" },
    }));
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("Action needed");
    // The actionable half. "Something went wrong" would leave them with the same silence.
    expect(banner.textContent).toContain("credentials that can update phone numbers");
  });

  it("explains an override that keeps a correct webhook from being used", async () => {
    await mounted(numberRow({
      telephony: {
        status: "requires_setup",
        failureCode: "carrier_config_not_applied:voice_application_overrides_url",
      },
    }));
    expect(screen.getByRole("status").textContent).toContain("application or trunk");
  });

  it("does not blame the customer for a failure that is ours", async () => {
    await mounted(numberRow({ telephony: { status: "failed", failureCode: null } }));
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("Setup failed");
    expect(banner.textContent).toContain("Acalys could not configure this number");
  });

  it("never renders a raw failure code at the customer", async () => {
    await mounted(numberRow({
      telephony: { status: "requires_setup", failureCode: "some_code_nobody_wrote_a_sentence_for" },
    }));
    const banner = screen.getByRole("status");
    expect(banner.textContent).not.toContain("some_code_nobody_wrote_a_sentence_for");
    expect(banner.textContent).toContain("could not finish configuring");
  });

  it("says a number is not connected yet before anything has been provisioned", async () => {
    await mounted(numberRow({ telephony: { status: "not_provisioned", failureCode: null } }));
    expect(screen.getByRole("status").textContent).toContain("Not connected");
  });
});

describe("Editing a phone number", () => {
  it("does not advertise SMS while the provider capability is unavailable", async () => {
    await mounted();
    await waitFor(() => expect(screen.getByText("SMS unavailable")).toBeTruthy());
    expect(screen.queryByRole("switch", { name: "SMS enabled" })).toBeNull();
  });

  it("offers SMS only when the server capability enables it", async () => {
    api.fetchProviderCatalog.mockResolvedValueOnce([phoneCatalogEntry({
      registration: { available: true, reasonCode: null },
      inboundVoice: true,
      outboundVoice: false,
      sms: true,
    })]);
    const { onSave } = await mounted();
    fireEvent.click(await screen.findByRole("switch", { name: "SMS enabled" }));
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ smsEnabled: true }));
  });

  it("does not offer SMS on a number whose country or sender type cannot text, whatever the provider", async () => {
    api.fetchProviderCatalog.mockResolvedValueOnce([phoneCatalogEntry({
      registration: { available: true, reasonCode: null }, inboundVoice: true, outboundVoice: false, sms: true,
    })]);
    await mounted(numberRow({ number: "+919876543210", smsCapability: NO_SMS }));
    await waitFor(() => expect(screen.getByText("SMS unavailable")).toBeTruthy());
    expect(screen.getByText(/country or sender type/)).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "SMS enabled" })).toBeNull();
  });

  it("always lets a number with SMS on turn it off", async () => {
    const { onSave } = await mounted(numberRow({ smsEnabled: true, smsCapability: NO_SMS }));
    fireEvent.click(await screen.findByRole("switch", { name: "SMS enabled" }));
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ smsEnabled: false }));
  });

  it("sends only the fields that changed", async () => {
    const { onSave } = await mounted();

    fireEvent.change(screen.getByLabelText("Phone Number Label"), { target: { value: "Main line" } });
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    // Not the label plus a full copy of everything else: a whole-object save would carry
    // stale values for sections this editor never touched.
    expect(onSave.mock.calls[0][0]).toEqual({ label: "Main line" });
  });

  it("subscribes the number's server to tool calls without touching its other subscriptions", async () => {
    const { onSave } = await mounted(numberRow({
      server: {
        url: "https://hooks.example.com/acalys", timeoutSeconds: 20, credentialId: null, headers: [],
        messages: ["runtime.call.session.started"], networkPolicy: { staticEgressEnabled: false },
      },
    }));

    fireEvent.click(screen.getByRole("switch", { name: "Receive tool calls" }));
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toEqual({
      server: { messages: ["runtime.call.session.started", "runtime.tool.calls.requested"] },
    });
  });

  it("does not subscribe to tool calls while there is no Server URL to send them to", async () => {
    await mounted();

    fireEvent.click(screen.getByRole("switch", { name: "Receive tool calls" }));
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("cannot save until something changes, and Reset puts it back", async () => {
    await mounted();

    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Phone Number Label"), { target: { value: "Main line" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect((screen.getByLabelText("Phone Number Label") as HTMLInputElement).value).toBe("Support");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("routes to an Assistant or a Squad, but never to both", async () => {
    const { onSave } = await mounted();

    fireEvent.click(screen.getByRole("button", { name: "Answered by" }));
    fireEvent.click(screen.getByRole("button", { name: "Front desk · Squad" }));
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // One tagged target, so "an Assistant AND a Squad" is not a state this pane can produce.
    expect(onSave.mock.calls[0][0]).toEqual({ inboundTarget: { kind: "squad", squadId: "squad_1" } });
  });

  it("unroutes a number without deleting it", async () => {
    const { onSave } = await mounted(numberRow({ inboundTarget: { kind: "assistant", assistantId: "asst_1" } }));

    fireEvent.click(screen.getByRole("button", { name: "Answered by" }));
    fireEvent.click(screen.getByRole("button", { name: "Not routed" }));
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toEqual({ inboundTarget: { kind: "none" } });
  });

  it("keeps a saved header value that the editor never touched", async () => {
    const row = numberRow({
      server: {
        url: "https://hooks.example.com/acalys", timeoutSeconds: 20, credentialId: null,
        // What a read returns: the name, and an empty value, because the stored one is
        // encrypted and never echoed.
        headers: [{ name: "X-Trace", value: "" }],
        messages: [], networkPolicy: { staticEgressEnabled: false },
      },
    });
    const { onSave } = await mounted(row);

    const value = screen.getByLabelText("Header 1 value") as HTMLInputElement;
    expect(value.value).toBe("");
    expect(value.placeholder).toContain("leave blank to keep");

    fireEvent.change(screen.getByLabelText("Timeout"), { target: { value: "45" } });
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // Headers are absent from the patch entirely: sending them back with blank values is what
    // would destroy a working credential on an unrelated save.
    expect(onSave.mock.calls[0][0]).toEqual({ server: { timeoutSeconds: 45 } });
  });

  it("never renders a stored header value", async () => {
    await mounted(numberRow({
      server: {
        url: "https://hooks.example.com/acalys", timeoutSeconds: 20, credentialId: null,
        headers: [{ name: "Authorization", value: "" }],
        messages: [], networkPolicy: { staticEgressEnabled: false },
      },
    }));

    const value = screen.getByLabelText("Header 1 value") as HTMLInputElement;
    expect(value.type).toBe("password");
    expect(document.body.textContent).not.toContain("Bearer");
  });

  it("detaches a credential as an explicit choice", async () => {
    const { onSave } = await mounted(numberRow({
      server: { url: "https://hooks.example.com/acalys", timeoutSeconds: 20, credentialId: "cred_1", headers: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
    }));

    fireEvent.click(screen.getByRole("button", { name: "Credential" }));
    fireEvent.click(screen.getByRole("button", { name: "No authentication" }));
    save();

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // null rather than an omitted key: omitting it means "unchanged", which would make
    // detaching impossible.
    expect(onSave.mock.calls[0][0]).toEqual({ server: { credentialId: null } });
  });

  it("says so when a number is routed to something that no longer exists", async () => {
    // A soft-deleted Assistant keeps its binding on purpose, so the number must not read as
    // "Not routed" -- it is routed, at a target that can no longer take the call.
    await mounted(numberRow({ inboundTarget: { kind: "assistant", assistantId: "asst_deleted" } }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("no longer exists"));
    // The picker names the stored target rather than falling back to the placeholder.
    expect(screen.getByRole("button", { name: "Answered by" }).textContent).toContain("asst_deleted");
  });

  it("offers no way to switch on static egress", async () => {
    await mounted();

    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: /static/i })).toBeNull();
  });

  it("still lets the rest be edited when the target list cannot load", async () => {
    api.listAssistants.mockRejectedValue(new Error("Assistants are unavailable"));
    await mounted();

    await waitFor(() => expect(screen.getByText("Assistants are unavailable")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Phone Number Label"), { target: { value: "Main line" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reports a rejected save instead of pretending it landed", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("This number changed somewhere else."));
    await mounted(numberRow(), onSave);

    fireEvent.change(screen.getByLabelText("Phone Number Label"), { target: { value: "Main line" } });
    save();

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("changed somewhere else"));
    // The edit is still on screen and still saveable, so the work is not lost.
    expect((screen.getByLabelText("Phone Number Label") as HTMLInputElement).value).toBe("Main line");
  });

  it("shows why the server refused a fallback destination, not a generic validation failure", async () => {
    const onSave = vi.fn().mockRejectedValue(new AcalysApiError(422, "VALIDATION_ERROR", "Request validation failed.", {
      fallbackDestination: "A number cannot fall back to itself.",
    }));
    await mounted(numberRow(), onSave);

    fireEvent.change(screen.getByLabelText("Fallback Destination"), { target: { value: "+17722569385" } });
    save();

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("cannot fall back to itself"));
    expect(screen.getByRole("alert").textContent).not.toContain("Request validation failed");
  });

  it("locks the whole pane for a registration that cannot be edited yet", async () => {
    render(<PhoneNumberDetail number={numberRow({ status: "legacy" })} disabled onSave={vi.fn()} onDelete={vi.fn()} />);
    await waitFor(() => expect(api.listAssistants).toHaveBeenCalled());

    expect((screen.getByLabelText("Phone Number Label") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Showing what a customer configures on their side", () => {
  it("gives an Exotel number its trunk SID and the SIP address its flow dials", async () => {
    await mounted(numberRow({
      provider: "exotel",
      telephony: { status: "ready", failureCode: null, routing: { sipHost: "acme.sip.livekit.cloud", trunkSid: "trmumbai123456" } },
    }));
    expect((screen.getByLabelText("Trunk SID") as HTMLInputElement).value).toBe("trmumbai123456");
    expect((screen.getByLabelText("SIP address to dial") as HTMLInputElement).value).toBe("sip:trmumbai123456");
    expect((screen.getByLabelText("Acalys SIP host") as HTMLInputElement).value).toBe("acme.sip.livekit.cloud");
  });

  it("gives a PBX number the Acalys SIP host, read-only", async () => {
    await mounted(numberRow({
      provider: "asterisk",
      telephony: { status: "ready", failureCode: null, routing: { sipHost: "acme.sip.livekit.cloud", trunkSid: null } },
    }));
    const host = screen.getByLabelText("Acalys SIP host") as HTMLInputElement;
    expect(host.value).toBe("acme.sip.livekit.cloud");
    expect(host.readOnly).toBe(true);
  });

  it("shows nothing for a carrier Acalys routes itself, or before the server knows the values", async () => {
    await mounted(numberRow({ provider: "vonage", telephony: { status: "ready", failureCode: null, routing: { sipHost: null, trunkSid: null } } }));
    expect(screen.queryByLabelText("Acalys SIP host")).toBeNull();
    expect(screen.queryByLabelText("Trunk SID")).toBeNull();
  });
});

describe("Telling a customer why an Indian number is held", () => {
  it("names the media-region requirement and what to do about it", async () => {
    await mounted(numberRow({ telephony: { status: "requires_setup", failureCode: "media_region_not_india" } }));
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("Action needed");
    expect(banner.textContent).toContain("hosted in India");
    expect(banner.textContent).not.toContain("media_region_not_india");
  });
});
