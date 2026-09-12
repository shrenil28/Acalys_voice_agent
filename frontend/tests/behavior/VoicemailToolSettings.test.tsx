import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VoicemailSections } from "@/features/tools/VoicemailSections";
import type { AcalysTool, VoicemailConfig } from "@/types/acalys-tool";

/**
 * The voicemail Tool editor, measured against what the runtime will actually do.
 *
 * Two of its settings -- the Assistant-message mode and beep detection -- are refused when a Call
 * is admitted, because this deployment has nothing to honour them with. The editor used to offer
 * both as if they worked. These tests pin that it now says so, without silently rewriting a
 * Tool somebody already saved with one of them.
 */
function tool(voicemail: Partial<VoicemailConfig> = {}): AcalysTool {
  return {
    voicemail: { mode: "custom", script: "Hi {{name}}.", beepDetection: false, ...voicemail },
  } as unknown as AcalysTool;
}

afterEach(cleanup);

/** Both cards start collapsed; nothing inside them exists until they are opened. */
async function renderOpen(value: AcalysTool, onChange = vi.fn()) {
  render(<VoicemailSections tool={value} onChange={onChange} />);
  await userEvent.click(screen.getByRole("button", { name: /Voicemail Script/ }));
  await userEvent.click(screen.getByRole("button", { name: /Other Settings/ }));
  return onChange;
}

describe("voicemail Tool settings", () => {
  it("offers the Assistant-message mode, and says what it depends on", async () => {
    const onChange = await renderOpen(tool());

    const option = screen.getByRole("radio", { name: /Use assistant voicemail message/ });
    expect((option as HTMLButtonElement).disabled).toBe(false);
    // The dependency is real and worth stating: the message lives on the assistant.
    expect(option.textContent).toMatch(/Advanced tab/i);
    expect(option.textContent).toMatch(/refused if that assistant has none/i);
    await userEvent.click(option);
    expect(onChange).toHaveBeenCalledWith({ voicemail: expect.objectContaining({ mode: "assistant" }) });
  });

  it("still lets the runnable modes be chosen", async () => {
    const onChange = await renderOpen(tool());

    await userEvent.click(screen.getByRole("radio", { name: /Skip speaking a voicemail/ }));
    expect(onChange).toHaveBeenCalledWith({ voicemail: expect.objectContaining({ mode: "skip" }) });
  });

  it("shows a saved Assistant-message Tool as selected, without rewriting it", async () => {
    const onChange = await renderOpen(tool({ mode: "assistant" }));

    const option = screen.getByRole("radio", { name: /Use assistant voicemail message/ });
    expect(option.getAttribute("aria-checked")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("radio", { name: /Use custom script/ }));
    expect(onChange).toHaveBeenCalledWith({ voicemail: expect.objectContaining({ mode: "custom" }) });
  });

  it("offers no switch that turns beep detection on", async () => {
    await renderOpen(tool());

    expect(screen.queryByRole("switch", { name: "Enable beep detection" })).toBeNull();
    expect(screen.getByText("Not available yet")).not.toBeNull();
  });

  it("warns about a saved Tool with beep detection on, and lets it be turned off", async () => {
    const onChange = await renderOpen(tool({ beepDetection: true }));

    expect(screen.getByRole("alert").textContent).toMatch(/refused before they start/);
    await userEvent.click(screen.getByRole("switch", { name: "Enable beep detection" }));
    expect(onChange).toHaveBeenCalledWith({ voicemail: expect.objectContaining({ beepDetection: false }) });
  });
});
