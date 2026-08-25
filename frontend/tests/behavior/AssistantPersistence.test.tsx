import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Assistant edits used to be written to browser storage and nothing else, so a customer's
 * configuration never reached the API that stores it: it lived in one browser, invisible to
 * the runtime, to other members of the organization and to every other device.
 *
 * These tests assert the thing that was actually broken -- that each edit reaches the server,
 * with the right body, on the right endpoint -- rather than that local state changed, which
 * was true the whole time it was broken.
 */

const api = vi.hoisted(() => ({
  listAssistants: vi.fn(),
  createAssistant: vi.fn(),
  deleteAssistant: vi.fn(),
  patchAssistant: vi.fn(),
  patchAssistantSection: vi.fn(),
  duplicateAssistant: vi.fn(),
}));

vi.mock("@/lib/api/assistants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/assistants")>("@/lib/api/assistants");
  return { ...actual, ...api };
});

const navigation = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: vi.fn(),
  pathname: "/assistants",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => navigation.search,
}));

import { useAssistants } from "@/features/assistants/use-assistants";

function serverAssistant(overrides: Record<string, unknown> = {}) {
  return {
    id: "asst_1",
    name: "Riley",
    version: "v1",
    orgId: "org_1",
    folderId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    transcriber: { provider: "deepgram", model: "nova-2", language: "en" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0.7, systemPrompt: "", firstMessage: "", firstMessageMode: "assistant-speaks-first" },
    voice: { provider: "elevenlabs", voiceId: "rachel" },
    tools: [],
    analysis: {},
    advanced: {},
    platformWebhookUrl: "",
    runtimeServer: {},
    files: [],
    ...overrides,
  };
}

async function mounted() {
  const hook = renderHook(() => useAssistants());
  await waitFor(() => expect(hook.result.current.assistants.length).toBeGreaterThan(0));
  return hook;
}

beforeEach(() => {
  window.localStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.listAssistants.mockResolvedValue([serverAssistant()]);
  api.patchAssistant.mockImplementation(async () => ({ assistant: serverAssistant(), revision: 'W/"2"' }));
  api.patchAssistantSection.mockImplementation(async () => ({ assistant: serverAssistant(), revision: 'W/"2"' }));
});

describe("Assistant editor persistence", () => {
  it("sends a rename to the API instead of only to browser storage", async () => {
    const { result } = await mounted();
    act(() => result.current.updateAssistant("asst_1", { name: "Renamed" }));
    await waitFor(() => expect(api.patchAssistant).toHaveBeenCalledTimes(1));
    expect(api.patchAssistant.mock.calls[0]![0]).toBe("asst_1");
    expect(api.patchAssistant.mock.calls[0]![1]).toEqual({ name: "Renamed" });
  });

  it.each([
    ["updateModelConfig", "model", { temperature: 0.2 }],
    ["updateVoiceConfig", "voice", { voiceId: "adam" }],
    ["updateTranscriberConfig", "transcriber", { language: "fr" }],
    ["updateAnalysisConfig", "analysis", { summaryPrompt: "Summarise" }],
    ["updateAdvancedConfig", "advanced", { hipaaEnabled: true }],
  ])("routes %s to the %s endpoint with exactly what changed", async (method, section, updates) => {
    const { result } = await mounted();
    act(() => {
      (result.current as unknown as Record<string, (id: string, u: unknown) => void>)[method]!("asst_1", updates);
    });
    await waitFor(() => expect(api.patchAssistantSection).toHaveBeenCalledTimes(1));
    const [id, sentSection, body] = api.patchAssistantSection.mock.calls[0]!;
    expect(id).toBe("asst_1");
    expect(sentSection).toBe(section);
    // Only the changed keys: sending the whole section would overwrite a concurrent edit to a
    // field this form never touched.
    expect(body).toEqual(updates);
  });

  it("sends the revision as If-Match, and adopts the one the server returns", async () => {
    api.patchAssistantSection.mockResolvedValueOnce({ assistant: serverAssistant(), revision: 'W/"7"' });
    const { result } = await mounted();

    act(() => result.current.updateModelConfig("asst_1", { temperature: 0.1 }));
    await waitFor(() => expect(api.patchAssistantSection).toHaveBeenCalledTimes(1));

    act(() => result.current.updateModelConfig("asst_1", { temperature: 0.3 }));
    await waitFor(() => expect(api.patchAssistantSection).toHaveBeenCalledTimes(2));
    // The second save carries the revision the first one returned, so a stale editor
    // conflicts instead of silently overwriting.
    expect(api.patchAssistantSection.mock.calls[1]![3]).toBe('W/"7"');
  });

  it("rolls the editor back and reports the failure when the server rejects a save", async () => {
    api.patchAssistantSection.mockRejectedValueOnce(new Error("Precondition failed"));
    const { result } = await mounted();
    const before = result.current.assistants[0]!.model.temperature;

    act(() => result.current.updateModelConfig("asst_1", { temperature: 1.9 }));
    await waitFor(() => expect(result.current.saveError).toBe("Precondition failed"));
    // Left showing the rejected value, the editor would claim a change the server never took.
    expect(result.current.assistants[0]!.model.temperature).toBe(before);
  });

  it("refuses to save a field the API does not accept rather than dropping it", async () => {
    const { result } = await mounted();
    // Silently dropping is how a form ends up looking saved while the value never left the
    // browser -- the exact failure this change removes.
    expect(() =>
      result.current.updateAssistant("asst_1", { somethingNew: true } as never),
    ).toThrow(/does not accept it/);
  });

  it("drops server-owned fields quietly, since only the server assigns them", async () => {
    const { result } = await mounted();
    act(() =>
      result.current.updateAssistant("asst_1", {
        name: "Kept",
        id: "asst_forged",
        orgId: "org_other",
        createdAt: "1999-01-01T00:00:00.000Z",
      } as never),
    );
    await waitFor(() => expect(api.patchAssistant).toHaveBeenCalledTimes(1));
    expect(api.patchAssistant.mock.calls[0]![1]).toEqual({ name: "Kept" });
  });

  it("creates a template Assistant server-side, carrying its whole configuration", async () => {
    api.createAssistant.mockResolvedValue(serverAssistant({ id: "asst_from_template", name: "Template" }));
    const { result } = await mounted();

    await act(async () => {
      await result.current.createAssistantFromTemplate("customer-support" as never);
    });

    expect(api.createAssistant).toHaveBeenCalledTimes(1);
    const body = api.createAssistant.mock.calls[0]![0] as Record<string, unknown>;
    // Created bare and patched afterwards, the stored Assistant would briefly not be the one
    // the template describes -- and would stay that way if the follow-up never landed.
    for (const section of ["model", "voice", "transcriber", "analysis", "advanced", "tools"]) {
      expect(body).toHaveProperty(section);
    }
    // The server's identity, not one invented here.
    expect(result.current.assistants.some((a) => a.id === "asst_from_template")).toBe(true);
  });

  it("duplicates through the server rather than cloning in the browser", async () => {
    api.duplicateAssistant.mockResolvedValue(serverAssistant({ id: "asst_copy", name: "Riley (Copy)" }));
    const { result } = await mounted();

    await act(async () => {
      await result.current.duplicateAssistant("asst_1");
    });

    expect(api.duplicateAssistant).toHaveBeenCalledTimes(1);
    expect(api.duplicateAssistant.mock.calls[0]![0]).toBe("asst_1");
    // An idempotency key, so a retry after a lost response returns the original copy rather
    // than making a second one.
    expect(typeof api.duplicateAssistant.mock.calls[0]![1]).toBe("string");
    expect(api.duplicateAssistant.mock.calls[0]![1]).not.toBe("");
    expect(result.current.assistants.some((a) => a.id === "asst_copy")).toBe(true);
  });

  it("makes no request when an update carries nothing the API accepts", async () => {
    const { result } = await mounted();
    act(() => result.current.updateAssistant("asst_1", { id: "asst_forged" } as never));
    // A request with an empty body is rejected by the server's own "at least one field" rule.
    expect(api.patchAssistant).not.toHaveBeenCalled();
  });
});
