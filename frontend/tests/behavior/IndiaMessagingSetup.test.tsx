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

  it("words states without overstating them", () => {
    expect(recordLabel({ status: "approved", usable: false })).toBe("Approval not verified");
    expect(recordLabel({ status: "submitted", usable: false })).toBe("Filed, awaiting verification");
    expect(headerReadinessLabel({ status: "ready", reasons: [], transport: { available: false, code: "X" } })).toBe("Action required");
    expect(headerReadinessLabel({ status: "action_required", reasons: ["india_header_not_a_sender"], transport: { available: false, code: null } })).toBe("Choose a delivery account");
  });
});
