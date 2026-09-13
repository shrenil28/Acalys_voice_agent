import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VoiceSettingsPanel } from "@/features/assistants/VoiceSettingsPanel";
import type { ModelCatalogEntry } from "@/lib/api/catalog";

/**
 * The Assistant voice editor.
 *
 * It used to offer twelve named Acalys voices that the runtime ignored -- every one spoke the same
 * managed voice -- and saved only a voice id, never the provider, so a name like "clara" landed
 * under OpenAI or Deepgram, which have no such voice. These tests prove it offers real provider
 * voices from the server catalogue and saves the provider, voice id and model together.
 */
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/catalog", () => ({ fetchModelCatalog: fetchMock }));

function entry(overrides: Partial<ModelCatalogEntry>): ModelCatalogEntry {
  return {
    provider: "openai", kind: "voice", source: "reference", reason: null,
    executable: true, selectable: true,
    models: { values: ["tts-1", "gpt-4o-mini-tts"], acceptsUnlisted: false },
    languages: null,
    voices: { values: [], acceptsUnlisted: true },
    ...overrides,
  };
}

const CATALOG: ModelCatalogEntry[] = [
  entry({
    provider: "deepgram",
    models: { values: ["aura", "aura-2"], acceptsUnlisted: false },
    voices: { values: ["thalia", "orion"], acceptsUnlisted: false },
  }),
  entry({}),
  entry({ provider: "elevenlabs", executable: true, models: { values: ["eleven_turbo_v2_5"], acceptsUnlisted: false } }),
  // Never offered: the managed voice speaks one voice whatever is picked.
  entry({ provider: "acalys", models: null }),
  // Catalogued but not selectable by an Assistant.
  entry({ provider: "xai", selectable: false, models: null }),
];

const ACALYS_DEFAULT = { provider: "acalys", voiceId: "elliot-acalys-001", name: "Elliot" };

async function choose(label: string, option: string) {
  await userEvent.click(await screen.findByRole("button", { name: label }));
  await userEvent.click(await screen.findByRole("button", { name: new RegExp(`^${option}`) }));
}

describe("VoiceSettingsPanel voice editor", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(CATALOG);
  });
  afterEach(() => cleanup());

  it("offers selectable provider voices only, never Acalys voices", async () => {
    render(<VoiceSettingsPanel open onClose={() => {}} current={ACALYS_DEFAULT} />);
    await userEvent.click(await screen.findByRole("button", { name: "Voice provider" }));
    expect(screen.getByRole("button", { name: /^Deepgram/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^OpenAI/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^acalys/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^xai/i })).toBeNull();
    expect(screen.queryByText("Clara")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith({ kind: "voice" }, expect.any(AbortSignal));
  });

  it("says what the current voice is when its provider is not offered", async () => {
    render(<VoiceSettingsPanel open onClose={() => {}} current={ACALYS_DEFAULT} />);
    expect(await screen.findByText(/Current voice: Elliot/)).toBeTruthy();
  });

  it("saves a listed Deepgram voice with its provider, and nothing before a voice is chosen", async () => {
    const onVoiceChange = vi.fn();
    render(<VoiceSettingsPanel open onClose={() => {}} current={ACALYS_DEFAULT} onVoiceChange={onVoiceChange} />);
    await choose("Voice provider", "Deepgram");
    // Switching provider alone would store half a configuration.
    expect(onVoiceChange).not.toHaveBeenCalled();
    await choose("Voice", "Thalia");
    expect(onVoiceChange).toHaveBeenLastCalledWith({ provider: "deepgram", voiceId: "thalia", name: "Thalia" });
    await choose("Voice model", "aura-2");
    expect(onVoiceChange).toHaveBeenLastCalledWith({ provider: "deepgram", voiceId: "thalia", name: "Thalia", model: "aura-2" });
  });

  it("takes a typed voice id for a provider whose voices live in the customer's own library", async () => {
    const onVoiceChange = vi.fn();
    render(<VoiceSettingsPanel open onClose={() => {}} current={ACALYS_DEFAULT} onVoiceChange={onVoiceChange} />);
    await choose("Voice provider", "ElevenLabs");
    expect(screen.queryByRole("button", { name: "Voice" })).toBeNull();
    const useVoice = screen.getByRole("button", { name: "Use voice" });
    expect((useVoice as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(screen.getByLabelText("Voice id"), "21m00Tcm4TlvDq8ikWAM");
    await userEvent.click(useVoice);
    expect(onVoiceChange).toHaveBeenLastCalledWith({ provider: "elevenlabs", voiceId: "21m00Tcm4TlvDq8ikWAM", name: "21m00Tcm4TlvDq8ikWAM" });
  });

  it("shows the saved provider voice rather than starting empty", async () => {
    render(<VoiceSettingsPanel open onClose={() => {}} current={{ provider: "deepgram", voiceId: "orion", name: "Orion", model: "aura-2" }} />);
    expect((await screen.findByRole("button", { name: "Voice provider" })).textContent).toContain("Deepgram");
    expect(screen.getByRole("button", { name: "Voice" }).textContent).toContain("Orion");
    expect(screen.getByRole("button", { name: "Voice model" }).textContent).toContain("aura-2");
  });
});
