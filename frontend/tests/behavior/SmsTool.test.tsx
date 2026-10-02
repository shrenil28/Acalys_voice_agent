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
const number = (overrides: Record<string, unknown>) => ({ id: "pn", provider: "twilio", number: "+14155550100", label: "Main", smsEnabled: true, ...overrides });

afterEach(cleanup);

/** Tool cards start collapsed, as in the dashboard. */
async function openSettings(element: React.ReactElement) {
  render(element);
  await userEvent.click(screen.getByRole("button", { name: /SMS Settings/ }));
}
beforeEach(() => { numbers.rows = []; messages.listForNumber.mockReset(); });

describe("SMS Tool settings", () => {
  it("says texts always go to the person on the call, and offers no recipient field", async () => {
    await openSettings(<SmsSections tool={tool({})} onChange={vi.fn()} />);
    expect(screen.getByText(/Always the person on the call/)).not.toBeNull();
    expect(screen.queryByLabelText("To phone number")).toBeNull();
    expect(screen.getByText(/No numbers have SMS turned on yet/)).not.toBeNull();
  });

  it("offers only Twilio numbers with SMS on as senders", async () => {
    numbers.rows = [
      number({ number: "+14155550100", label: "Main" }),
      number({ id: "pn2", number: "+14155550101", label: "No SMS", smsEnabled: false }),
      number({ id: "pn3", provider: "telnyx", number: "+14155550102", label: "Telnyx" }),
    ];
    const onChange = vi.fn();
    await openSettings(<SmsSections tool={tool({})} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: /The number on the call/ }));
    expect(screen.getByText("Main · +14155550100")).not.toBeNull();
    expect(screen.queryByText(/No SMS/)).toBeNull();
    expect(screen.queryByText(/Telnyx/)).toBeNull();
    await userEvent.click(screen.getByText("Main · +14155550100"));
    expect(onChange).toHaveBeenCalledWith({ sms: { fromNumber: "+14155550100", toNumber: "", messageBody: "" } });
  });

  it("warns about a stored fixed recipient, which the server refuses, and clears it", async () => {
    const onChange = vi.fn();
    await openSettings(<SmsSections tool={tool({ toNumber: "+14155559999" })} onChange={onChange} />);
    expect(screen.getByRole("alert").textContent).toMatch(/calls using it are refused/);
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onChange).toHaveBeenCalledWith({ sms: { fromNumber: "", toNumber: "", messageBody: "" } });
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
