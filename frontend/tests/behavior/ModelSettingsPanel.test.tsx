import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModelSettingsPanel } from "@/features/assistants/ModelSettingsPanel";
import type { ModelCatalogEntry } from "@/lib/api/catalog";

/**
 * The Assistant model picker.
 *
 * It used to list a hardcoded catalogue and save each model's DISPLAY NAME ("GPT-5.5") as the
 * model id, which the provider refused at call time and the server now refuses at publish. These
 * tests prove it reads the server catalogue and saves a provider together with a real model id.
 */
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/catalog", () => ({ fetchModelCatalog: fetchMock }));

function entry(overrides: Partial<ModelCatalogEntry>): ModelCatalogEntry {
  return {
    provider: "openai", kind: "model", source: "reference", reason: null,
    executable: true, selectable: true,
    models: { values: ["gpt-4o", "gpt-4.1"], acceptsUnlisted: false },
    languages: null, voices: null,
    ...overrides,
  };
}

const CATALOG: ModelCatalogEntry[] = [
  entry({}),
  entry({ provider: "anthropic", executable: false, models: { values: ["claude-sonnet-4-5-20250929"], acceptsUnlisted: false } }),
  entry({ provider: "custom-llm", executable: false, models: { values: [], acceptsUnlisted: true } }),
  // Catalogued but not selectable by an Assistant: must never be offered.
  entry({ provider: "google", executable: false, selectable: false, models: { values: ["gemini-2.5-flash"], acceptsUnlisted: false } }),
];

async function openPicker() {
  await userEvent.click(screen.getByRole("button", { expanded: false, name: /gpt-4o|No model selected/ }));
}

describe("ModelSettingsPanel model picker", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(CATALOG);
  });
  afterEach(() => cleanup());

  it("shows the Assistant's saved model rather than a default", () => {
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "anthropic", model: "claude-sonnet-4-5-20250929" }} />);
    expect(screen.getByText("claude-sonnet-4-5-20250929")).toBeTruthy();
  });

  it("does not load the catalogue while the panel is closed", () => {
    render(<ModelSettingsPanel open={false} onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} />);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists real model ids from selectable providers only", async () => {
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} />);
    await openPicker();
    expect(await screen.findByText("gpt-4.1")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5-20250929")).toBeTruthy();
    expect(screen.queryByText("gemini-2.5-flash")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith({ kind: "model" }, expect.any(AbortSignal));
  });

  it("saves the provider together with the model id, never a display name", async () => {
    const onModelChange = vi.fn();
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} onModelChange={onModelChange} />);
    await openPicker();
    await userEvent.click(await screen.findByText("claude-sonnet-4-5-20250929"));
    expect(onModelChange).toHaveBeenCalledWith({ provider: "anthropic", model: "claude-sonnet-4-5-20250929" });
  });

  it("accepts a typed model id only for a chosen provider whose list accepts unlisted ids", async () => {
    const onModelChange = vi.fn();
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} onModelChange={onModelChange} />);
    await openPicker();
    await screen.findByText("gpt-4.1");

    // No provider chosen yet: a typed id is not offered, so it cannot land under the wrong provider.
    await userEvent.type(screen.getByLabelText("Search provider models"), "acme-finetune-v7");
    expect(screen.queryByText(/Use “acme-finetune-v7”/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /Provider: All/ }));
    await userEvent.click(screen.getByRole("button", { name: /Custom LLM/ }));
    await userEvent.click(await screen.findByText(/Use “acme-finetune-v7”/));
    expect(onModelChange).toHaveBeenCalledWith({ provider: "custom-llm", model: "acme-finetune-v7" });
  });

  it("never offers a typed id for a provider with a closed list", async () => {
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} />);
    await openPicker();
    await screen.findByText("gpt-4.1");
    await userEvent.click(screen.getByRole("button", { name: /Provider: All/ }));
    await userEvent.click(screen.getByRole("button", { name: /^✓?OpenAI$/ }));
    await userEvent.type(screen.getByLabelText("Search provider models"), "GPT-5.5");
    expect(screen.queryByText(/Use “GPT-5.5”/)).toBeNull();
    expect(screen.getByText("No models match.")).toBeTruthy();
  });

  it("reports a catalogue failure without losing the saved model", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    render(<ModelSettingsPanel open onClose={() => {}} current={{ provider: "openai", model: "gpt-4o" }} />);
    await openPicker();
    expect(await screen.findByText("Could not load the model catalogue. The current model is unchanged.")).toBeTruthy();
    expect(screen.getAllByText("gpt-4o").length).toBeGreaterThan(0);
  });
});
