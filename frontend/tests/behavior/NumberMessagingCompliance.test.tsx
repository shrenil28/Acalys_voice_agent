import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

/** SMS phase 2: a number's messaging readiness, in words that never claim legal compliance. */

const messaging = vi.hoisted(() => ({ endpointsForNumber: vi.fn() }));
vi.mock("@/lib/api/messaging", () => ({ messagingApi: messaging }));

const { NumberMessagingCompliance, READINESS, registrationStatusLabel } = await import("@/features/phone-numbers/NumberMessagingCompliance");

const endpoint = (status: string, registrations: unknown[] = [], active = true) => ({
  id: "msep_1", kind: "e164", address: "+14155550100", country: "US", provider: "twilio", phoneNumberId: "pn", active,
  messagingCompliance: { status, reasons: [], jurisdiction: "US", policy: { id: "us-sms", version: "x", enforcement: "enforced" }, suppressionPolicy: "organization_recipient", registrations: [], route: "10dlc", requirements: [], grace: false },
  registrations,
});
const registration = (values: Record<string, unknown>) => ({
  id: "mreg_1", type: "us_a2p_campaign", jurisdiction: "US", label: "Reminders", status: "approved", source: "manual_verified",
  verified: true, usable: true, externalRegistrationId: null, expiresAt: null, ...values,
});

// No mockReset in beforeEach: the config clears and restores mocks, and a reset there makes Vitest
// report a rejection the component handled as the test's own failure.
afterEach(cleanup);

describe("a number's messaging compliance", () => {
  it("says the legacy policy is in effect, never that the number is compliant", async () => {
    messaging.endpointsForNumber.mockResolvedValue({ items: [endpoint("legacy")] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText("Legacy policy")).not.toBeNull();
    expect(screen.getByText(/Opt-outs are always enforced/)).not.toBeNull();
    expect(messaging.endpointsForNumber).toHaveBeenCalledWith("pn", expect.any(AbortSignal));
    for (const readiness of Object.values(READINESS)) {
      expect(`${readiness.label} ${readiness.description}`).not.toMatch(/\bcompliant\b|certified|fully verified/i);
    }
  });

  it("lists the registrations the number relies on, and shows an unverified approval as unverified", async () => {
    messaging.endpointsForNumber.mockResolvedValue({ items: [endpoint("pending", [
      registration({ id: "mreg_a", label: "Brand", type: "us_a2p_brand" }),
      registration({ id: "mreg_b", label: "Campaign", status: "pending", verified: false, usable: false, source: "external_portal" }),
    ])] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText("Registration pending")).not.toBeNull();
    expect(screen.getByText("US A2P brand")).not.toBeNull();
    expect(screen.getByText("Registration approved")).not.toBeNull();
    expect(screen.getByText("Pending")).not.toBeNull();
    expect(registrationStatusLabel({ status: "approved", verified: false })).toBe("Approval not verified");
  });

  it("prefers the number's active sender", async () => {
    messaging.endpointsForNumber.mockResolvedValue({ items: [endpoint("blocked", [], false), endpoint("ready")] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText("Messaging ready")).not.toBeNull();
  });

  it("says when replies to the number cannot reach Acalys yet, and when they could not be confirmed", async () => {
    messaging.endpointsForNumber.mockResolvedValue({ items: [{ ...endpoint("pending"), inboundRoute: { status: "pending", failureCode: null } }] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText(/replies \(including STOP\) reach it\. It can send texts once that is confirmed/)).not.toBeNull();
    cleanup();
    messaging.endpointsForNumber.mockResolvedValue({ items: [{ ...endpoint("blocked"), inboundRoute: { status: "failed", failureCode: "assignment_not_applied" } }] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText(/could not confirm that replies to this number/)).not.toBeNull();
    cleanup();
    messaging.endpointsForNumber.mockResolvedValue({ items: [{ ...endpoint("ready"), inboundRoute: { status: "confirmed", failureCode: null } }] });
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect(await screen.findByText("Messaging ready")).not.toBeNull();
    expect(screen.queryByText(/replies/)).toBeNull();
  });

  it("reports a failed read instead of guessing", async () => {
    messaging.endpointsForNumber.mockRejectedValue(new Error("Network down"));
    render(<NumberMessagingCompliance phoneNumberId="pn" />);
    expect((await screen.findByRole("alert")).textContent).toBe("Network down");
    expect(screen.queryByText(/Legacy policy|Messaging ready/)).toBeNull();
  });
});
