import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DtmfSections } from "@/features/tools/DtmfSmsSections";
import type { AcalysTool } from "@/types/acalys-tool";

/** The DTMF Tool editor, measured against what the runtime sends: RTP telephone-events only. */
const tool = (sendViaSipInfo: boolean) => ({ dtmf: { sendViaSipInfo } }) as unknown as AcalysTool;

afterEach(cleanup);

describe("DTMF Tool settings", () => {
  it("explains how keys are sent and offers no switch to SIP INFO", () => {
    render(<DtmfSections tool={tool(false)} onChange={vi.fn()} />);
    expect(screen.getByText(/RFC 4733/)).not.toBeNull();
    expect(screen.getByText(/never which/)).not.toBeNull();
    expect(screen.queryByLabelText("Send DTMF via SIP INFO")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("warns about a saved Tool using SIP INFO and lets it be turned off", async () => {
    const onChange = vi.fn();
    render(<DtmfSections tool={tool(true)} onChange={onChange} />);
    expect(screen.getByRole("alert").textContent).toMatch(/refused before they start/);
    await userEvent.click(screen.getByText("Send DTMF via SIP INFO"));
    expect(onChange).toHaveBeenCalledWith({ dtmf: { sendViaSipInfo: false } });
  });
});
