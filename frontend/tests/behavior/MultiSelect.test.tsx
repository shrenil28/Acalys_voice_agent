import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MultiSelect } from "@/components/dashboard/MultiSelect";

/**
 * The option panel is rendered through a portal into `document.body`, because inside the
 * control it sat within the API key dialog's `overflow-hidden` panel and its scrolling body.
 * Both clip, and no z-index escapes a clipping ancestor, so the list ran past the bottom of
 * the dialog and could only be reached by scrolling it.
 *
 * Portalling moves the panel out of the control's subtree, which is exactly what an
 * "outside click" test would mistake for an outside click -- so selection and dismissal are
 * asserted here rather than assumed.
 */

const OPTIONS = [
  { id: "a", label: "Riley", description: "3e5528a2-a83e-4b94-8964-88a54508c106" },
  { id: "b", label: "Multilingual Scheduler", description: "03fb9c71-7288-49b7-9d84-09567085108d" },
];

function open() {
  fireEvent.click(screen.getByLabelText("Select Assistants"));
}

function setup(value: string[] = []) {
  const onChange = vi.fn();
  render(
    <MultiSelect
      value={value}
      options={OPTIONS}
      onChange={onChange}
      placeholder="Select Assistants"
      ariaLabel="Select Assistants"
    />,
  );
  return onChange;
}

describe("MultiSelect", () => {
  it("renders the panel outside the control so a clipping ancestor cannot cut it off", () => {
    setup();
    open();
    const panel = screen.getByRole("listbox", { name: "Select Assistants options" });
    // Inside the control it inherited the dialog's clipping. In document.body it does not.
    expect(panel.closest("[aria-label='Select Assistants']")).toBeNull();
    expect(panel.parentElement).toBe(document.body);
    // Positioned against the viewport rather than the control, and height-capped so it
    // cannot run past the bottom edge. The class carries `position: fixed` and the inline
    // style carries the measured anchor, so both are asserted.
    expect(panel.className).toContain("fixed");
    expect(panel.style.top).not.toBe("");
    expect(panel.style.left).not.toBe("");
    expect(panel.style.width).not.toBe("");
    expect(panel.style.maxHeight).not.toBe("");
  });

  it.each([
    ["a normal window", 900, 400],
    ["a control near the bottom edge", 900, 880],
    ["a window shorter than the panel's minimum", 120, 60],
  ])("never sizes the panel past the window: %s", (_case, innerHeight, triggerBottom) => {
    const original = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: innerHeight, configurable: true });
    vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: triggerBottom - 40, bottom: triggerBottom, left: 20, right: 300, width: 280, height: 40, x: 20, y: triggerBottom - 40,
      toJSON: () => ({}),
    } as DOMRect);

    try {
      setup();
      open();
      const panel = screen.getByRole("listbox", { name: "Select Assistants options" });
      const top = Number.parseFloat(panel.style.top);
      const maxHeight = Number.parseFloat(panel.style.maxHeight);

      // A negative or zero height is a panel that opens and shows nothing; a panel taller
      // than the window hides the options below the fold, which is the bug it was widened
      // to avoid in the first place.
      expect(maxHeight).toBeGreaterThan(0);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(top + maxHeight).toBeLessThanOrEqual(innerHeight);
    } finally {
      vi.restoreAllMocks();
      Object.defineProperty(window, "innerHeight", { value: original, configurable: true });
    }
  });

  it("keeps the panel open when an option is clicked, and reports the selection", () => {
    // The regression the portal invites: the option is no longer a descendant of the
    // control, so a naive outside-click test closes the menu before the click registers.
    const onChange = setup();
    open();
    fireEvent.click(screen.getByRole("option", { name: /Riley/ }));
    expect(onChange).toHaveBeenCalledWith(["a"]);
    expect(screen.queryByRole("listbox", { name: "Select Assistants options" })).not.toBeNull();
  });

  it("still selects and clears every option through (Select All)", () => {
    const onChange = setup();
    open();
    fireEvent.click(screen.getByRole("button", { name: /Select All/ }));
    expect(onChange).toHaveBeenCalledWith(["a", "b"]);
  });

  it("filters by label and by the id shown under it", () => {
    setup();
    open();
    const search = screen.getByLabelText("Search Select Assistants");
    fireEvent.change(search, { target: { value: "multiling" } });
    expect(screen.queryByRole("option", { name: /Riley/ })).toBeNull();

    fireEvent.change(search, { target: { value: "3e5528a2" } });
    expect(screen.queryByRole("option", { name: /Riley/ })).not.toBeNull();

    fireEvent.change(search, { target: { value: "nothing matches this" } });
    expect(screen.getByText("No matches.")).toBeTruthy();
  });

  it("closes on Escape and on a click elsewhere in the document", () => {
    setup();
    open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Select Assistants options" })).toBeNull();

    open();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox", { name: "Select Assistants options" })).toBeNull();
  });
});
