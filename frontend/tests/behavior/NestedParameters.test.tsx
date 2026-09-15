import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ResponseAliasCard } from "@/features/tools/ResponseAliasCard";
import { SchemaEditor } from "@/features/tools/ToolExecutionSections";
import type { FunctionConfig, SchemaBlock } from "@/types/acalys-tool";
import { createInitialTools } from "@/features/tools/tools-data";

/*
 * Nested Tool parameters and alias expressions in the editor (owner decisions, 15 September 2026):
 * builder rows nest objects and array items, the JSON tab imports a pasted schema onto those rows and
 * lists anything it cannot hold before leaving it out, and an alias is either a path or an expression.
 */

function Harness({ initial, onBlock }: { initial: SchemaBlock; onBlock: (block: SchemaBlock) => void }) {
  const [block, setBlock] = useState(initial);
  return (
    <SchemaEditor
      block={block}
      onChange={(next) => {
        setBlock(next);
        onBlock(next);
      }}
    />
  );
}

const pick = (trigger: string, option: string, scope: HTMLElement = document.body) => {
  fireEvent.click(within(scope).getAllByRole("button", { name: trigger }).at(-1)!);
  fireEvent.click(within(scope).getAllByRole("button", { name: option }).at(-1)!);
};

describe("nested parameters in the builder", () => {
  it("adds a child property to an object and publishes it nested", () => {
    const onBlock = vi.fn();
    render(<Harness initial={{ properties: [], locked: false }} onBlock={onBlock} />);

    fireEvent.click(screen.getByRole("button", { name: "Add Property" }));
    fireEvent.change(screen.getByLabelText("Property name"), { target: { value: "order" } });
    pick("Property type", "object");

    // The object's own builder opens beneath it; its lock follows the Tool's, so it shows none.
    expect(screen.getAllByText("Lock schema (no additional properties)")).toHaveLength(1);
    fireEvent.click(screen.getAllByRole("button", { name: "Add Property" }).at(-1)!);
    fireEvent.change(screen.getAllByLabelText("Property name").at(-1)!, { target: { value: "sku" } });
    fireEvent.change(screen.getAllByLabelText("Property pattern").at(-1)!, { target: { value: "^[A-Z]{3}$" } });
    // The child's form sits inside the object's, so its Apply comes first and the object's last.
    fireEvent.click(screen.getAllByRole("button", { name: "Apply" })[0]!);
    expect(screen.getByText("sku")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    const block = onBlock.mock.calls.at(-1)![0] as SchemaBlock;
    expect(block.properties[0]).toMatchObject({ name: "order", type: "object" });
    expect(block.properties[0]!.properties![0]).toMatchObject({ name: "sku", pattern: "^[A-Z]{3}$" });
    expect(screen.getByText("object (1 property)")).toBeTruthy();
  });

  it("drops what the old type carried when the type changes", () => {
    const onBlock = vi.fn();
    render(
      <Harness
        initial={{
          properties: [{ id: "p1", name: "code", type: "string", defaultValue: "", description: "", enumValues: [], required: false, pattern: "^a$", format: "uuid" }],
          locked: false,
        }}
        onBlock={onBlock}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^code/ }));
    pick("Property type", "integer");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const row = (onBlock.mock.calls.at(-1)![0] as SchemaBlock).properties[0]!;
    expect(row.type).toBe("integer");
    expect(row).not.toHaveProperty("pattern");
    expect(row).not.toHaveProperty("format");
  });
});

describe("the Parameters JSON tab", () => {
  it("shows the published schema and imports a pasted one onto builder rows", () => {
    const onBlock = vi.fn();
    render(<Harness initial={{ properties: [], locked: false }} onBlock={onBlock} />);
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    expect(JSON.parse((screen.getByLabelText("Parameters JSON") as HTMLTextAreaElement).value)).toEqual({
      type: "object", properties: {}, additionalProperties: true,
    });

    fireEvent.change(screen.getByLabelText("Parameters JSON"), {
      target: {
        value: JSON.stringify({
          type: "object", additionalProperties: false, required: ["tags"],
          properties: { tags: { type: "array", items: { type: "string", format: "uuid" } } },
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    const block = onBlock.mock.calls.at(-1)![0] as SchemaBlock;
    expect(block.locked).toBe(true);
    expect(block.properties[0]).toMatchObject({ name: "tags", type: "array", required: true, items: { type: "string", format: "uuid" } });
    expect(screen.getByText("array of string")).toBeTruthy();
  });

  it("lists keywords it cannot hold and applies only once they are confirmed", () => {
    const onBlock = vi.fn();
    render(<Harness initial={{ properties: [], locked: false }} onBlock={onBlock} />);
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    fireEvent.change(screen.getByLabelText("Parameters JSON"), {
      target: { value: JSON.stringify({ type: "object", properties: { note: { type: "string", minLength: 2 } } }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(onBlock).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("/properties/note/minLength");
    fireEvent.click(screen.getByRole("button", { name: "Apply without them" }));
    expect((onBlock.mock.calls.at(-1)![0] as SchemaBlock).properties[0]).toMatchObject({ name: "note" });
  });

  it("refuses invalid JSON without touching the rows", () => {
    const onBlock = vi.fn();
    render(<Harness initial={{ properties: [], locked: false }} onBlock={onBlock} />);
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    fireEvent.change(screen.getByLabelText("Parameters JSON"), { target: { value: "{ nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByText("This is not valid JSON.")).toBeTruthy();
    expect(onBlock).not.toHaveBeenCalled();
  });
});

describe("alias expressions", () => {
  function AliasHarness({ onFn }: { onFn: (fn: FunctionConfig) => void }) {
    const base = createInitialTools().find((tool) => tool.apiType === "function")!.fn;
    const [fn, setFn] = useState<FunctionConfig>({ ...base, aliases: [{ id: "a1", from: "customer.id", to: "customerId" }] });
    return <ResponseAliasCard fn={fn} set={(updates) => { const next = { ...fn, ...updates }; setFn(next); onFn(next); }} />;
  }

  it("switches a row to an expression, clearing its path, and back", () => {
    const onFn = vi.fn();
    render(<AliasHarness onFn={onFn} />);
    fireEvent.click(screen.getByRole("button", { name: /^Aliases/ }));

    fireEvent.click(screen.getByRole("button", { name: "Expression" }));
    fireEvent.change(screen.getByLabelText("Alias expression"), { target: { value: "{{ first }} {{ last }}" } });
    expect(onFn.mock.calls.at(-1)![0].aliases[0]).toEqual({ id: "a1", from: "", to: "customerId", expression: "{{ first }} {{ last }}" });

    fireEvent.click(screen.getByRole("button", { name: "Path" }));
    expect(onFn.mock.calls.at(-1)![0].aliases[0]).toEqual({ id: "a1", from: "", to: "customerId" });
    expect(screen.getByLabelText("Original field name")).toBeTruthy();
  });
});
