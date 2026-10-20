import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VoicemailDetectionSettings } from "@/features/assistants/tabs/VoicemailDetectionSettings";
import type { AdvancedConfig } from "@/types/acalys-assistant";

/**
 * Automatic voicemail detection in the Advanced tab.
 *
 * The section used to be a provider dropdown held in component state and never saved. These
 * tests pin that every control writes the Assistant's `voicemailDetection` / `voicemailAudio`,
 * whole, in the server's shape.
 */

const RUNTIME = {
  detector: "runtime", type: "audio", beepMaxWaitSeconds: 30,
  backoff: { startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 },
} as const;

function advanced(overrides: Partial<AdvancedConfig> = {}): AdvancedConfig {
  return {
    silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off", recordingEnabled: true,
    transcriptPlan: { enabled: true, assistantName: "", userName: "" }, loggingEnabled: true, privacyMode: false,
    fullMessageHistoryEnabled: false, voicemailMessage: "Please call us back.", serverUrlSecret: "",
    ...overrides,
  } as AdvancedConfig;
}

function renderSettings(config: AdvancedConfig) {
  const onUpdate = vi.fn();
  render(<VoicemailDetectionSettings advanced={config} onUpdateAdvanced={onUpdate} />);
  return onUpdate;
}

async function choose(label: string, option: string) {
  await userEvent.click(screen.getByRole("button", { name: label }));
  await userEvent.click(screen.getByRole("button", { name: option }));
}

afterEach(cleanup);

describe("voicemail detection settings", () => {
  it("is off by default and turns on with the runtime's own defaults", async () => {
    const onUpdate = renderSettings(advanced());
    expect(screen.getByRole("button", { name: "Voicemail Detection" }).textContent).toContain("Off");
    expect(screen.queryByLabelText("Beep Max Wait")).toBeNull();
    await choose("Voicemail Detection", "Acalys (Recommended)");
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: RUNTIME });
  });

  it("offers only what Acalys can run: no provider that would silently become the same detector", async () => {
    renderSettings(advanced());
    await userEvent.click(screen.getByRole("button", { name: "Voicemail Detection" }));
    for (const gone of ["Google", "OpenAI", "Twilio"]) expect(screen.queryByRole("button", { name: gone })).toBeNull();
  });

  it("writes the whole plan on every change, keeping the other settings", async () => {
    const stored = { ...RUNTIME, type: "transcript", beepMaxWaitSeconds: 12, backoff: { startAtSeconds: 2, frequencySeconds: 3, maxRetries: 4 } } as const;
    const onUpdate = renderSettings(advanced({ voicemailDetection: stored }));
    expect((screen.getByLabelText("Beep Max Wait") as HTMLInputElement).value).toBe("12");

    fireEvent.change(screen.getByLabelText("Voicemail Max Checks"), { target: { value: "9" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: { ...stored, backoff: { ...stored.backoff, maxRetries: 9 } } });

    await choose("Voicemail Detection Type", "Audio + transcript");
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: { ...stored, type: "audio" } });

    await choose("Voicemail Detection", "Off");
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: "off" });
  });

  it("fills a partial stored plan with the runtime's defaults rather than dropping them", () => {
    const onUpdate = renderSettings(advanced({ voicemailDetection: { detector: "runtime" } }));
    fireEvent.change(screen.getByLabelText("Beep Max Wait"), { target: { value: "45" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: { ...RUNTIME, beepMaxWaitSeconds: 45 } });
  });

  it("shows an imported carrier plan as unavailable, and replaces it on request", async () => {
    const onUpdate = renderSettings(advanced({
      voicemailDetection: { detector: "carrier", beepMaxWaitSeconds: 20, carrier: { detectionTypes: ["machine_end_beep"] } },
    }));
    expect(screen.getByRole("button", { name: "Voicemail Detection" }).textContent).toContain("Carrier (unavailable)");
    expect(screen.getByRole("alert").textContent).toMatch(/cannot be\s+published/);
    await choose("Voicemail Detection", "Acalys (Recommended)");
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailDetection: { ...RUNTIME, beepMaxWaitSeconds: 20 } });
  });

  it("says a mailbox is hung up on when there is nothing to leave", () => {
    renderSettings(advanced({ voicemailDetection: RUNTIME, voicemailMessage: "  " }));
    expect(screen.getByText(/hung up on without leaving a message/)).toBeTruthy();
    cleanup();
    renderSettings(advanced({ voicemailDetection: RUNTIME, voicemailMessage: "", voicemailAudio: { url: "https://cdn.example.com/m.mp3" } }));
    expect(screen.queryByText(/hung up on without leaving a message/)).toBeNull();
  });
});

describe("voicemail audio settings", () => {
  const withAudio = (audio: AdvancedConfig["voicemailAudio"]) => advanced({ voicemailDetection: RUNTIME, voicemailAudio: audio });

  it("saves a valid https link on blur, and never a half-typed or unsafe one", async () => {
    const onUpdate = renderSettings(withAudio(null));
    const input = screen.getByLabelText("Voicemail Audio URL");
    await userEvent.type(input, "http://cdn.example.com/m.mp3");
    fireEvent.blur(input);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("https://");

    await userEvent.clear(input);
    await userEvent.type(input, " https://cdn.example.com/m.mp3 ");
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailAudio: { url: "https://cdn.example.com/m.mp3" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the audio when the link is emptied", async () => {
    const onUpdate = renderSettings(withAudio({ url: "https://cdn.example.com/m.mp3", sha256: "a".repeat(64) }));
    const input = screen.getByLabelText("Voicemail Audio URL");
    await userEvent.clear(input);
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailAudio: null });
  });

  it("pins a digest only when it is one, and drops the pin when the link changes", async () => {
    const onUpdate = renderSettings(withAudio({ url: "https://cdn.example.com/m.mp3" }));
    const digest = screen.getByLabelText("Voicemail Audio SHA-256");
    await userEvent.type(digest, "not-a-digest");
    fireEvent.blur(digest);
    expect(onUpdate).not.toHaveBeenCalled();

    await userEvent.clear(digest);
    await userEvent.type(digest, "AB".repeat(32));
    fireEvent.blur(digest);
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailAudio: { url: "https://cdn.example.com/m.mp3", sha256: "ab".repeat(32) } });

    const url = screen.getByLabelText("Voicemail Audio URL");
    await userEvent.clear(url);
    await userEvent.type(url, "https://cdn.example.com/new.wav");
    fireEvent.blur(url);
    expect(onUpdate).toHaveBeenLastCalledWith({ voicemailAudio: { url: "https://cdn.example.com/new.wav" } });
  });
});
