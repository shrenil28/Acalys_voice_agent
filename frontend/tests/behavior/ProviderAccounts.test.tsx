import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProviderAccountsPanel } from "@/features/phone-numbers/ProviderAccountsPanel";
import { buildAccountCredentials, accountCredentialFields } from "@/features/phone-numbers/provider-account-fields";
import { summarizeAccount } from "@/features/phone-numbers/provider-account-health";
import { AcalysApiError } from "@/lib/api/client";
import type { TelephonyProviderAccount, TelephonyProviderAccountHealth } from "@/types/telephony-provider-account";

const api = vi.hoisted(() => ({ list: vi.fn(), health: vi.fn(), verify: vi.fn(), rotate: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/api/telephony-provider-accounts", () => ({ providerAccountsApi: api }));

function account(overrides: Partial<TelephonyProviderAccount> = {}): TelephonyProviderAccount {
  return {
    id: "telacct_1", provider: "vonage", name: "Vonage India", secretVersion: 1, hasCredentials: true,
    verificationStatus: "verified", verifiedAt: "2026-09-29T10:00:00.000Z", verificationCheckedAt: "2026-09-29T10:00:00.000Z",
    verificationFailureCode: null, secretRotatedAt: "2026-09-29T10:00:00.000Z", createdAt: "2026-09-29T10:00:00.000Z", updatedAt: "2026-09-29T10:00:00.000Z",
    ...overrides,
  };
}
function health(overrides: Partial<TelephonyProviderAccountHealth> = {}): TelephonyProviderAccountHealth {
  return {
    accountId: "telacct_1", provider: "vonage",
    numbers: { total: 2, ready: 2, pending: 0, requiresSetup: 0, failed: 0, notProvisioned: 0 },
    application: { status: "ready", failureCode: null }, outbound: null, inboundTrunk: { status: "ready" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue([account()]);
  api.health.mockResolvedValue([health()]);
});
afterEach(cleanup);

describe("What a customer is told about a carrier account", () => {
  it("calls a fully working account healthy", () => {
    const summary = summarizeAccount(account(), health());
    expect(summary.tone).toBe("ok");
    expect(summary.headline).toBe("Healthy");
  });

  it("says what to do when the carrier rejected the credentials, and when outbound needs the SIP trunk", () => {
    const rejected = summarizeAccount(account({ verificationStatus: "failed", verificationFailureCode: "provider_rejected_credentials" }), health());
    expect(rejected.tone).toBe("attention");
    expect(rejected.items[0]!.text).toContain("Replace them");
    const outbound = summarizeAccount(account(), health({ outbound: { status: "failed", failureCode: "vonage_sip_trunk_required" } }));
    expect(outbound.headline).toBe("Action needed");
    expect(outbound.items.find((item) => item.area === "Outbound calling")!.text).toContain("SIP trunk");
  });

  it("keeps an Acalys-side fault distinct from something the customer can fix, and never shows a raw code", () => {
    const fault = summarizeAccount(account(), health({ application: { status: "failed", failureCode: "carrier_request_refused" } }));
    expect(fault.tone).toBe("error");
    expect(fault.headline).toBe("Problem on our side");
    const unknown = summarizeAccount(account(), health({ application: { status: "degraded", failureCode: "some_code_nobody_wrote" } }));
    expect(JSON.stringify(unknown)).not.toContain("some_code_nobody_wrote");
    const drift = summarizeAccount(account(), health({ application: { status: "degraded", failureCode: "drift:fallback_url" } }));
    expect(drift.tone).toBe("pending");
  });

  it("counts numbers that are not yet connected", () => {
    const summary = summarizeAccount(account(), health({ numbers: { total: 4, ready: 2, pending: 1, requiresSetup: 1, failed: 0, notProvisioned: 0 } }));
    const numbers = summary.items.find((item) => item.area === "Numbers")!;
    expect(numbers.tone).toBe("attention");
    expect(numbers.text).toContain("2 of 4 connected");
  });
});

describe("Replacing a carrier account's credentials", () => {
  it("needs every field, and sends Vonage's optional SIP trunk only when it is complete", () => {
    const base = { apiKey: "a1b2c3d4", apiSecret: "secret-value", signatureSecret: "signature-secret-0123" };
    expect(buildAccountCredentials("vonage", base)).toEqual({ ok: true, credentials: base });
    expect(buildAccountCredentials("vonage", { ...base, signatureSecret: "" })).toMatchObject({ ok: false });
    const trunk = { "sipTrunk.domain": "acme-voice", "sipTrunk.region": "us", "sipTrunk.username": "acme.trunk", "sipTrunk.password": "Trunk-Passw0rd-1234" };
    expect(buildAccountCredentials("vonage", { ...base, ...trunk })).toEqual({
      ok: true,
      credentials: { ...base, sipTrunk: { domain: "acme-voice", region: "us", username: "acme.trunk", password: "Trunk-Passw0rd-1234" } },
    });
    const half = buildAccountCredentials("vonage", { ...base, "sipTrunk.domain": "acme-voice" });
    expect(half).toMatchObject({ ok: false });
    expect(JSON.stringify(half)).not.toContain("acme-voice");
    expect(accountCredentialFields("no-such-carrier")).toBeNull();
    expect(buildAccountCredentials("no-such-carrier", {})).toMatchObject({ ok: false });
  });

  it("builds ports and address lists as the API expects them", () => {
    const values = {
      host: "pbx.example.com", port: "5061", transport: "tls", signallingAddresses: "203.0.113.10, 198.51.100.0/24",
      inboundUsername: "acalys-in", inboundPassword: "Inbound-Passw0rd-1234", outboundUsername: "acalys-out", outboundPassword: "Outbound-Passw0rd-5678",
    };
    expect(buildAccountCredentials("asterisk", values)).toMatchObject({
      ok: true, credentials: { port: 5061, signallingAddresses: ["203.0.113.10", "198.51.100.0/24"], transport: "tls" },
    });
  });
});

describe("The provider accounts panel", () => {
  it("lists each account with its health, without ever showing a credential", async () => {
    render(<ProviderAccountsPanel canWrite />);
    const card = await screen.findByRole("region", { name: "Vonage India" });
    expect(within(card).getByText("Healthy")).toBeTruthy();
    expect(card.textContent).toContain("2 of 2 numbers are connected");
    expect(card.textContent).not.toMatch(/secret|password|token/i);
  });

  it("checks credentials and shows the fresh verdict", async () => {
    const failed = account({ verificationStatus: "failed", verificationFailureCode: "provider_rejected_credentials" });
    api.verify.mockResolvedValue(failed);
    // What the server reports once the check has been recorded.
    api.list.mockResolvedValueOnce([account()]).mockResolvedValue([failed]);
    render(<ProviderAccountsPanel canWrite />);
    fireEvent.click(await screen.findByRole("button", { name: "Check credentials" }));
    await waitFor(() => expect(api.verify).toHaveBeenCalledWith("telacct_1"));
    expect((await screen.findByRole("region", { name: "Vonage India" })).textContent).toContain("The carrier rejected these credentials");
  });

  it("replaces credentials through the form and shows the API's refusal without keeping the values", async () => {
    api.rotate.mockRejectedValueOnce(new AcalysApiError(422, "TELEPHONY_PROVIDER_CREDENTIALS_REJECTED", "The carrier rejected the replacement credentials, so the current credentials were left in place."));
    render(<ProviderAccountsPanel canWrite />);
    fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API Key"), { target: { value: "a1b2c3d4" } });
    fireEvent.change(within(dialog).getByLabelText("API Secret"), { target: { value: "new-secret-value" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Replace credentials" }));
    // The signature secret was left empty: refused before anything is sent.
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Enter Signature Secret");
    expect(api.rotate).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Signature Secret"), { target: { value: "signature-secret-0123" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Replace credentials" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("current credentials were left in place");
    expect(api.rotate).toHaveBeenCalledWith("telacct_1", "vonage", { apiKey: "a1b2c3d4", apiSecret: "new-secret-value", signatureSecret: "signature-secret-0123" });
    // Second attempt succeeds and closes the dialog.
    api.rotate.mockResolvedValueOnce(account({ secretVersion: 2 }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Replace credentials" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for confirmation before deleting, and shows why an account in use cannot be removed", async () => {
    api.remove.mockRejectedValue(new AcalysApiError(409, "TELEPHONY_PROVIDER_ACCOUNT_IN_USE", "Phone numbers still use this account. Delete them and let carrier teardown finish first."));
    render(<ProviderAccountsPanel canWrite />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete account" }));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Phone numbers still use this account");
    expect(screen.getByRole("region", { name: "Vonage India" })).toBeTruthy();
  });

  it("offers no changes to someone who cannot write, and says so plainly when there are no accounts", async () => {
    render(<ProviderAccountsPanel canWrite={false} />);
    await screen.findByRole("region", { name: "Vonage India" });
    expect(screen.queryByRole("button", { name: "Check credentials" })).toBeNull();
    cleanup();
    api.list.mockResolvedValue([]);
    api.health.mockResolvedValue([]);
    render(<ProviderAccountsPanel canWrite />);
    expect(await screen.findByText(/No provider accounts yet/)).toBeTruthy();
  });

  it("reports a load failure and can retry", async () => {
    api.list.mockRejectedValueOnce(new Error("accounts unavailable"));
    render(<ProviderAccountsPanel canWrite />);
    expect((await screen.findByRole("alert")).textContent).toContain("accounts unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Vonage India" })).toBeTruthy();
  });
});
