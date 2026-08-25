import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Assistant's Tools tab listed a hardcoded catalogue and kept attachments in component
 * state, so the tools on offer were not the organization's tools and attaching one changed
 * nothing the server would ever see.
 *
 * What is asserted here is the part that was missing: that the catalogue and the attachments
 * come from the API, that a change is saved as the customer's intent rather than the values
 * the server resolved it to, and that versions are fetched per Tool instead of one request
 * per Tool on every visit.
 */

const api = vi.hoisted(() => ({
  listTools: vi.fn(),
  listToolVersions: vi.fn(),
  fetchAssistantToolBindings: vi.fn(),
  replaceAssistantToolBindings: vi.fn(),
}));

vi.mock("@/lib/api/tools", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/tools")>("@/lib/api/tools");
  return { ...actual, ...api };
});

import { useAssistantTools } from "@/features/assistants/use-assistant-tools";

const TOOL = {
  id: "tool_1",
  name: "book_appointment",
  apiType: "function",
  description: "Book an appointment",
  version: "v2",
  latestVersion: "v2",
  draft: false,
};

const BINDING = {
  toolId: "tool_1",
  versionMode: "latest" as const,
  toolVersionId: null,
  resolvedVersionId: "tver_2",
  resolvedVersionLabel: "v2",
};

async function mounted(assistantId = "asst_1") {
  const hook = renderHook(() => useAssistantTools(assistantId));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listTools.mockResolvedValue([TOOL]);
  api.fetchAssistantToolBindings.mockResolvedValue({ bindings: [BINDING], revision: 'W/"3"' });
  api.listToolVersions.mockResolvedValue([
    { id: "tver_2", toolId: "tool_1", versionNumber: 2, label: "v2", publishedAt: new Date().toISOString(), current: true },
  ]);
  api.replaceAssistantToolBindings.mockResolvedValue({ bindings: [BINDING], revision: 'W/"4"' });
});

describe("Assistant tool attachments", () => {
  it("loads the organization's Tools and this Assistant's attachments from the API", async () => {
    const { result } = await mounted();
    expect(api.listTools).toHaveBeenCalledTimes(1);
    expect(api.fetchAssistantToolBindings).toHaveBeenCalledWith("asst_1", expect.anything());
    expect(result.current.catalogue).toEqual([TOOL]);
    expect(result.current.bindings).toEqual([BINDING]);
  });

  it("saves an attachment as the whole set, sending intent rather than resolved versions", async () => {
    const { result } = await mounted();
    await act(async () => {
      await result.current.save([{ toolId: "tool_1", versionMode: "latest" }]);
    });

    const [assistantId, bindings, revision] = api.replaceAssistantToolBindings.mock.calls[0]!;
    expect(assistantId).toBe("asst_1");
    // Never resolvedVersionId: that is what `latest` currently points at, which is the
    // server's to decide and changes as the Tool is republished.
    expect(bindings).toEqual([{ toolId: "tool_1", versionMode: "latest" }]);
    // The loaded revision goes out as If-Match, so a stale editor conflicts rather than
    // reverting someone else's attachment.
    expect(revision).toBe('W/"3"');
  });

  it("adopts the server's response rather than echoing what was sent", async () => {
    api.replaceAssistantToolBindings.mockResolvedValueOnce({
      bindings: [{ ...BINDING, resolvedVersionLabel: "v9" }],
      revision: 'W/"5"',
    });
    const { result } = await mounted();
    await act(async () => {
      await result.current.save([{ toolId: "tool_1", versionMode: "latest" }]);
    });
    // A `latest` binding resolves to whichever version is current, which the client cannot
    // compute; echoing the request back would display a version that may be wrong.
    expect(result.current.bindings[0]!.resolvedVersionLabel).toBe("v9");
  });

  it("reports a rejected save and keeps the previous attachments", async () => {
    api.replaceAssistantToolBindings.mockRejectedValueOnce(new Error("Precondition failed"));
    const { result } = await mounted();

    let ok = true;
    await act(async () => {
      ok = await result.current.save([]);
    });

    expect(ok).toBe(false);
    expect(result.current.saveError).toBe("Precondition failed");
    expect(result.current.bindings).toEqual([BINDING]);
  });

  it("fetches a Tool's versions only when asked, and only once", async () => {
    const { result } = await mounted();
    // Not fetched on load: doing so would be one request per Tool on every visit, to fill
    // menus almost none of which get opened.
    expect(api.listToolVersions).not.toHaveBeenCalled();

    act(() => result.current.loadVersions("tool_1"));
    await waitFor(() => expect(result.current.versionsByTool["tool_1"]).toBeDefined());

    act(() => result.current.loadVersions("tool_1"));
    expect(api.listToolVersions).toHaveBeenCalledTimes(1);
  });

  it("keeps the attachment editable when a Tool's versions cannot be loaded", async () => {
    api.listToolVersions.mockRejectedValueOnce(new Error("offline"));
    const { result } = await mounted();

    act(() => result.current.loadVersions("tool_1"));
    await waitFor(() => expect(api.listToolVersions).toHaveBeenCalledTimes(1));
    // No versions to pin to, but nothing is broken and a later attempt can retry.
    expect(result.current.versionsByTool["tool_1"]).toBeUndefined();
    expect(result.current.loadError).toBeNull();
  });

  it("treats an empty save as a real detach-everything, so callers must never use it as a reset", async () => {
    // Regression guard. When attachments became server state, the panel-reset call sites that
    // used to clear local state started PUTting an empty binding list -- silently detaching
    // every Tool, and in one case from the Assistant being navigated away from. Those calls
    // were removed; this pins what an empty save actually means so it stays obvious.
    const { result } = await mounted();
    await act(async () => {
      await result.current.save([]);
    });
    expect(api.replaceAssistantToolBindings).toHaveBeenCalledTimes(1);
    expect(api.replaceAssistantToolBindings.mock.calls[0]![1]).toEqual([]);
  });

  it("surfaces a load failure instead of showing an empty tool list as if it were real", async () => {
    api.listTools.mockRejectedValueOnce(new Error("Network unreachable"));
    const { result } = await mounted();
    expect(result.current.loadError).toBe("Network unreachable");
    expect(result.current.catalogue).toEqual([]);
  });
});
