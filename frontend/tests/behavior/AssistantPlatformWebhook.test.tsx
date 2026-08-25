import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchAssistantPlatformWebhook: vi.fn(),
  updateAssistantPlatformWebhook: vi.fn(),
}));

vi.mock("@/lib/api/assistants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/assistants")>("@/lib/api/assistants");
  return {
    ...actual,
    fetchAssistantPlatformWebhook: mocks.fetchAssistantPlatformWebhook,
    updateAssistantPlatformWebhook: mocks.updateAssistantPlatformWebhook,
  };
});

import { AssistantPlatformWebhook } from "@/features/assistants/AssistantPlatformWebhook";

const ASSISTANT_ID = "asst_1";
const OVERRIDE = "https://hooks.example.com/assistant";

function loaded(platformWebhookUrl = "", revision = 'W/"3"') {
  return { assistant: { id: ASSISTANT_ID, name: "A", platformWebhookUrl }, revision };
}

describe("assistant platform webhook override", () => {
  it("shows organization-default mode when no override is configured", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(""));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);

    await waitFor(() => expect(screen.queryByLabelText("Use organization default")).not.toBeNull());
    expect((screen.getByLabelText("Use organization default") as HTMLInputElement).checked).toBe(true);
    // No URL box until the user actually chooses to override.
    expect(screen.queryByLabelText("Assistant platform webhook URL")).toBeNull();
  });

  it("shows the configured override and where events currently go", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);

    await waitFor(() => expect(screen.queryByLabelText("Assistant platform webhook URL")).not.toBeNull());
    expect((screen.getByLabelText("Send this Assistant's events somewhere else") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Assistant platform webhook URL") as HTMLInputElement).value).toBe(OVERRIDE);
    expect(screen.getByRole("status").textContent ?? "").toContain(OVERRIDE);
  });

  it("saves a new override with the current revision as If-Match", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded("", 'W/"7"'));
    mocks.updateAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE, 'W/"8"'));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Use organization default")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Send this Assistant's events somewhere else"));
    fireEvent.change(screen.getByLabelText("Assistant platform webhook URL"), { target: { value: OVERRIDE } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mocks.updateAssistantPlatformWebhook).toHaveBeenCalledTimes(1));
    // Optimistic concurrency is preserved: the revision goes back as If-Match.
    expect(mocks.updateAssistantPlatformWebhook).toHaveBeenCalledWith(ASSISTANT_ID, OVERRIDE, 'W/"7"');
  });

  it("clears the override by choosing the organization default", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE));
    mocks.updateAssistantPlatformWebhook.mockResolvedValue(loaded(""));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Assistant platform webhook URL")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Use organization default"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Choosing the organization sends an empty string, which clears the override.
    await waitFor(() => expect(mocks.updateAssistantPlatformWebhook).toHaveBeenCalledWith(ASSISTANT_ID, "", expect.anything()));
  });

  it("does not enable Save until something actually changes", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Assistant platform webhook URL")).not.toBeNull());

    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Assistant platform webhook URL"), { target: { value: "https://other.example.com/x" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reverts an unsaved edit with Reset without calling the server", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Assistant platform webhook URL")).not.toBeNull());

    fireEvent.change(screen.getByLabelText("Assistant platform webhook URL"), { target: { value: "https://changed.example.com/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));

    expect((screen.getByLabelText("Assistant platform webhook URL") as HTMLInputElement).value).toBe(OVERRIDE);
    expect(mocks.updateAssistantPlatformWebhook).not.toHaveBeenCalled();
  });

  it("explains a stale-revision conflict instead of retrying blindly", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(""));
    mocks.updateAssistantPlatformWebhook.mockRejectedValue(
      Object.assign(new Error("The resource changed since it was loaded."), { status: 412 }),
    );
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Use organization default")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Send this Assistant's events somewhere else"));
    fireEvent.change(screen.getByLabelText("Assistant platform webhook URL"), { target: { value: OVERRIDE } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // A concurrent edit must be surfaced as such, with a way to reload rather than clobber.
    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("changed somewhere else"));
    expect(screen.queryByRole("button", { name: "Reload" })).not.toBeNull();
  });

  it("surfaces an ordinary save failure and keeps the pending edit", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(""));
    mocks.updateAssistantPlatformWebhook.mockRejectedValue(new Error("platformWebhookUrl must be a public HTTPS URL"));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);
    await waitFor(() => expect(screen.queryByLabelText("Use organization default")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Send this Assistant's events somewhere else"));
    fireEvent.change(screen.getByLabelText("Assistant platform webhook URL"), { target: { value: "http://insecure.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("public HTTPS URL"));
    // The user's work survives so they can correct it.
    expect((screen.getByLabelText("Assistant platform webhook URL") as HTMLInputElement).value).toBe("http://insecure.example.com");
  });

  it("recovers from a load failure via Retry", async () => {
    mocks.fetchAssistantPlatformWebhook
      .mockRejectedValueOnce(new Error("Network unreachable"))
      .mockResolvedValueOnce(loaded(OVERRIDE));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} />);

    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Network unreachable"));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.queryByLabelText("Assistant platform webhook URL")).not.toBeNull());
  });

  it("disables every control without edit permission", async () => {
    mocks.fetchAssistantPlatformWebhook.mockResolvedValue(loaded(OVERRIDE));
    render(<AssistantPlatformWebhook assistantId={ASSISTANT_ID} canEdit={false} />);
    await waitFor(() => expect(screen.queryByLabelText("Use organization default")).not.toBeNull());

    expect((screen.getByLabelText("Use organization default") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Assistant platform webhook URL") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(mocks.updateAssistantPlatformWebhook).not.toHaveBeenCalled();
  });
});
