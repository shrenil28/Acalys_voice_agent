import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DestinationEditor, destinationWarning } from "@/features/tools/DestinationEditor";
import { createDestination, type ToolDestination } from "@/types/acalys-tool";

/** The transfer destination editor, measured against what the runtime will actually run. */
function destination(overrides: Partial<ToolDestination> = {}, plan: Partial<ToolDestination["transferPlan"]> = {}): ToolDestination {
  const base = createDestination("phone");
  return { ...base, phoneNumber: "+14155550100", ...overrides, transferPlan: { ...base.transferPlan, ...plan } };
}

async function choose(label: string, option: string) {
  await userEvent.click(screen.getByRole("button", { name: label }));
  await userEvent.click(screen.getByRole("button", { name: option }));
}

afterEach(cleanup);

describe("transfer destination settings", () => {
  it("switches a REFER plan to DIAL when a warm mode is chosen, and asks what to tell the destination", async () => {
    const onChange = vi.fn();
    render(<DestinationEditor destination={destination()} onChange={onChange} onDelete={vi.fn()} />);
    expect(screen.queryByLabelText("Message to destination")).toBeNull();
    await choose("Transfer mode", "Warm Transfer");
    expect(onChange).toHaveBeenLastCalledWith({
      transferPlan: expect.objectContaining({ mode: "warm-transfer", sipVerb: "dial" }),
    });
  });

  it("edits the briefing for a warm destination", async () => {
    const onChange = vi.fn();
    render(<DestinationEditor destination={destination({}, { mode: "warm-transfer", sipVerb: "dial" })} onChange={onChange} onDelete={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Message to destination"), "H");
    expect(onChange).toHaveBeenLastCalledWith({ transferPlan: expect.objectContaining({ message: "H" }) });
  });

  it("does not offer BYE, and warns about a saved Tool using it", async () => {
    render(<DestinationEditor destination={destination({}, { sipVerb: "bye" })} onChange={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/BYE is not available/);
    cleanup();
    render(<DestinationEditor destination={destination()} onChange={vi.fn()} onDelete={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "SIP verb" }));
    expect(screen.queryByRole("button", { name: /BYE/ })).toBeNull();
  });

  it("names every combination the runtime refuses", () => {
    expect(destinationWarning(destination())).toBeNull();
    expect(destinationWarning(destination({ kind: "sip", sipUri: "sip:desk@pbx.example.com" }, { sipVerb: "dial" }))).toMatch(/only be transferred with REFER/);
    expect(destinationWarning(destination({ extension: "123" }, { sipVerb: "refer" }))).toMatch(/needs DIAL/);
    expect(destinationWarning(destination({ extension: "123" }, { sipVerb: "dial" }))).toBeNull();
  });
});
