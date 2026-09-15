import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/*
 * Function Tool retries in the editor (owner decisions, 15 September 2026): a Tool uses the Runtime
 * Server retry policy shape, absent means no retries, and a synchronous Tool's retries never make the
 * caller wait longer than its timeout.
 */

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client");
  return { ...actual, api: { ...actual.api, get: vi.fn().mockResolvedValue([]) } };
});

import { ServerSettingsCard } from "@/features/tools/FunctionSections";
import { createInitialTools } from "@/features/tools/tools-data";
import { DEFAULT_TOOL_RETRY_POLICY, type AcalysTool } from "@/types/acalys-tool";

function functionTool(fn: Partial<AcalysTool["fn"]> = {}, root: Partial<AcalysTool> = {}): AcalysTool {
  const base = createInitialTools().find((tool) => tool.apiType === "function")!;
  return { ...base, ...root, fn: { ...base.fn, ...fn } };
}

const open = () => fireEvent.click(screen.getByRole("button", { name: /^Server Settings/ }));

describe("Function Tool retry settings", () => {
  it("starts from the default policy when retries are turned on", () => {
    const onChange = vi.fn();
    render(<ServerSettingsCard tool={functionTool()} onChange={onChange} />);
    open();

    fireEvent.click(screen.getByRole("checkbox", { name: "Retry failed requests" }));
    expect(onChange).toHaveBeenCalledWith({ fn: expect.objectContaining({ retryPolicy: DEFAULT_TOOL_RETRY_POLICY }) });
  });

  it("removes the policy when retries are turned off, so absent means no retries", () => {
    const onChange = vi.fn();
    render(<ServerSettingsCard tool={functionTool({ retryPolicy: { ...DEFAULT_TOOL_RETRY_POLICY } })} onChange={onChange} />);
    open();

    fireEvent.click(screen.getByRole("checkbox", { name: "Retry failed requests" }));
    const next = onChange.mock.calls[0]![0] as { fn: AcalysTool["fn"] };
    expect(next.fn.retryPolicy).toBeUndefined();
  });

  it("tells a synchronous Tool's author that retries never make the caller wait longer", () => {
    render(<ServerSettingsCard tool={functionTool({ retryPolicy: { ...DEFAULT_TOOL_RETRY_POLICY } })} onChange={vi.fn()} />);
    open();
    expect(screen.getByText(/the caller never waits longer/)).toBeTruthy();
    // Only the ceiling of an exponential schedule has a control; a fixed delay has none.
    expect(screen.queryByRole("slider", { name: "Maximum retry delay in seconds" })).toBeNull();
  });
});
