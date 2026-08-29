import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import {
  BUILT_IN_VARIABLES,
  referencedVariables,
  requiredExternalVariables,
  templatedStrings,
  type VariableSuggestion,
} from "@/features/variables/variable-catalog";
import { TestCallVariablesDialog } from "@/features/assistants/TestCallVariablesDialog";
import { admitWebCall, createWebCall } from "@/lib/api/calls";

vi.mock("@/lib/api/calls", () => ({
  createWebCall: vi.fn(),
  admitWebCall: vi.fn(),
}));

const suggestions: VariableSuggestion[] = [
  { path: "customer.number", label: "Customer number", description: "Verified call number.", source: "built-in" },
  { path: "customerName", label: "Customer name", description: "Provided at call start.", source: "call input" },
  { path: "preferredDate", label: "Preferred date", description: "Produced by handoff extraction.", source: "handoff extraction" },
];

function EditorHarness({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return <VariableTemplateEditor value={value} onChange={setValue} suggestions={suggestions} ariaLabel="Prompt" />;
}

describe("variable editor and test inputs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens at {{, filters, inserts by keyboard, and retains canonical Liquid", () => {
    render(<EditorHarness />);
    const editor = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Hello {{cus", selectionStart: 11 } });
    expect(screen.getByRole("listbox", { name: "Variable suggestions" })).toBeTruthy();
    expect(screen.getByRole("option", { name: /customerName/i })).toBeTruthy();
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor.value).toMatch(/^Hello {{customer\.(number)|customerName}}$/);
    expect(editor.value).not.toContain("{{{{");
  });

  it("decorates known and unresolved references without rewriting either", () => {
    render(<EditorHarness initial="Known {{customerName}} unknown {{future_value}}" />);
    const editor = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(editor.value).toBe("Known {{customerName}} unknown {{future_value}}");
    expect(document.querySelector('[title*="Provided at call start"]')).not.toBeNull();
    expect(document.querySelector('[title="Unresolved variable: future_value"]')).not.toBeNull();
    fireEvent.mouseMove(editor, { clientX: 70, clientY: 4 });
    expect(screen.getByRole("tooltip").textContent).toContain("customerName");
    fireEvent.mouseLeave(editor);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("deduplicates discovery and asks only for externally supplied values", () => {
    const templates = templatedStrings({ prompt: "{{customerName}} {{call.id}}", nested: ["{{customerName}} {{preferredDate}}"] });
    expect(referencedVariables(templates.join(" "))).toEqual(["customerName", "call.id", "preferredDate"]);
    expect(requiredExternalVariables(templates, [...BUILT_IN_VARIABLES, suggestions[2]!])).toEqual(["customerName"]);
  });

  it("sends Squad test values through real call-start overrides", async () => {
    vi.mocked(createWebCall).mockResolvedValue({ id: "call_01" });
    vi.mocked(admitWebCall).mockResolvedValue({
      sessionId: "rts_01", provider: "livekit", serverUrl: "wss://runtime.invalid",
      participantToken: "signed", expiresAt: "2030-01-01T00:00:00.000Z",
    });
    const connected = vi.fn();
    render(<TestCallVariablesDialog target={{ squadId: "sqd_01" }} requiredVariables={["customerName"]} onClose={() => undefined}
        onError={() => undefined} onConnected={connected} />);
    fireEvent.change(screen.getByLabelText("customerName test value"), { target: { value: "Jane" } });
    fireEvent.click(screen.getByRole("button", { name: "Start web call" }));
    await waitFor(() => expect(createWebCall).toHaveBeenCalledWith({ squadId: "sqd_01" }, { customerName: "Jane" }));
    expect(connected).toHaveBeenCalledWith("call_01", expect.objectContaining({ sessionId: "rts_01" }));
  });
});

/**
 * The highlight layer sits behind the textarea and must paint ONLY the chip backgrounds.
 *
 * It is given the caller's own textarea classes so the two stay pixel-aligned, and every
 * caller sets a text colour -- `text-white` in the Assistant editor, `text-zinc-100` in the
 * Squad inspectors. Merging that last overrode the layer's `text-transparent`, so the layer
 * painted the prompt a second time behind the real one and every prompt read as doubled.
 */
describe("the highlight layer never paints the text itself", () => {
  const overlayOf = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[aria-hidden="true"]')!;

  it.each([
    ["text-white", "flex h-[260px] w-full rounded-md border bg-black px-3 py-2 text-sm text-white"],
    ["text-zinc-100", "w-full rounded-md border bg-[#111113] px-3 py-2 text-[13px] text-zinc-100"],
  ])("stays transparent when the caller sets %s", (colour, className) => {
    const { container } = render(
      <VariableTemplateEditor value="Hello {{name}}" onChange={() => undefined} className={className} ariaLabel="P" />,
    );

    const overlay = overlayOf(container);
    expect(overlay.className).toContain("text-transparent");
    expect(overlay.className).not.toContain(colour);
  });

  it("leaves the real text on the textarea, which stays readable", () => {
    render(
      <VariableTemplateEditor
        value="Hello {{name}}"
        onChange={() => undefined}
        className="bg-black text-white"
        ariaLabel="Prompt"
      />,
    );

    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Hello {{name}}");
    expect(textarea.className).toContain("text-white");
    // Transparent background so the chip highlights behind it remain visible.
    expect(textarea.className).toContain("bg-transparent");
  });

  /**
   * The symptom users saw: TWO prompt fields stacked, the upper one apparently empty.
   *
   * Callers pass `relative` for the textarea, and `cn` resolves a position conflict in favour
   * of the last value -- so the layer lost `absolute`, left the overlay position, and became a
   * second box in normal flow. Its text is transparent, so it read as an empty duplicate field.
   */
  it("stays overlaid even when the caller passes its own position", () => {
    const { container } = render(
      <VariableTemplateEditor
        value="You are a helpful voice assistant."
        onChange={() => undefined}
        className="relative flex h-[260px] w-full bg-black text-white"
        ariaLabel="Prompt"
      />,
    );

    const overlay = overlayOf(container);
    expect(overlay.className).toContain("absolute");
    expect(overlay.className).toContain("inset-0");
    expect(overlay.className).not.toContain("relative");
    // `flex` would lay the text spans out in a row instead of wrapping them as text.
    expect(overlay.className).toContain("block");
    expect(overlay.className).not.toContain("flex");
  });

  it("renders exactly one editable prompt field", () => {
    render(
      <VariableTemplateEditor
        value="You are a helpful voice assistant."
        onChange={() => undefined}
        className="relative flex h-[260px] w-full bg-black text-white"
        ariaLabel="Prompt"
      />,
    );

    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("does not draw a second resize grabber on the layer", () => {
    const { container } = render(
      <VariableTemplateEditor value="x" onChange={() => undefined} className="resize-y" ariaLabel="P" />,
    );

    expect(overlayOf(container).className).toContain("resize-none");
    expect(overlayOf(container).className).not.toContain("resize-y");
  });
});

/**
 * The wrapper -- not the textarea -- is what a surrounding flex layout sees. Sizing written for
 * the textarea (`flex-1` in the full-screen prompt) landed on a child of a non-flex wrapper,
 * did nothing, and the editor collapsed to its default rows.
 */
describe("editor sizing inside a flex layout", () => {
  it("applies container classes to the positioning wrapper", () => {
    const { container } = render(
      <VariableTemplateEditor
        value=""
        onChange={() => undefined}
        containerClassName="flex min-h-0 flex-1"
        className="h-full w-full"
        ariaLabel="Prompt"
      />,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain("relative");
    expect(wrapper.className).toContain("flex-1");
    expect(wrapper.className).toContain("min-h-0");
    // The textarea fills that wrapper rather than trying to size the layout itself.
    expect(screen.getByLabelText("Prompt").className).toContain("h-full");
  });

  it("stays a plain relative wrapper when no container classes are given", () => {
    const { container } = render(
      <VariableTemplateEditor value="" onChange={() => undefined} className="h-[260px]" ariaLabel="Prompt" />,
    );
    expect((container.firstElementChild as HTMLElement).className.trim()).toBe("relative");
  });
});
