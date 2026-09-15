import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/*
 * An async Function Tool's result never returns to the conversation (owner decision, 15 September
 * 2026), so publishing refuses response variables and aliases on one. The editor says so where those
 * sections are edited -- rather than leaving it to a refused publish -- and keeps them editable, so
 * anything already configured can still be removed.
 */

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client");
  return { ...actual, api: { ...actual.api, get: vi.fn().mockResolvedValue([]) } };
});

import { FunctionSections } from "@/features/tools/FunctionSections";
import { createInitialTools } from "@/features/tools/tools-data";

function functionTool(overrides: Partial<ReturnType<typeof createInitialTools>[number]> = {}) {
  const base = createInitialTools().find((tool) => tool.apiType === "function")!;
  return { ...base, ...overrides };
}

describe("Function Tool response settings for an async Tool", () => {
  it("explains that response variables and aliases do not apply, and keeps them removable", () => {
    render(<FunctionSections tool={functionTool({ async: true })} onChange={vi.fn()} />);

    const note = screen.getByRole("note");
    expect(note.textContent).toContain("asynchronously");
    expect(note.textContent).toContain("Publishing refuses them");
    // Still editable: an async Tool with variables already configured must be able to drop them.
    // Tool cards start collapsed, as they do in the dashboard, so open the Aliases card first.
    expect(screen.getByText("Response Body")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Aliases/ }));
    expect(screen.getByRole("button", { name: /Add Alias/ })).toBeTruthy();
  });

  it("shows no such note for a synchronous Tool", () => {
    render(<FunctionSections tool={functionTool({ async: false })} onChange={vi.fn()} />);
    expect(screen.queryByRole("note")).toBeNull();
  });
});
