import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImportPhoneNumberModal } from "@/features/phone-numbers/ImportPhoneNumberModal";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";

const mocks = vi.hoisted(() => ({ list: vi.fn(), register: vi.fn(), update: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/api/phone-numbers", () => ({ phoneNumbersApi: mocks }));
const row: AcalysPhoneNumber = { id: "pn_server", provider: "twilio", number: "+14155550123", label: "Support",
  smsEnabled: false, revision: 1, status: "requires_setup", hasProviderCredentials: true,
  telephony: { status: "not_provisioned", failureCode: null },
  inboundTarget: { kind: "none" }, fallbackDestination: "",
  server: { url: "", timeoutSeconds: 20, credentialId: null, headers: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };

beforeEach(() => { mocks.list.mockResolvedValue([]); });
function fillTwilio() {
  fireEvent.click(screen.getByRole("button", { name: "Import Twilio" }));
  fireEvent.change(screen.getByLabelText("Twilio Phone Number"), { target: { value: "+14155550123" } });
  fireEvent.change(screen.getByLabelText("Twilio Account SID"), { target: { value: `AC${"a".repeat(32)}` } });
  fireEvent.change(screen.getByLabelText("Twilio Auth Token"), { target: { value: "provider-secret" } });
}

describe("Phone number backend integration", () => {
  it("does not invent a free telephone number", () => {
    const create = vi.fn();
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={create} />);
    fireEvent.change(screen.getByLabelText("Area Code"), { target: { value: "415" } });
    const button = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
  });

  it("sends provider credentials only in the request and waits for server success", async () => {
    let finish!: () => void;
    const create = vi.fn<(input: unknown, key: string) => Promise<void>>(() => new Promise<void>((resolve) => { finish = resolve; }));
    const close = vi.fn();
    const storage = vi.spyOn(Storage.prototype, "setItem");
    render(<ImportPhoneNumberModal onClose={close} onCreate={create} />);
    fillTwilio();
    fireEvent.click(screen.getByRole("button", { name: "Import from Twilio" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toMatchObject({ provider: "twilio", authToken: "provider-secret" });
    expect(close).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps failed import open and reuses the operation identity for retry", async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error("Connection interrupted")).mockResolvedValueOnce(undefined);
    const close = vi.fn();
    render(<ImportPhoneNumberModal onClose={close} onCreate={create} />);
    fillTwilio();
    fireEvent.click(screen.getByRole("button", { name: "Import from Twilio" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Connection interrupted"));
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Import from Twilio" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]?.[1]).toBe(create.mock.calls[1]?.[1]);
  });

  it("ignores browser-local records and retains a server row when deletion fails", async () => {
    mocks.list.mockResolvedValue([row]);
    mocks.remove.mockRejectedValue(new Error("Deletion rejected"));
    const storage = vi.spyOn(Storage.prototype, "getItem");
    const { result } = renderHook(() => usePhoneNumbers());
    await waitFor(() => expect(result.current.numbers).toEqual([row]));
    await act(async () => { await expect(result.current.deleteNumber(row)).rejects.toThrow("Deletion rejected"); });
    expect(result.current.numbers).toEqual([row]);
    expect(result.current.error).toBe("Deletion rejected");
    expect(storage.mock.calls.filter(([key]) => key === "acalys.phone-numbers.v1")).toEqual([]);
  });

  it("prevents an older reload from overwriting a committed mutation", async () => {
    mocks.list.mockResolvedValueOnce([row]);
    const { result } = renderHook(() => usePhoneNumbers());
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    let finish!: (rows: AcalysPhoneNumber[]) => void;
    mocks.list.mockImplementationOnce(() => new Promise<AcalysPhoneNumber[]>((resolve) => { finish = resolve; }));
    act(() => result.current.reload());
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    const updated = { ...row, revision: 2, label: "Updated" };
    mocks.update.mockResolvedValue(updated);
    mocks.list.mockResolvedValue([updated]);
    await act(async () => { await result.current.updateNumber(row, { label: "Updated" }); });
    await act(async () => finish([row]));
    await waitFor(() => expect(result.current.numbers).toEqual([updated]));
  });
});
