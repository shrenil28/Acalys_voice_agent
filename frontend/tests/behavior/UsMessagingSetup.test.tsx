import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AcalysApiError } from "@/lib/api/client";

/**
 * SMS phase 3A/3B: the US messaging setup screen renders the backend's answers and asks before it
 * spends -- and shapes itself by what the sender's provider declares it can do, never by its name.
 */

const navigation = vi.hoisted(() => ({ endpoint: "msep_long" as string | null }));
vi.mock("next/navigation", () => ({ useSearchParams: () => ({ get: () => navigation.endpoint }) }));

const messaging = vi.hoisted(() => ({ endpoints: vi.fn(), endpointsForNumber: vi.fn(), reconcileInboundRoute: vi.fn() }));
vi.mock("@/lib/api/messaging", () => ({ messagingApi: messaging }));

const us = vi.hoisted(() => ({
  requirements: vi.fn(), businessProfiles: vi.fn(), brands: vi.fn(), campaigns: vi.fn(), tollFree: vi.fn(), sync: vi.fn(),
  useCases: vi.fn(), createCampaign: vi.fn(), updateCampaign: vi.fn(), submitCampaign: vi.fn(), attachSender: vi.fn(),
  createTollFree: vi.fn(), updateTollFree: vi.fn(), submitTollFree: vi.fn(), reconcile: vi.fn(),
  createBrand: vi.fn(), updateBrand: vi.fn(), submitBrand: vi.fn(), requestBrandOtp: vi.fn(), verifyBrandOtp: vi.fn(),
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

/** A provider shaped as a messaging-service, console-brand provider is. */
const containerProvider = {
  capabilities: {
    businessProfile: "discover", brandRegistration: "console_only", soleProprietorVerification: "not_supported", campaignRegistration: "api",
    campaignContainer: "messaging_service", campaignReference: "none", campaignTermsAcknowledgement: false, senderAssignment: "api",
    tollFreeVerification: "api", tollFreeBusinessIdentity: "business_profile", tollFreeReference: "external_reference_id",
  },
  requirements: {
    tollFree: { useCaseCategories: { values: ["ACCOUNT_NOTIFICATIONS", "CUSTOMER_CARE"], min: 1, max: 14 }, optIn: { kind: "type", values: ["WEB_FORM"] },
      messageVolume: null, businessRegistrationAuthority: ["EIN"], businessRegistrationRequired: "except_sole_proprietor", notificationEmailRequired: true,
      additionalInformationRequired: false },
    brand: null, campaign: { sampleCount: { min: 2, max: 5 } },
  },
};
/** A provider shaped as a direct-assignment, API-brand provider is -- under a name the screen has never seen. */
const directProvider = {
  capabilities: {
    ...containerProvider.capabilities, brandRegistration: "api", soleProprietorVerification: "otp", campaignContainer: "none",
    campaignReference: "reference_id", campaignTermsAcknowledgement: true, tollFreeBusinessIdentity: "contact_and_address", tollFreeReference: "none",
  },
  requirements: {
    tollFree: { useCaseCategories: { values: ["Appointments", "2FA"], min: 1, max: 1 }, optIn: { kind: "workflow", maxLength: 500 },
      messageVolume: ["10", "1,000"], businessRegistrationAuthority: null, businessRegistrationRequired: "always", notificationEmailRequired: false,
      additionalInformationRequired: true },
    brand: { entityTypes: ["PRIVATE_PROFIT", "SOLE_PROPRIETOR"], stockExchanges: ["NONE"], altBusinessIdTypes: ["NONE"] },
    campaign: { sampleCount: { min: 1, max: 5 } },
  },
};

function serve(overrides: { endpoints?: unknown[]; campaigns?: unknown[]; brands?: unknown[]; tollFree?: unknown[] } = {}) {
  us.requirements.mockResolvedValue({
    policy: { id: "us-sms", version: "2026-10-03.1", enforcement: "enforced" }, existingSenderGraceUntil: null,
    providerCapabilities: { twilio: containerProvider.capabilities, "acme-sms": directProvider.capabilities },
    providerRequirements: { twilio: containerProvider.requirements, "acme-sms": directProvider.requirements },
  });
  messaging.endpoints.mockResolvedValue({ items: overrides.endpoints ?? [endpoint()] });
  us.businessProfiles.mockResolvedValue({ items: [] });
  us.brands.mockResolvedValue({ items: overrides.brands ?? [{ ...lifecycle(), id: "usbr_1", providerAccountId: "telacct_1", brandType: "STANDARD", tcrBrandId: "BTCR1", origin: "discovered", brandRegistrationSid: "BN1", identityStatus: null, draft: null, otp: null }] });
  us.campaigns.mockResolvedValue({ items: overrides.campaigns ?? [draftCampaign] });
  us.tollFree.mockResolvedValue({ items: overrides.tollFree ?? [] });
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
    // A provider that registers brands in its own console: no brand form here.
    expect(screen.queryByText("New brand")).toBeNull();
    expect(screen.getByText(/Register your brand in your provider's console/)).not.toBeNull();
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

  describe("for a provider that takes brands by API and assigns senders directly", () => {
    const direct = (values: Record<string, unknown> = {}) => endpoint({ provider: "acme-sms", providerAccountId: "telacct_9", ...values });
    const directCampaign = { ...draftCampaign, providerAccountId: "telacct_9", campaignContainer: "none" };

    it("drafts and registers a brand here, asking for the fee first", async () => {
      serve({ endpoints: [direct()], brands: [], campaigns: [] });
      us.createBrand.mockResolvedValue({});
      render(<UsMessagingSetup />);
      expect(await screen.findByText("New brand")).not.toBeNull();
      await userEvent.type(screen.getByLabelText("Brand name"), "Example Clinic");
      await userEvent.type(screen.getByLabelText("Tax ID (EIN)"), "12-3456789");
      await userEvent.click(screen.getByRole("button", { name: "Save brand draft" }));
      await waitFor(() => expect(us.createBrand).toHaveBeenCalledWith(expect.objectContaining({
        providerAccountId: "telacct_9", entityType: "PRIVATE_PROFIT", displayName: "Example Clinic", ein: "12-3456789", country: "US",
      })));
    });

    it("registers a drafted brand only after the fee is acknowledged", async () => {
      serve({ endpoints: [direct()], campaigns: [], brands: [{ ...lifecycle({ status: "draft", verified: false, usable: false }), id: "usbr_9", providerAccountId: "telacct_9",
        brandType: "PRIVATE_PROFIT", tcrBrandId: null, origin: "acalys", brandRegistrationSid: null, identityStatus: null,
        draft: { entityType: "PRIVATE_PROFIT", displayName: "Example Clinic", einMasked: "••••6789", mobilePhoneMasked: null }, otp: null }] });
      us.submitBrand.mockResolvedValue({});
      render(<UsMessagingSetup />);
      const register = await screen.findByRole("button", { name: "Register brand" }) as HTMLButtonElement;
      expect(register.disabled).toBe(true);
      await userEvent.click(screen.getByLabelText(/incurs the provider's brand fee/));
      await userEvent.click(register);
      await waitFor(() => expect(us.submitBrand).toHaveBeenCalledWith("usbr_9", true, "key-1"));
    });

    it("verifies a sole proprietor by the PIN the provider texts", async () => {
      serve({ endpoints: [direct()], campaigns: [], brands: [{ ...lifecycle({ status: "pending", usable: false }), id: "usbr_sp", providerAccountId: "telacct_9",
        brandType: "SOLE_PROPRIETOR", tcrBrandId: null, origin: "acalys", brandRegistrationSid: "b-sp", identityStatus: "PENDING",
        draft: { entityType: "SOLE_PROPRIETOR", displayName: "Jane Smith", einMasked: null, mobilePhoneMasked: "••••9876" }, otp: { requestedAt: "2026-10-04T10:00:00Z", status: "DELIVERED_HANDSET" } }] });
      us.verifyBrandOtp.mockResolvedValue({});
      render(<UsMessagingSetup />);
      expect(await screen.findByText(/texted to ••••9876/)).not.toBeNull();
      await userEvent.type(screen.getByLabelText("Verification PIN"), "123456");
      await userEvent.click(screen.getByRole("button", { name: "Verify" }));
      await waitFor(() => expect(us.verifyBrandOtp).toHaveBeenCalledWith("usbr_sp", "123456", "key-1"));
    });

    it("asks for the provider's campaign terms as well as the fees", async () => {
      serve({ endpoints: [direct()], campaigns: [directCampaign] });
      us.submitCampaign.mockResolvedValue({});
      render(<UsMessagingSetup />);
      const submit = await screen.findByRole("button", { name: "Submit campaign" }) as HTMLButtonElement;
      await userEvent.click(screen.getByLabelText(/incurs the provider's registration fees/));
      expect(submit.disabled).toBe(true);
      await userEvent.click(screen.getByLabelText(/accept the provider's terms/));
      await userEvent.click(submit);
      await waitFor(() => expect(us.submitCampaign).toHaveBeenCalledWith("usca_1", true, "key-1", true));
    });

    it("asks for the business's contact, one use case and the opt-in described -- the provider's own lists", async () => {
      serve({ endpoints: [direct({ id: "msep_tf", address: "+18005550123", senderClass: "toll_free",
        messagingCompliance: { ...endpoint().messagingCompliance, route: "toll_free", requirements: [] } })], campaigns: [] });
      us.createTollFree.mockResolvedValue({});
      render(<UsMessagingSetup />);
      expect(await screen.findByLabelText("Contact email")).not.toBeNull();
      expect(screen.queryByLabelText("Business profile")).toBeNull();
      expect(screen.queryByLabelText("Notification email")).toBeNull();
      const useCase = screen.getByLabelText("Use case") as HTMLSelectElement;
      expect([...useCase.options].map((option) => option.value)).toEqual(["", "Appointments", "2FA"]);
      await userEvent.selectOptions(useCase, "Appointments");
      await userEvent.type(screen.getByLabelText("How people opt in"), "Patients opt in on the booking form.");
      await userEvent.type(screen.getByLabelText("Contact email"), "ada@example.com");
      await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(us.createTollFree).toHaveBeenCalledWith(expect.objectContaining({
        endpointId: "msep_tf", useCaseCategories: ["Appointments"], optInWorkflow: "Patients opt in on the booking form.", contact: { contactEmail: "ada@example.com" },
      })));
      expect(us.createTollFree.mock.calls[0]![0]).not.toHaveProperty("optInType");
      expect(us.createTollFree.mock.calls[0]![0]).not.toHaveProperty("businessProfileId");
    });

    it("says when replies cannot reach Acalys yet, and checks the route on request", async () => {
      serve({ endpoints: [direct({ inboundRoute: { status: "pending", failureCode: null } })], campaigns: [] });
      messaging.reconcileInboundRoute.mockResolvedValue({ outcome: "confirmed" });
      render(<UsMessagingSetup />);
      expect(await screen.findByText(/Replies to this number \(including STOP\) must reach Acalys/)).not.toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Check messaging route" }));
      await waitFor(() => expect(messaging.reconcileInboundRoute).toHaveBeenCalledWith("msep_long"));
    });

    it("says plainly when the provider has no compliance integration at all", async () => {
      serve({ endpoints: [endpoint({ provider: "unknown-carrier" })], campaigns: [] });
      render(<UsMessagingSetup />);
      expect(await screen.findByText(/cannot manage messaging registrations with this number's provider/)).not.toBeNull();
      expect(screen.queryByText("Campaigns")).toBeNull();
    });
  });
});
