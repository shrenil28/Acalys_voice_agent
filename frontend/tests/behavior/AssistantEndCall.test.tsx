import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AssistantAdvancedTab, parseEndCallPhrases } from "@/features/assistants/tabs/AssistantAdvancedTab";
import type { AdvancedConfig } from "@/types/acalys-assistant";

/**
 * The Assistant's end-call message and phrases. Both were component state that nothing saved;
 * these pin that they are the Assistant's own settings now, in the server's shape.
 */
vi.mock("@/features/assistants/use-runtime-server", () => ({
  useRuntimeServer: () => ({
    status: { kind: "ready" }, config: null, dirty: false,
    update: vi.fn(), reset: vi.fn(), reload: vi.fn(), save: vi.fn(),
  }),
}));
vi.mock("@/features/assistants/use-credentials", () => ({ useCredentials: () => ({ items: [], error: null }) }));
vi.mock("@/features/assistants/AssistantPlatformWebhook", () => ({ AssistantPlatformWebhook: () => null }));

function advanced(overrides: Partial<AdvancedConfig> = {}): AdvancedConfig {
  return {
    silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off", recordingEnabled: true,
    transcriptPlan: { enabled: true, assistantName: "", userName: "" }, loggingEnabled: true, privacyMode: false,
    fullMessageHistoryEnabled: false, voicemailMessage: "", serverUrlSecret: "", ...overrides,
  } as AdvancedConfig;
}

async function openMessaging(config: AdvancedConfig) {
  const onUpdate = vi.fn();
  render(<AssistantAdvancedTab assistantId="asst_1" advanced={config} onUpdateAdvanced={onUpdate} />);
  const section = screen.getAllByRole("button").find((button) => /Messaging/i.test(button.textContent ?? ""));
  if (section) await userEvent.click(section);
  return onUpdate;
}

afterEach(cleanup);

describe("end-call settings", () => {
  it("shows and saves the end-call message as typed", async () => {
    const onUpdate = await openMessaging(advanced({ endCallMessage: "Bye" }));
    const box = screen.getByLabelText("End Call Message") as HTMLTextAreaElement;
    expect(box.value).toBe("Bye");
    expect(box.getAttribute("maxlength")).toBe("1000");
    await userEvent.type(box, "!");
    expect(onUpdate).toHaveBeenLastCalledWith({ endCallMessage: "Bye!" });
  });

  it("saves phrases once, on blur, as a clean list", async () => {
    const onUpdate = await openMessaging(advanced({ endCallPhrases: ["goodbye"] }));
    const box = screen.getByLabelText("End Call Phrases") as HTMLTextAreaElement;
    expect(box.value).toBe("goodbye");
    await userEvent.clear(box);
    await userEvent.type(box, "goodbye,  have a GREAT day , Goodbye, x,");
    expect(onUpdate).not.toHaveBeenCalled();
    fireEvent.blur(box);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenLastCalledWith({ endCallPhrases: ["goodbye", "have a GREAT day"] });
  });

  it("does not save when nothing changed", async () => {
    const onUpdate = await openMessaging(advanced({ endCallPhrases: ["goodbye", "talk soon"] }));
    fireEvent.blur(screen.getByLabelText("End Call Phrases"));
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("parsing end-call phrases", () => {
  it("trims, deduplicates case-insensitively, and holds to the server's limits", () => {
    expect(parseEndCallPhrases("")).toEqual([]);
    expect(parseEndCallPhrases(` bye now ,${"a".repeat(200)}`)).toEqual(["bye now", "a".repeat(140)]);
    expect(parseEndCallPhrases(Array.from({ length: 60 }, (_, index) => `phrase ${index}`).join(","))).toHaveLength(50);
  });
});
