import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AssistantEditorHeader } from "@/features/assistants/AssistantEditorHeader";

/**
 * Publishing is what makes an Assistant callable.
 *
 * The runtime resolves a call against the PUBLISHED version and refuses an Assistant that has
 * none -- including one reached as a Squad member. This control rendered as a `disabled`
 * label with `pointer-events-none` for the whole life of the editor, so an Assistant built in
 * the dashboard could never be called, and the only symptom was a conflict raised at call
 * time telling the user to do something the UI gave them no way to do.
 */
function renderHeader(over: Partial<Parameters<typeof AssistantEditorHeader>[0]> = {}) {
  const onPublish = vi.fn();
  render(
    <AssistantEditorHeader
      assistant={{ id: "asst_1", name: "Scheduler", version: "v1" }}
      onRename={() => undefined}
      onToggleListPanel={() => undefined}
      onStartCall={() => undefined}
      onMoreAction={() => undefined}
      onTalkAction={() => undefined}
      onViewFullHistory={() => undefined}
      onOpenComposer={() => undefined}
      onPublish={onPublish}
      versions={[]}
      {...over}
    />,
  );
  return { onPublish };
}

describe("publishing from the assistant editor", () => {
  it("offers publish as a real action", () => {
    renderHeader();
    const button = screen.getByLabelText("Publish");

    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.className).not.toMatch(/pointer-events-none/);
  });

  it("invokes publish when clicked", () => {
    const { onPublish } = renderHeader();

    fireEvent.click(screen.getByLabelText("Publish"));

    expect(onPublish).toHaveBeenCalledTimes(1);
  });

  it("reports progress and refuses a second click while in flight", () => {
    const { onPublish } = renderHeader({ publishing: true });
    const button = screen.getByLabelText("Publishing");

    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(onPublish).not.toHaveBeenCalled();
  });
});
