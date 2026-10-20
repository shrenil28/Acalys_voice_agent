import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImportPhoneNumberModal } from "@/features/phone-numbers/ImportPhoneNumberModal";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";
import type { PhoneNumberProviderCapabilities, ProviderCatalogEntry } from "@/lib/api/catalog";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";

const mocks = vi.hoisted(() => ({ list: vi.fn(), register: vi.fn(), update: vi.fn(), remove: vi.fn() }));
const catalogMocks = vi.hoisted(() => ({ fetchProviderCatalog: vi.fn() }));
vi.mock("@/lib/api/phone-numbers", () => ({ phoneNumbersApi: mocks }));
vi.mock("@/lib/api/catalog", () => ({ fetchProviderCatalog: catalogMocks.fetchProviderCatalog }));
const row: AcalysPhoneNumber = { id: "pn_server", provider: "twilio", number: "+14155550123", label: "Support",
  smsEnabled: false, revision: 1, status: "requires_setup", hasProviderCredentials: true,
  telephony: { status: "not_provisioned", failureCode: null }, lifecycle: "connecting", release: null,
  inboundTarget: { kind: "none" }, fallbackDestination: "",
  server: { url: "", timeoutSeconds: 20, credentialId: null, headers: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };

const available: PhoneNumberProviderCapabilities = {
  registration: { available: true, reasonCode: null },
  inboundVoice: true,
  outboundVoice: false,
  sms: false,
};
const unavailable: PhoneNumberProviderCapabilities = {
  registration: { available: false, reasonCode: "carrier_adapter_not_certified" },
  inboundVoice: false,
  outboundVoice: false,
  sms: false,
};
function catalogEntry(key: string, phoneNumberCapabilities: PhoneNumberProviderCapabilities): ProviderCatalogEntry {
  return {
    id: `provider_phone_${key}`,
    kind: "phone",
    key,
    name: key,
    capabilities: {},
    acceptsCredential: false,
    credentialFields: [],
    executable: false,
    selectable: false,
    phoneNumberCapabilities,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue([]);
  catalogMocks.fetchProviderCatalog.mockResolvedValue([
    catalogEntry("twilio", available),
    catalogEntry("vonage", unavailable),
    catalogEntry("telnyx", unavailable),
  ]);
});
async function fillTwilio() {
  fireEvent.click(screen.getByRole("button", { name: "Import Twilio" }));
  fireEvent.change(await screen.findByLabelText("Twilio Phone Number"), { target: { value: "+14155550123" } });
  fireEvent.change(screen.getByLabelText("Twilio Account SID"), { target: { value: `AC${"a".repeat(32)}` } });
  fireEvent.change(screen.getByLabelText("Twilio Auth Token"), { target: { value: "provider-secret" } });
}

describe("Phone number backend integration", () => {
  it("does not invent a free telephone number when the server has no capability", async () => {
    const create = vi.fn();
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={create} />);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("not enabled"));
    expect(screen.queryByLabelText("Area Code")).toBeNull();
    const button = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
  });

  it("says, where a number is connected, that Acalys is not an emergency-calling service", async () => {
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(await screen.findByText(/not an emergency-calling service/)).toBeTruthy();
  });

  it("sends provider credentials only in the request and waits for server success", async () => {
    let finish!: () => void;
    const create = vi.fn<(input: unknown, key: string) => Promise<void>>(() => new Promise<void>((resolve) => { finish = resolve; }));
    const close = vi.fn();
    const storage = vi.spyOn(Storage.prototype, "setItem");
    render(<ImportPhoneNumberModal onClose={close} onCreate={create} />);
    await fillTwilio();
    expect(screen.queryByLabelText("SMS enabled")).toBeNull();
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
    await fillTwilio();
    fireEvent.click(screen.getByRole("button", { name: "Import from Twilio" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Connection interrupted"));
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Import from Twilio" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]?.[1]).toBe(create.mock.calls[1]?.[1]);
  });

  it("imports a Telnyx number with both its API key and its signing public key", async () => {
    catalogMocks.fetchProviderCatalog.mockResolvedValueOnce([catalogEntry("telnyx", available)]);
    const create = vi.fn<(input: unknown, key: string) => Promise<void>>(async () => undefined);
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={create} />);
    fireEvent.click(screen.getByRole("button", { name: "Import Telnyx" }));
    fireEvent.change(await screen.findByLabelText("Telnyx Phone Number"), { target: { value: "+14155550123" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: " KEY0123456789abcdefghij " } });
    const submit = screen.getByRole("button", { name: "Import from Telnyx" }) as HTMLButtonElement;
    // Without the public key Acalys could never verify the number's call events.
    expect(submit.disabled).toBe(true);
    expect((screen.getByLabelText("API Key") as HTMLInputElement).type).toBe("password");
    fireEvent.change(screen.getByLabelText("Public Key"), { target: { value: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      provider: "telnyx",
      number: "+14155550123",
      apiKey: "KEY0123456789abcdefghij",
      publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      smsEnabled: false,
    });
  });

  it("imports a Plivo number through its declared credential fields", async () => {
    catalogMocks.fetchProviderCatalog.mockResolvedValueOnce([catalogEntry("plivo", available)]);
    const create = vi.fn<(input: unknown, key: string) => Promise<void>>(async () => undefined);
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={create} />);
    fireEvent.click(screen.getByRole("button", { name: "Import Plivo" }));
    fireEvent.change(await screen.findByLabelText("Plivo Phone Number"), { target: { value: "+918012345678" } });
    fireEvent.change(screen.getByLabelText("Auth ID"), { target: { value: " MA2025RK4E639VJFZAGV " } });
    const submit = screen.getByRole("button", { name: "Import from Plivo" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const token = screen.getByLabelText("Auth Token") as HTMLInputElement;
    expect(token.type).toBe("password");
    fireEvent.change(token, { target: { value: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toEqual({
      provider: "plivo", number: "+918012345678", label: "", smsEnabled: false,
      authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM",
    });
  });

  it("imports a Vobiz number, telling the customer to turn on callback signing", async () => {
    catalogMocks.fetchProviderCatalog.mockResolvedValueOnce([catalogEntry("vobiz", available)]);
    const create = vi.fn<(input: unknown, key: string) => Promise<void>>(async () => undefined);
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={create} />);
    fireEvent.click(screen.getByRole("button", { name: "Import Vobiz" }));
    fireEvent.change(await screen.findByLabelText("Vobiz Phone Number"), { target: { value: "+918012345678" } });
    fireEvent.change(screen.getByLabelText("Auth ID"), { target: { value: "MA_PU0XU668" } });
    const token = screen.getByLabelText("Auth Token") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(document.body.textContent).toContain("callback credentials are set in its console");
    fireEvent.change(token, { target: { value: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" } });
    fireEvent.click(screen.getByRole("button", { name: "Import from Vobiz" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toEqual({
      provider: "vobiz", number: "+918012345678", label: "", smsEnabled: false,
      authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM",
    });
  });

  it("lists the Indian carriers in the rail, and hides their forms until the server offers them", async () => {
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={vi.fn()} />);
    for (const name of ["Import Exotel", "Import Vobiz", "Import Plivo", "Import Cloudonix", "Connect Asterisk"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "Import Exotel" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBeTruthy());
    expect(screen.queryByLabelText("Exotel Phone Number")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Import Vobiz" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBeTruthy());
    expect(screen.queryByLabelText("Vobiz Phone Number")).toBeNull();
  });

  it("hides credential fields for a catalogued carrier that is not certified", async () => {
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Import Vonage" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("not passed certification"));
    expect(screen.queryByLabelText("API Key")).toBeNull();
    expect((screen.getByRole("button", { name: "Import from Vonage" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders a carrier form when the server capability changes, without a UI allow-list", async () => {
    catalogMocks.fetchProviderCatalog.mockResolvedValueOnce([
      catalogEntry("vonage", { ...available, inboundVoice: false }),
    ]);
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Import Vonage" }));
    expect(await screen.findByLabelText("Vonage Phone Number")).toBeTruthy();
    expect(screen.getByLabelText("API Key")).toBeTruthy();
  });

  it("fails closed when provider availability cannot be loaded and can retry", async () => {
    catalogMocks.fetchProviderCatalog
      .mockRejectedValueOnce(new Error("catalog unavailable"))
      .mockResolvedValueOnce([catalogEntry("twilio", available)]);
    render(<ImportPhoneNumberModal onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Registration is disabled"));
    fireEvent.click(screen.getByRole("button", { name: "Import Twilio" }));
    expect(screen.queryByLabelText("Twilio Phone Number")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry availability check" }));
    expect(await screen.findByLabelText("Twilio Phone Number")).toBeTruthy();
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
