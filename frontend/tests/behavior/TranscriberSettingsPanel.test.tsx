import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { languageForProvider, TranscriberSettingsPanel } from "@/features/assistants/TranscriberSettingsPanel";
import type { ModelCatalogEntry } from "@/lib/api/catalog";

/**
 * The Assistant transcriber picker.
 *
 * It used to offer a hard-coded list that included providers an Assistant cannot select, and saved
 * only the model's DISPLAY NAME -- never the provider. Picking "Flux General English" stored that
 * label under whatever provider was already set, and the runtime turned it into
 * `flux-general-english`, which Deepgram does not have. These tests prove it reads the server
 * catalogue and saves a provider together with a real model id.
 */
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/catalog", () => ({ fetchModelCatalog: fetchMock }));

function entry(overrides: Partial<ModelCatalogEntry>): ModelCatalogEntry {
  return {
    provider: "deepgram", kind: "transcriber", source: "reference", reason: null,
    executable: true, selectable: true,
    models: { values: ["nova-3", "flux-general-en"], acceptsUnlisted: true },
    languages: { values: ["en", "en-US"], acceptsUnlisted: true },
    voices: null,
    ...overrides,
  };
}

const CATALOG: ModelCatalogEntry[] = [
  entry({}),
  entry({ provider: "gladia", executable: false, models: { values: ["solaria-1"], acceptsUnlisted: false } }),
  // Closed language list without `en-US`, the way the reference catalogue lists AssemblyAI.
  entry({
    provider: "assembly-ai", executable: false,
    models: { values: ["universal-streaming-english"], acceptsUnlisted: false },
    languages: { values: ["multi", "en", "es"], acceptsUnlisted: false },
  }),
  // Catalogued but not selectable by an Assistant: must never be offered.
  entry({ provider: "openai", executable: false, selectable: false, models: { values: ["gpt-4o-transcribe"], acceptsUnlisted: false } }),
];

const CURRENT = { provider: "deepgram", model: "nova-3", language: "en-US" };

async function openModelPicker() {
  await userEvent.click(screen.getByRole("button", { expanded: false, name: /nova-3/ }));
}

describe("TranscriberSettingsPanel model picker", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(CATALOG);
  });
  afterEach(() => cleanup());

  it("shows the Assistant's saved transcriber model rather than a default", () => {
    render(<TranscriberSettingsPanel open onClose={() => {}} current={CURRENT} />);
    expect(screen.getAllByText("nova-3").length).toBeGreaterThan(0);
  });

  it("lists real transcriber ids from selectable providers only", async () => {
    render(<TranscriberSettingsPanel open onClose={() => {}} current={CURRENT} />);
    await openModelPicker();
    expect(await screen.findByText("flux-general-en")).toBeTruthy();
    expect(screen.getByText("solaria-1")).toBeTruthy();
    expect(screen.queryByText("gpt-4o-transcribe")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith({ kind: "transcriber" }, expect.any(AbortSignal));
  });

  it("saves the provider together with the model id, never a display name", async () => {
    const onModelChange = vi.fn();
    render(<TranscriberSettingsPanel open onClose={() => {}} current={CURRENT} onModelChange={onModelChange} />);
    await openModelPicker();
    await userEvent.click(await screen.findByText("solaria-1"));
    expect(onModelChange).toHaveBeenCalledWith({ provider: "gladia", model: "solaria-1" });
  });

  it("moves the saved language to one the new provider lists, so the pick can still be published", async () => {
    const onModelChange = vi.fn();
    render(<TranscriberSettingsPanel open onClose={() => {}} current={CURRENT} onModelChange={onModelChange} />);
    await openModelPicker();
    await userEvent.click(await screen.findByText("universal-streaming-english"));
    expect(onModelChange).toHaveBeenCalledWith({ provider: "assembly-ai", model: "universal-streaming-english", language: "en" });
  });
});

describe("languageForProvider", () => {
  const closed = entry({ languages: { values: ["multi", "en", "pt"], acceptsUnlisted: false } });

  it("keeps the saved language when the list is open, absent, or already lists it", () => {
    expect(languageForProvider(entry({}), "xx-YY")).toBeUndefined();
    expect(languageForProvider(entry({ languages: null }), "en-US")).toBeUndefined();
    expect(languageForProvider(undefined, "en-US")).toBeUndefined();
    expect(languageForProvider(closed, "en")).toBeUndefined();
  });

  it("moves a regional language to its listed base subtag", () => {
    expect(languageForProvider(closed, "en-US")).toBe("en");
    expect(languageForProvider(closed, "pt_BR")).toBe("pt");
  });

  it("never guesses a language the provider does not list", () => {
    expect(languageForProvider(closed, "de-DE")).toBeUndefined();
    expect(languageForProvider(closed, "de")).toBeUndefined();
  });
});
