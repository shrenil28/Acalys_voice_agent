import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AcalysTool } from "@/types/acalys-tool";

/** T7 4b: the SMS Tool editor, and a number's recent texts, measured against what the server does. */

const numbers = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("@/features/phone-numbers/use-phone-numbers", () => ({
  usePhoneNumbers: () => ({ numbers: numbers.rows, hydrated: true }),
}));
const messages = vi.hoisted(() => ({ listForNumber: vi.fn() }));
vi.mock("@/lib/api/messages", () => ({ messagesApi: messages }));

const { SmsSections } = await import("@/features/tools/DtmfSmsSections");
const { NumberMessages, failureSentence, priceLabel } = await import("@/features/phone-numbers/NumberMessages");

const tool = (sms: Partial<AcalysTool["sms"]>) => ({ sms: { fromNumber: "", toNumber: "", messageBody: "", ...sms } }) as unknown as AcalysTool;
const CAN_TEXT = { available: true, inbound: true, outbound: true, deliveryReceipts: true, country: "US", senderClass: "long_code", registrationType: "a2p_10dlc", certification: "fake_tested" };
const CANNOT_TEXT = { ...CAN_TEXT, available: false, inbound: false, outbound: false, registrationType: "none", certification: "untested" };
const number = (overrides: Record<string, unknown>) => ({ id: "pn", provider: "twilio", number: "+14155550100", label: "Main", smsEnabled: true, smsCapability: CAN_TEXT, ...overrides });

afterEach(cleanup);

/** Tool cards start collapsed, as in the dashboard. */
async function openSettings(element: React.ReactElement) {
  render(element);
  await userEvent.click(screen.getByRole("button", { name: /SMS Settings/ }));
}
beforeEach(() => { numbers.rows = []; messages.listForNumber.mockReset(); });

describe("SMS Tool settings", () => {
  it("offers a preset recipient, as Vapi and Retell do, and explains the limits that still apply", async () => {
    const onChange = vi.fn();
    await openSettings(<SmsSections tool={tool({})} onChange={onChange} />);
    await userEvent.type(screen.getByLabelText("To phone number"), "+");
    expect(onChange).toHaveBeenCalledWith({ sms: { fromNumber: "", toNumber: "+", messageBody: "" } });
    expect(screen.getByText(/at most 3\s+texts per call/)).not.toBeNull();
    expect(screen.getByText(/No numbers have SMS turned on yet/)).not.toBeNull();
  });

  it("offers only numbers with SMS on that can send texts, by capability not provider name", async () => {
    numbers.rows = [
      number({ number: "+14155550100", label: "Main" }),
      number({ id: "pn2", number: "+14155550101", label: "No SMS", smsEnabled: false }),
      number({ id: "pn3", provider: "telnyx", number: "+14155550102", label: "Telnyx", smsCapability: CANNOT_TEXT }),
      number({ id: "pn4", number: "+14155550103", label: "Receive only", smsCapability: { ...CAN_TEXT, outbound: false } }),
      number({ id: "pn5", number: "+14155550104", label: "Older API", smsCapability: undefined }),
    ];
    const onChange = vi.fn();
    await openSettings(<SmsSections tool={tool({})} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: /The number on the call/ }));
    expect(screen.getByText("Main · +14155550100")).not.toBeNull();
    expect(screen.queryByText(/No SMS/)).toBeNull();
    expect(screen.queryByText(/Telnyx/)).toBeNull();
    expect(screen.queryByText(/Receive only/)).toBeNull();
    expect(screen.queryByText(/Older API/)).toBeNull();
    await userEvent.click(screen.getByText("Main · +14155550100"));
    expect(onChange).toHaveBeenCalledWith({ sms: { fromNumber: "+14155550100", toNumber: "", messageBody: "" } });
  });

  it("accepts a number or a template as the recipient, and flags anything else", async () => {
    for (const toNumber of ["+14155559999", "{{customer.number}}"]) {
      await openSettings(<SmsSections tool={tool({ toNumber })} onChange={vi.fn()} />);
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
    await openSettings(<SmsSections tool={tool({ toNumber: "my manager" })} onChange={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/E\.164/);
  });

  it("warns when the chosen sender no longer has SMS on", async () => {
    await openSettings(<SmsSections tool={tool({ fromNumber: "+14155550555" })} onChange={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/will not send/);
  });
});

describe("a number's recent texts", () => {
  const message = (overrides: Record<string, unknown>) => ({
    id: "smsm_1", phoneNumberId: "pn", direction: "outbound", from: "+14155550100", to: "+14155559001", body: "Hello",
    bodyPurged: false, state: "delivered", failureCode: null, carrierErrorCode: null, source: "api", callId: null,
    createdAt: new Date(0).toISOString(), sentAt: null, deliveredAt: null,
    price: { state: "pending", micros: null, currency: null }, ...overrides,
  });

  it("shows each text, what became of it, and a cleared body as cleared", async () => {
    messages.listForNumber.mockResolvedValue({ nextCursor: null, items: [
      message({}),
      message({ id: "smsm_2", direction: "inbound", from: "+14155559002", body: "STOP", state: "received" }),
      message({ id: "smsm_3", body: "Your code", state: "failed", failureCode: "sender_not_registered", source: "tool" }),
      message({ id: "smsm_4", body: null, bodyPurged: true }),
    ] });
    render(<NumberMessages phoneNumberId="pn" />);
    await waitFor(() => expect(screen.getByText("Hello")).not.toBeNull());
    expect(messages.listForNumber.mock.calls[0]?.[0]).toBe("pn");
    expect(screen.getByText("From +14155559002")).not.toBeNull();
    expect(screen.getByText(/not registered \(US A2P 10DLC/)).not.toBeNull();
    expect(screen.getByText("Assistant")).not.toBeNull();
    expect(screen.getByText(/cleared after the retention period/)).not.toBeNull();
    expect(screen.queryByText(/sender_not_registered/)).toBeNull();
  });

  it("never shows a raw code, and explains an unconfirmed send", () => {
    expect(failureSentence({ state: "failed", failureCode: "something_new" })).toBe("The text could not be delivered.");
    expect(failureSentence({ state: "outcome_unknown", failureCode: null })).toMatch(/did not resend/);
    expect(failureSentence({ state: "delivered", failureCode: null })).toBeNull();
  });

  it("shows a cost only once the carrier priced the text", () => {
    expect(priceLabel({ state: "priced", micros: 7_900, currency: "USD" })).toMatch(/0\.0079/);
    expect(priceLabel({ state: "pending", micros: null, currency: null })).toBeNull();
    expect(priceLabel({ state: "unavailable", micros: null, currency: null })).toBeNull();
  });
});
