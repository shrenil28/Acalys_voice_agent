import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AcalysApiError } from "@/lib/api/client";

/** SMS phase 3A: the US messaging setup screen renders the backend's answers and asks before it spends. */

const navigation = vi.hoisted(() => ({ endpoint: "msep_long" as string | null }));
vi.mock("next/navigation", () => ({ useSearchParams: () => ({ get: () => navigation.endpoint }) }));

const messaging = vi.hoisted(() => ({ endpoints: vi.fn(), endpointsForNumber: vi.fn() }));
vi.mock("@/lib/api/messaging", () => ({ messagingApi: messaging }));

const us = vi.hoisted(() => ({
  requirements: vi.fn(), businessProfiles: vi.fn(), brands: vi.fn(), campaigns: vi.fn(), tollFree: vi.fn(), sync: vi.fn(),
  useCases: vi.fn(), createCampaign: vi.fn(), updateCampaign: vi.fn(), submitCampaign: vi.fn(), attachSender: vi.fn(),
  createTollFree: vi.fn(), updateTollFree: vi.fn(), submitTollFree: vi.fn(), reconcile: vi.fn(),
}));
vi.mock("@/lib/api/us-messaging", () => ({ usMessagingApi: us, actionKey: () => "key-1" }));

const { UsMessagingSetup, lifecycleLabel } = await import("@/features/phone-numbers/UsMessagingSetup");

const lifecycle = (values: Record<string, unknown> = {}) => ({
  registrationId: "mreg_1", status: "approved", statusCode: "X", source: "provider_api", verified: true, usable: true,
  providerStatus: null, providerErrorCodes: [], lastReconciledAt: null, ...values,
});
const endpoint = (values: Record<string, unknown> = {}) => ({
  id: "msep_long", kind: "e164", address: "+14155550111", country: "US", provider: "twilio", providerAccountId: "telacct_1",
  senderClass: "long_code", phoneNumberId: "pn_1", active: true, registrations: [],
  messagingCompliance: {
    status: "action_required", reasons: [], jurisdiction: "US", policy: null, suppressionPolicy: "organization_recipient", registrations: [],
    route: "10dlc", grace: false,
    requirements: [
      { type: "us_a2p_brand", status: "met", registrationId: "mreg_b", reasons: [] },
      { type: "us_a2p_campaign", status: "missing", registrationId: null, reasons: [] },
      { type: "endpoint_assignment", status: "missing", registrationId: null, reasons: [] },
    ],
  },
  ...values,
});
const draftCampaign = { ...lifecycle({ status: "draft", verified: false, usable: false, source: "external_portal" }), id: "usca_1", providerAccountId: "telacct_1", brandId: "usbr_1", useCase: "ACCOUNT_NOTIFICATION", campaignSid: null, messagingServiceSid: null, serviceUsesSenderWebhook: null, description: null, messageFlow: null, messageSamples: [], hasEmbeddedLinks: null, hasEmbeddedPhone: null, privacyPolicyUrl: null, termsAndConditionsUrl: null, origin: "acalys", senders: [], lastOperation: null };

function serve(overrides: { endpoints?: unknown[]; campaigns?: unknown[] } = {}) {
  us.requirements.mockResolvedValue({ policy: { id: "us-sms", version: "2026-10-03.1", enforcement: "enforced" }, existingSenderGraceUntil: null, enumerations: { useCaseCategories: [], optInType: [], businessType: [], businessRegistrationAuthority: [] } });
  messaging.endpoints.mockResolvedValue({ items: overrides.endpoints ?? [endpoint()] });
  us.businessProfiles.mockResolvedValue({ items: [] });
  us.brands.mockResolvedValue({ items: [{ ...lifecycle(), id: "usbr_1", providerAccountId: "telacct_1", brandType: "STANDARD", tcrBrandId: "BTCR1", origin: "discovered" }] });
  us.campaigns.mockResolvedValue({ items: overrides.campaigns ?? [draftCampaign] });
  us.tollFree.mockResolvedValue({ items: [] });
  us.useCases.mockResolvedValue({ brandId: "usbr_1", useCases: ["2FA"] });
}

afterEach(cleanup);

describe("US messaging setup", () => {
  it("shows the backend's checklist and the brand's review, in words that never claim compliance", async () => {
    serve();
    render(<UsMessagingSetup />);
    expect(await screen.findByText("US messaging setup")).not.toBeNull();
    expect(screen.getByText("A2P brand")).not.toBeNull();
    expect(screen.getAllByText("Not started")).toHaveLength(2);
    expect(screen.getByText("Registration approved")).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/\bcompliant\b|legally|certified/i);
    for (const status of ["draft", "action_required", "submitted", "pending", "approved", "rejected", "suspended", "expired", "cancelled"] as const) {
      expect(lifecycleLabel({ status, verified: true })).not.toMatch(/compliant/i);
    }
    expect(lifecycleLabel({ status: "approved", verified: false })).toBe("Approval not verified");
  });

  it("submits a campaign only after the fees are acknowledged, with a fresh key", async () => {
    serve();
    us.submitCampaign.mockResolvedValue({});
    render(<UsMessagingSetup />);
    const submit = await screen.findByRole("button", { name: "Submit campaign" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await userEvent.click(screen.getByLabelText(/incurs the provider's registration fees/));
    expect(submit.disabled).toBe(false);
    await userEvent.click(submit);
    await waitFor(() => expect(us.submitCampaign).toHaveBeenCalledWith("usca_1", true, "key-1"));
  });

  it("shows the server's field problems when it refuses a submission", async () => {
    serve();
    us.submitCampaign.mockRejectedValue(new AcalysApiError(422, "US_A2P_CAMPAIGN_INCOMPLETE", "This campaign is not complete enough to submit.", {
      problems: [{ field: "privacyPolicyUrl", code: "required" }],
    }));
    render(<UsMessagingSetup />);
    await userEvent.click(await screen.findByLabelText(/incurs the provider's registration fees/));
    await userEvent.click(screen.getByRole("button", { name: "Submit campaign" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/not complete enough[\s\S]*privacyPolicyUrl: required/);
  });

  it("finds registrations in the number's own provider account, and says when a sender is inside its grace period", async () => {
    serve({ endpoints: [endpoint({ messagingCompliance: { ...endpoint().messagingCompliance, grace: true } })], campaigns: [] });
    us.sync.mockResolvedValue({});
    render(<UsMessagingSetup />);
    expect(await screen.findByText(/sent texts before registration was required/)).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Find registrations in my provider account" }));
    await waitFor(() => expect(us.sync).toHaveBeenCalledWith("telacct_1"));
  });
});
