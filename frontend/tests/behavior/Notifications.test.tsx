import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toast, useToast, type ToastTone } from "@/features/monitoring/issue-ui";

/**
 * One notification surface, bottom right, for confirmations and failures alike.
 *
 * The component previously accepted a `tone` prop and ignored it, so a failure rendered
 * identically to a confirmation -- the only thing distinguishing "Squad saved" from "Could not
 * save" was the text. Errors also have to be announced assertively and stay up long enough to
 * be read and acted on.
 */
function Harness() {
  const { toast, show, dismiss } = useToast();
  const [tone, setTone] = useState<ToastTone>("success");
  return (
    <div>
      <button type="button" onClick={() => show("Squad saved", "Your squad has been successfully saved.", tone)}>
        raise
      </button>
      <button type="button" onClick={() => setTone("error")}>use error tone</button>
      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}

const raise = () => fireEvent.click(screen.getByText("raise"));

describe("notification surface", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("shows nothing until something is raised", () => {
    render(<Harness />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("announces a confirmation politely", () => {
    render(<Harness />);
    raise();

    const node = screen.getByRole("status");
    expect(node.textContent).toContain("Your squad has been successfully saved.");
    expect(node.getAttribute("aria-live")).toBe("polite");
  });

  it("announces a failure assertively and distinguishably", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("use error tone"));
    raise();

    const node = screen.getByRole("alert");
    expect(node.getAttribute("aria-live")).toBe("assertive");
    // Visually distinct, not merely different text.
    expect(node.className).toMatch(/border-red/);
  });

  it("keeps a failure up longer than a confirmation", () => {
    render(<Harness />);
    raise();
    act(() => { vi.advanceTimersByTime(3_500); });
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByText("use error tone"));
    raise();
    act(() => { vi.advanceTimersByTime(3_500); });
    // Still readable: a failure names something the reader has to act on.
    expect(screen.getByRole("alert")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("dismisses on click", () => {
    render(<Harness />);
    raise();
    fireEvent.click(screen.getByRole("status"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  /**
   * A second message must not inherit the first one's timer, or it disappears early -- which
   * is exactly what happens when a save fails immediately after one succeeded.
   */
  it("gives a replacement message its own full lifetime", () => {
    render(<Harness />);
    raise();
    act(() => { vi.advanceTimersByTime(3_000); });
    raise();
    act(() => { vi.advanceTimersByTime(1_000); });

    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("renders bottom right, above dialogs", () => {
    render(<Harness />);
    raise();
    const node = screen.getByRole("status");
    expect(node.className).toMatch(/fixed/);
    expect(node.className).toMatch(/bottom-5/);
    expect(node.className).toMatch(/right-5/);
  });
});
