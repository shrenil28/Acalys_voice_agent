import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AssistantAdvancedTab } from "@/features/assistants/tabs/AssistantAdvancedTab";
import type { AdvancedConfig } from "@/types/acalys-assistant";

/**
 * The Assistant's Voicemail Message.
 *
 * It was a `useState` that nothing ever saved: typing a message, leaving the tab and coming
 * back showed an empty box, and the runtime had nothing to speak -- which is why the voicemail
 * Tool's "use assistant voicemail message" mode was refused outright. These tests pin that it is
 * server state now.
 */
vi.mock("@/features/assistants/use-runtime-server", () => ({
  useRuntimeServer: () => ({
    status: { kind: "ready" }, config: null, dirty: false,
    update: vi.fn(), reset: vi.fn(), reload: vi.fn(), save: vi.fn(),
  }),
}));
vi.mock("@/features/assistants/use-credentials", () => ({
  useCredentials: () => ({ items: [], error: null }),
}));
vi.mock("@/features/assistants/AssistantPlatformWebhook", () => ({
  AssistantPlatformWebhook: () => null,
}));

function advanced(overrides: Partial<AdvancedConfig> = {}): AdvancedConfig {
  return {
    silenceTimeoutSeconds: 30,
    maxDurationSeconds: 600,
    backgroundSound: "off",
    recordingEnabled: true,
    transcriptPlan: { enabled: true, assistantName: "", userName: "" },
    loggingEnabled: true,
    privacyMode: false,
    fullMessageHistoryEnabled: false,
    voicemailMessage: "",
    serverUrlSecret: "",
    ...overrides,
  } as AdvancedConfig;
}

async function openMessagingSection(onUpdate = vi.fn(), config = advanced()) {
  render(<AssistantAdvancedTab assistantId="asst_1" advanced={config} onUpdateAdvanced={onUpdate} />);
  const section = screen.getAllByRole("button").find((button) => /Messaging/i.test(button.textContent ?? ""));
  if (section) await userEvent.click(section);
  return onUpdate;
}

afterEach(cleanup);

describe("Assistant voicemail message", () => {
  it("shows the message the Assistant has saved, not an empty box", async () => {
    await openMessagingSection(vi.fn(), advanced({ voicemailMessage: "Sorry we missed you." }));
    expect((screen.getByLabelText("Voicemail Message") as HTMLTextAreaElement).value)
      .toBe("Sorry we missed you.");
  });

  it("saves what is typed through the Assistant's advanced configuration", async () => {
    const onUpdate = await openMessagingSection();
    await userEvent.type(screen.getByLabelText("Voicemail Message"), "Hi");
    // Character by character, each one an update -- the editor's own save path, not local state.
    expect(onUpdate).toHaveBeenCalled();
    expect(onUpdate.mock.calls.every(([update]) => "voicemailMessage" in (update as object))).toBe(true);
    expect(onUpdate.mock.calls.at(-1)![0]).toEqual({ voicemailMessage: "i" });
  });

  it("bounds the message to what the API accepts", async () => {
    await openMessagingSection();
    // 1,000 characters, matching the schema, so the form cannot compose a value the save rejects.
    expect(screen.getByLabelText("Voicemail Message").getAttribute("maxlength")).toBe("1000");
  });
});
