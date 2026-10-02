import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReleasingNumbers } from "@/features/phone-numbers/ReleasingNumbers";
import { LIFECYCLE_LABELS, releaseSentence } from "@/features/phone-numbers/phone-number-lifecycle";
import type { AcalysPhoneNumber, PhoneNumberLifecycle } from "@/types/acalys-phone-number";

const mocks = vi.hoisted(() => ({ list: vi.fn(), retryRelease: vi.fn() }));
vi.mock("@/lib/api/phone-numbers", () => ({ phoneNumbersApi: mocks }));

function numberRow(overrides: Partial<AcalysPhoneNumber> = {}): AcalysPhoneNumber {
  return {
    id: "pn_old", provider: "twilio", number: "+14155550199", label: "Old line", smsEnabled: false,
    revision: 2, status: "requires_setup", hasProviderCredentials: true,
    telephony: { status: "pending", failureCode: null },
    lifecycle: "release_blocked",
    release: { failureCode: "carrier_release_permission_denied", retryable: false },
    inboundTarget: { kind: "none" }, fallbackDestination: "",
    server: { url: "", timeoutSeconds: 20, credentialId: null, headers: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  mocks.list.mockReset();
  mocks.retryRelease.mockReset();
});

describe("numbers being released", () => {
  it("asks only for releasing numbers and renders nothing when there are none", async () => {
    mocks.list.mockResolvedValue([]);
    const { container } = render(<ReleasingNumbers refreshKey={1} canWrite />);
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(mocks.list.mock.calls[0]?.[1]).toEqual(["releasing", "release_blocked"]);
    expect(container.innerHTML).toBe("");
  });

  it("says what callers hear and why the release is stuck, and retries it", async () => {
    mocks.list.mockResolvedValue([numberRow()]);
    mocks.retryRelease.mockResolvedValue(numberRow({ lifecycle: "releasing", release: null }));
    render(<ReleasingNumbers refreshKey={1} canWrite />);

    expect(await screen.findByText("Release stuck")).toBeTruthy();
    expect(screen.getByText(/Calls to this number are rejected/)).toBeTruthy();
    expect(screen.getByText(/not allowed to change this number's call settings/)).toBeTruthy();
    // The closed code itself is never shown.
    expect(screen.queryByText(/carrier_release_permission_denied/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry release" }));
    await waitFor(() => expect(mocks.retryRelease).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Releasing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry release" })).toBeNull();
  });

  it("offers no retry without write permission or while Acalys is still trying", async () => {
    mocks.list.mockResolvedValue([numberRow(), numberRow({ id: "pn_two", lifecycle: "releasing", release: null })]);
    render(<ReleasingNumbers refreshKey={1} canWrite={false} />);
    expect(await screen.findByText("Release stuck")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry release" })).toBeNull();
  });

  it("shows a refused retry as an error and reloads the true state", async () => {
    mocks.list.mockResolvedValue([numberRow()]);
    mocks.retryRelease.mockRejectedValue(new Error("This number's release is already in progress."));
    render(<ReleasingNumbers refreshKey={1} canWrite />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry release" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already in progress");
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });
});

describe("lifecycle words", () => {
  it("has a label for every lifecycle and a generic sentence for an unknown release code", () => {
    const all: PhoneNumberLifecycle[] = ["connecting", "active", "action_required", "failing",
      "releasing", "release_blocked", "released", "unmanaged"];
    for (const lifecycle of all) expect(LIFECYCLE_LABELS[lifecycle].label).not.toBe("");
    const generic = releaseSentence("release_blocked", { failureCode: "something_new", retryable: false });
    expect(generic).toMatch(/has stopped trying/);
    expect(generic).not.toContain("something_new");
    expect(releaseSentence("releasing", { failureCode: "carrier_release_unavailable", retryable: true })).toMatch(/retrying/);
  });
});
