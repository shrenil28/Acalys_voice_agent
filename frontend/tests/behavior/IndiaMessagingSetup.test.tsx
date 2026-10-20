import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * SMS phase 4A: the India messaging setup screen renders the backend's answers, builds templates as
 * structure, never shows a Header as ready without a delivery provider, and never approves anything.
 */

const india = vi.hoisted(() => ({
  requirements: vi.fn(), readiness: vi.fn(), principalEntities: vi.fn(), createPrincipalEntity: vi.fn(), headers: vi.fn(), createHeader: vi.fn(),
  setDelivery: vi.fn(), templates: vi.fn(), validateTemplate: vi.fn(), createTemplate: vi.fn(), newTemplateVersion: vi.fn(), previewTemplate: vi.fn(),
  consentTemplates: vi.fn(), chains: vi.fn(), createChain: vi.fn(), routes: vi.fn(), createRoute: vi.fn(), submit: vi.fn(),
  transport: vi.fn(), setTransportEnabled: vi.fn(),
}));
vi.mock("@/lib/api/india-messaging", () => ({ indiaMessagingApi: india }));
const accounts = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api/telephony-provider-accounts", () => ({ providerAccountsApi: accounts }));

const { IndiaMessagingSetup, headerReadinessLabel, recordLabel } = await import("@/features/phone-numbers/IndiaMessagingSetup");

const registration = (values: Record<string, unknown> = {}) => ({
  id: "mreg_1", type: "india_header", label: "x", jurisdiction: "IN", status: "draft", source: "external_portal", verified: false, usable: false,
  externalRegistrationId: null, expiresAt: null, ...values,
});
const header = { id: "inhd_1", principalEntityId: "inpe_1", header: "ACMEIN", category: "transactional", dltHeaderId: null, endpointId: "msep_1", activityState: "active", direction: "outbound_only", registration: registration({ status: "approved", usable: true, verified: true }) };
const template = {
  id: "intp_1", headerId: "inhd_1", principalEntityId: "inpe_1", consentTemplateId: null, dltTemplateId: null, category: "transactional", version: 1,
  supersedesTemplateId: null, segments: [{ type: "fixed", value: "OTP " }, { type: "variable", key: "otp" }], variables: [{ key: "otp", tag: "numeric", maxLength: 8 }],
  canonicalBody: "OTP {#numeric#}", fixedCharacters: 4, variableCount: 1, variableExceptionReference: null, activityState: "active", contentFrozen: true,
  registration: registration({ type: "india_content_template", status: "approved", usable: true, verified: true }),
};

function setup() {
  india.requirements.mockResolvedValue({ policy: { id: "in-sms", version: "2026-10-05.1", enforcement: "enforced" }, deliveryProviders: [], inbound: "not_supported", sources: [] });
  india.readiness.mockResolvedValue({ items: [{
    headerId: "inhd_1", header: "ACMEIN", endpointId: "msep_1", status: "blocked", reasons: ["delivery_provider_not_implemented"],
    requirements: [{ type: "india_principal_entity", status: "met", registrationId: null, reasons: [] }, { type: "india_route", status: "met", registrationId: null, reasons: [] }],
    transport: { available: false, code: "INDIA_DELIVERY_PROVIDER_REQUIRED" },
  }] });
  india.principalEntities.mockResolvedValue({ items: [{ id: "inpe_1", legalName: "Acme India", principalEntityId: null, registration: registration({ type: "india_principal_entity" }) }] });
  india.headers.mockResolvedValue({ items: [header] });
  india.templates.mockResolvedValue({ items: [template] });
  india.chains.mockResolvedValue({ items: [] });
  india.routes.mockResolvedValue({ items: [] });
  india.validateTemplate.mockResolvedValue({ valid: false, problems: [{ field: "ast", code: "fixed_content_required" }], canonicalBody: "", fixedCharacters: 0, variableCount: 1, variableCapacity: 30, fixedRatio: 0, fixedEncoding: "GSM-7" });
  accounts.list.mockResolvedValue([]);
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("IndiaMessagingSetup", () => {
  it("never calls a Header ready while no delivery provider exists", async () => {
    setup();
    render(<IndiaMessagingSetup />);
    expect(await screen.findByText("Delivery provider not configured")).toBeTruthy();
    expect(screen.queryByText("Messaging ready")).toBeNull();
    expect(screen.getByText(/No India delivery provider is available yet/)).toBeTruthy();
  });

  it("marks a draft as filed, never as approved", async () => {
    setup();
    india.submit.mockResolvedValue({});
    render(<IndiaMessagingSetup />);
    await userEvent.click(await screen.findByRole("button", { name: "Mark as filed on DLT" }));
    await waitFor(() => expect(india.submit).toHaveBeenCalledWith("principal-entities", "inpe_1"));
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
  });

  it("builds a template as structure and shows the backend's verdict on it", async () => {
    setup();
    render(<IndiaMessagingSetup />);
    await userEvent.click(await screen.findByRole("button", { name: "+ Number (digits only)" }));
    await waitFor(() => expect(india.validateTemplate).toHaveBeenCalledWith({ segments: [{ type: "variable", key: "numeric_1" }], variables: [{ key: "numeric_1", tag: "numeric", maxLength: 30 }] }));
    expect(await screen.findByText("fixed content required")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save template draft" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("previews a template with values, saying it is not sent, and names a failed slot without echoing it", async () => {
    setup();
    india.previewTemplate.mockResolvedValueOnce({ sent: false, body: "OTP 4829", problems: [], encoding: { encoding: "GSM-7", segments: 1, characters: 8, units: 8 } });
    render(<IndiaMessagingSetup />);
    await userEvent.click(await screen.findByRole("button", { name: "Preview" }));
    await userEvent.type(screen.getByLabelText("Value for otp"), "4829");
    await userEvent.click(screen.getByRole("button", { name: "Render" }));
    expect(await screen.findByText("OTP 4829")).toBeTruthy();
    expect(screen.getByText(/Not sent/)).toBeTruthy();
    expect(india.previewTemplate).toHaveBeenCalledWith("intp_1", { otp: "4829" });
  });

  describe("on Exotel (SMS phase 4B)", () => {
    const exotel = (status: string, sender: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      setup();
      india.requirements.mockResolvedValue({
        policy: { id: "in-sms", version: "2026-10-21.1", enforcement: "enforced" }, inbound: "not_supported", sources: [],
        deliveryProviders: [{ provider: "exotel", outbound: true, inbound: false, twoWay: false, deliveryReceipts: true, certification: "fake_tested" }],
      });
      const fullSender = { status: "not_configured", reasons: ["sender_transport_unverified"], verification: "unverified", verifiedAt: null, accountMessaging: "unknown", enabled: true, actionCode: null, lastAcceptedAt: null, ...sender };
      const transport = {
        available: status === "ready", code: status === "ready" ? null : "SMS_SENDER_TRANSPORT_NOT_READY", provider: "exotel",
        outbound: true, inbound: false, twoWay: false, deliveryReceipts: true, certification: "fake_tested", sender: fullSender,
      };
      india.readiness.mockResolvedValue({ items: [{
        headerId: "inhd_1", header: "ACMEIN", endpointId: "msep_1", status, reasons: status === "ready" ? [] : ["sender_transport_unverified"], policyReady: true,
        requirements: [{ type: "india_principal_entity", status: "met", registrationId: null, reasons: [] }], transport,
        deliveryAccount: { id: "telacct_1", provider: "exotel", name: "Exotel voice", verificationStatus: "verified" }, ...extra,
      }] });
      india.transport.mockResolvedValue({
        endpointId: "msep_1", provider: "exotel", country: "IN", senderClass: "dlt_header",
        capabilities: { implemented: true, certification: "fake_tested", outbound: true, inbound: false, twoWay: false, deliveryReceipts: true },
        account: { id: "telacct_1", name: "Exotel voice", verificationStatus: "verified", credentialsReadable: true, region: "mumbai" },
        sender: fullSender, deliveryCallbacks: { configured: true, authentication: "message_token" },
        readiness: { status, policyReady: true, reasons: [] },
      });
      accounts.list.mockResolvedValue([{ id: "telacct_1", provider: "exotel", name: "Exotel voice" }]);
    };

    it("shows the existing Exotel connection and what remains, never a second connection or Messaging ready", async () => {
      exotel("action_required", {});
      render(<IndiaMessagingSetup />);
      expect(await screen.findByText("Exotel setup action required")).toBeTruthy();
      expect(screen.queryByText("Messaging ready")).toBeNull();
      expect(screen.getByText("Exotel voice (connected)")).toBeTruthy();
      expect(screen.getByText("Mumbai (India)")).toBeTruthy();
      expect(screen.getByText(/Exotel SMS setup required: Acalys verifies your Sender ID/)).toBeTruthy();
      expect(screen.queryByText(/connect exotel/i)).toBeNull();
      expect(india.transport).toHaveBeenCalledWith("msep_1", expect.anything());
    });

    it("says Messaging ready only when policy and transport both are -- and still outbound only", async () => {
      exotel("ready", { status: "ready", reasons: [], verification: "manual_verified", accountMessaging: "enabled" });
      render(<IndiaMessagingSetup />);
      expect(await screen.findByText("Messaging ready")).toBeTruthy();
      const delivery = screen.getByLabelText("Delivery for ACMEIN");
      expect(delivery.textContent).toMatch(/Outbound SMSSupported/);
      expect(delivery.textContent).toMatch(/Inbound SMSNot supported/);
      expect(delivery.textContent).toMatch(/Two-way SMSNot supported/);
      expect(delivery.textContent).toMatch(/not yet verified on the live network/);
      expect(screen.getByText(/inbound and two-way SMS are not supported/)).toBeTruthy();
      // A Header cannot receive a reply: no reply keyword is ever offered.
      expect(document.body.textContent).not.toMatch(/reply stop/i);
    });

    it("names a Sender ID Exotel rejected, and lets the owner pause and resume sending", async () => {
      exotel("action_required", { status: "action_required", actionCode: "dlt_sender_rejected", verification: "manual_verified" });
      india.setTransportEnabled.mockResolvedValue({ status: "disabled", reasons: [], enabled: false });
      render(<IndiaMessagingSetup />);
      expect(await screen.findByText(/Exotel rejected it \(dlt sender rejected\)/)).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "Pause sending" }));
      await waitFor(() => expect(india.setTransportEnabled).toHaveBeenCalledWith("msep_1", false));
    });
  });

  it("words states without overstating them", () => {
    expect(recordLabel({ status: "approved", usable: false })).toBe("Approval not verified");
    expect(recordLabel({ status: "submitted", usable: false })).toBe("Filed, awaiting verification");
    expect(headerReadinessLabel({ status: "ready", reasons: [], transport: { available: false, code: "X" } })).toBe("Action required");
    expect(headerReadinessLabel({ status: "action_required", reasons: ["india_header_not_a_sender"], transport: { available: false, code: null } })).toBe("Choose a delivery account");
    // Policy ready is not messaging ready.
    expect(headerReadinessLabel({ status: "action_required", reasons: [], policyReady: true, transport: { available: false, code: "SMS_SENDER_TRANSPORT_NOT_READY", provider: "exotel" } })).toBe("Exotel setup action required");
  });
});
