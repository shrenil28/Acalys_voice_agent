import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { RejectionPlanCard } from "@/features/conditions/RejectionPlanCard";
import { createInitialTools } from "@/features/tools/tools-data";
import type { AcalysTool } from "@/types/acalys-tool";

/*
 * The Rejection Plan card (owner decisions, 15 September 2026): conditions are built as a tree, a plan is
 * saved only once the server would accept it, and the JSON tab reads and writes the same tree.
 */

function Harness({ onTool }: { onTool: (updates: Partial<AcalysTool>) => void }) {
  const [tool, setTool] = useState<AcalysTool>(createInitialTools().find((t) => t.apiType === "function")!);
  return (
    <RejectionPlanCard
      tool={tool}
      onChange={(updates) => {
        setTool((current) => ({ ...current, ...updates }));
        onTool(updates);
      }}
    />
  );
}

const open = () => fireEvent.click(screen.getByRole("button", { name: /^Rejection Plan/ }));

describe("the Rejection Plan card", () => {
  it("does not save an unfinished condition, then saves once the pattern is written", () => {
    const onTool = vi.fn();
    render(<Harness onTool={onTool} />);
    open();

    fireEvent.click(screen.getByRole("switch", { name: "Reject calls when conditions match" }));
    // Turning it on starts a regex row with no pattern: the server would refuse that, so nothing saves.
    expect(onTool).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("needs a pattern");

    fireEvent.change(screen.getByLabelText("Condition 1.1 pattern"), { target: { value: "\\bcancel\\b" } });
    expect(onTool.mock.calls.at(-1)![0].rejectionPlan).toEqual({
      mode: "on-condition", operator: "and", message: "",
      conditions: [{ kind: "regex", pattern: "\\bcancel\\b", role: "user", position: "last", negate: false }],
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("builds a nested group and targets a message by index", () => {
    const onTool = vi.fn();
    render(<Harness onTool={onTool} />);
    open();
    fireEvent.click(screen.getByRole("switch", { name: "Reject calls when conditions match" }));
    fireEvent.change(screen.getByLabelText("Condition 1.1 pattern"), { target: { value: "refund" } });
    fireEvent.click(screen.getByRole("button", { name: "Condition 1.1 position" }));
    fireEvent.click(screen.getByRole("button", { name: "By index" }));
    fireEvent.change(screen.getByLabelText("Condition 1.1 message index"), { target: { value: "-2" } });

    fireEvent.click(screen.getAllByRole("button", { name: "Add group" })[0]!);
    fireEvent.change(screen.getByLabelText("Condition 2.1 pattern"), { target: { value: "manager" } });

    const saved = onTool.mock.calls.at(-1)![0].rejectionPlan;
    expect(saved.conditions[0]).toMatchObject({ pattern: "refund", position: -2 });
    expect(saved.conditions[1]).toMatchObject({ kind: "group", operator: "or", conditions: [{ kind: "regex", pattern: "manager" }] });
  });

  it("turning rejection off removes the plan from the Tool", () => {
    const onTool = vi.fn();
    render(<Harness onTool={onTool} />);
    open();
    const toggle = screen.getByRole("switch", { name: "Reject calls when conditions match" });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Condition 1.1 pattern"), { target: { value: "cancel" } });
    fireEvent.click(toggle);
    // Null, so the update actually reaches the server and removes the saved plan.
    expect(onTool.mock.calls.at(-1)![0]).toEqual({ rejectionPlan: null });
  });

  it("applies a pasted plan onto the tree, and refuses one outside the shape", () => {
    const onTool = vi.fn();
    render(<Harness onTool={onTool} />);
    open();
    fireEvent.click(screen.getByRole("switch", { name: "Reject calls when conditions match" }));
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));

    fireEvent.change(screen.getByLabelText("Rejection plan JSON"), { target: { value: '{"mode":"on-condition","conditions":[{"kind":"liquid"}]}' } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByText("A condition's kind is regex, template or group.")).toBeTruthy();
    expect(onTool).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Rejection plan JSON"), {
      target: { value: JSON.stringify({ mode: "on-condition", operator: "or", message: "Not yet.", conditions: [{ kind: "template", expression: "{% if vip %}true{% endif %}" }] }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onTool.mock.calls.at(-1)![0].rejectionPlan).toMatchObject({ operator: "or", message: "Not yet.", conditions: [{ kind: "template" }] });
    expect(screen.getByLabelText("Condition 1.1 expression")).toBeTruthy();
  });
});
