import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { SquadHandoffToolInspector } from "@/features/squads/SquadHandoffToolInspector";
import { newExtractionField, newHandoffTool, newMemberDestination, type SquadHandoffTool } from "@/types/acalys-squad";

/**
 * The validation has to reach the user, not just exist.
 *
 * A rule that lives only in a pure module is indistinguishable from no rule at all: the save
 * still fails at the control plane, against a JSON path nobody can see. These assertions are
 * about the error being attached to the offending input.
 */
function Harness({ initial }: { initial: SquadHandoffTool }) {
  const [tool, setTool] = useState(initial);
  return (
    <SquadHandoffToolInspector
      tool={tool}
      fromMemberName="greeter"
      expanded
      onToggleExpanded={() => undefined}
      onChange={(updates) => setTool((current) => ({ ...current, ...updates }))}
      onDelete={() => undefined}
      onClose={() => undefined}
    />
  );
}

const toolWithAliases = (aliases: { name: string; expression: string }[]): SquadHandoffTool => ({
  ...newHandoffTool(),
  variableAliases: aliases,
});

describe("handoff validation reaches the editor", () => {
  it("marks a malformed alias name invalid and explains why", () => {
    render(<Harness initial={toolWithAliases([{ name: "1bad", expression: "x" }])} />);

    expect(screen.getByLabelText("Alias name").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/Start with a letter/);
  });

  it("leaves a well-formed alias unmarked", () => {
    render(<Harness initial={toolWithAliases([{ name: "fullName", expression: "{{a}}" }])} />);

    expect(screen.getByLabelText("Alias name").getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the error as soon as the name becomes valid", () => {
    render(<Harness initial={toolWithAliases([{ name: "1bad", expression: "x" }])} />);
    const input = screen.getByLabelText("Alias name");

    fireEvent.change(input, { target: { value: "goodName" } });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  /**
   * The row was keyed by index AND name, so every keystroke remounted the input and dropped
   * focus after one character -- the field was effectively unusable.
   */
  it("keeps focus in the name field while typing", () => {
    render(<Harness initial={toolWithAliases([{ name: "", expression: "x" }])} />);
    const input = screen.getByLabelText("Alias name") as HTMLInputElement;
    input.focus();

    fireEvent.change(input, { target: { value: "a" } });

    expect(document.activeElement).toBe(screen.getByLabelText("Alias name"));
  });

  it("reports a duplicate alias against the later definition", () => {
    render(<Harness initial={toolWithAliases([
      { name: "summary", expression: "one" },
      { name: "summary", expression: "two" },
    ])} />);

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toMatch(/Duplicate alias "summary"/);
  });
});

/**
 * Extraction names are validated by the same pass, and must reach the row that owns them --
 * a message computed but never rendered is the same as no validation at all.
 */
describe("extraction validation reaches the destination rows", () => {
  const toolExtracting = (names: string[]): SquadHandoffTool => ({
    ...newHandoffTool(),
    destinations: [{
      ...newMemberDestination("scheduler"),
      extraction: names.map((name) => ({ ...newExtractionField(), name })),
    }],
  });

  it("marks a malformed extracted name invalid", () => {
    render(<Harness initial={toolExtracting(["2nd choice"])} />);

    expect(screen.getByLabelText(/property 1 name/).getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/Must start with a letter/);
  });

  it("reports a duplicate against the second occurrence only", () => {
    render(<Harness initial={toolExtracting(["date", "date"])} />);

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toMatch(/Duplicate extracted variable "date"/);
    expect(screen.getByLabelText(/property 1 name/).getAttribute("aria-invalid")).toBeNull();
  });

  it("leaves well-formed names unmarked", () => {
    render(<Harness initial={toolExtracting(["customerName", "preferredDate"])} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
