import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialTools } from "@/features/tools/tools-data";

const server = vi.hoisted(() => ({
  listTools: vi.fn(),
  createTool: vi.fn(),
  getTool: vi.fn(),
  patchTool: vi.fn(),
  publishTool: vi.fn(),
  deleteTool: vi.fn(),
  listToolVersions: vi.fn(),
  getToolDraftDiff: vi.fn(),
  compareToolVersion: vi.fn(),
  restoreToolVersion: vi.fn(),
  discardToolDraft: vi.fn(),
  exportToolVersion: vi.fn(),
}));

vi.mock("@/lib/api/tools", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api/tools")>("@/lib/api/tools")),
  ...server,
}));

import { useToolsStore } from "@/features/tools/use-tools";

const published = { ...createInitialTools()[0]!, id: "tool_1", name: "lookup", draft: false, version: "v2" };
const drafted = { ...published, draft: true };

function version(overrides: Record<string, unknown> = {}) {
  return {
    id: "toolv_2", toolId: "tool_1", versionNumber: 2, label: "v2",
    name: "Version 2", description: "", snapshotHash: "a".repeat(64),
    publishedAt: "2026-09-01T10:00:00.000Z", current: true, ...overrides,
  };
}

async function store() {
  const hook = renderHook(() => useToolsStore());
  await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
  return hook;
}

describe("Tool version editor wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    server.listTools.mockResolvedValue([published]);
    server.getTool.mockResolvedValue({ tool: published, revision: 'W/"3"' });
    server.patchTool.mockImplementation(async (_id, updates) => ({ tool: { ...drafted, ...updates }, revision: 'W/"4"' }));
    server.publishTool.mockResolvedValue({ tool: published, revision: 'W/"5"' });
    server.listToolVersions.mockResolvedValue([version(), version({ id: "toolv_1", versionNumber: 1, label: "v1", current: false })]);
    server.getToolDraftDiff.mockResolvedValue({
      baseVersion: version(), effectiveRevision: 4, hasDraft: true,
      changes: [{ path: "/description", kind: "changed", before: "", after: "changed" }],
    });
    server.restoreToolVersion.mockResolvedValue({ tool: drafted, revision: 'W/"6"' });
    server.discardToolDraft.mockResolvedValue({ tool: published, revision: 'W/"7"' });
  });

  it("autosaving an edit never publishes", async () => {
    const hook = await store();
    act(() => hook.result.current.updateTool("tool_1", { description: "autosaved" }));
    await waitFor(() => expect(server.patchTool).toHaveBeenCalled());
    expect(server.publishTool).not.toHaveBeenCalled();
  });

  it("sends version notes when publishing with notes, and nothing when quick publishing", async () => {
    const hook = await store();
    await act(async () => { await hook.result.current.publishTool("tool_1"); });
    expect(server.publishTool).toHaveBeenLastCalledWith("tool_1", 'W/"3"', undefined);

    await act(async () => {
      await hook.result.current.publishTool("tool_1", { name: "Adds retries", description: "why" });
    });
    expect(server.publishTool).toHaveBeenLastCalledWith("tool_1", 'W/"5"', { name: "Adds retries", description: "why" });
  });

  it("flushes queued autosaves before reviewing, so the review describes what the server holds", async () => {
    const hook = await store();
    act(() => hook.result.current.updateTool("tool_1", { description: "not yet saved" }));
    await act(async () => { await hook.result.current.loadDraftDiff("tool_1"); });

    expect(server.patchTool).toHaveBeenCalled();
    const patchOrder = server.patchTool.mock.invocationCallOrder[0]!;
    const diffOrder = server.getToolDraftDiff.mock.invocationCallOrder[0]!;
    expect(patchOrder).toBeLessThan(diffOrder);
  });

  it("restoring replaces the editor with the returned draft and does not publish", async () => {
    const hook = await store();
    await act(async () => {
      expect(await hook.result.current.restoreVersion("tool_1", "toolv_1")).toBe(true);
    });
    expect(server.restoreToolVersion).toHaveBeenCalledWith("tool_1", "toolv_1", 'W/"3"');
    expect(server.publishTool).not.toHaveBeenCalled();
    expect(hook.result.current.tools[0]?.draft).toBe(true);
  });

  it("discarding drops queued edits rather than saving them first", async () => {
    const hook = await store();
    act(() => hook.result.current.updateTool("tool_1", { description: "about to be thrown away" }));
    await waitFor(() => expect(server.patchTool).toHaveBeenCalledTimes(1));
    server.patchTool.mockClear();

    await act(async () => {
      expect(await hook.result.current.discardDraft("tool_1")).toBe(true);
    });
    // Re-sending the queue would recreate the very draft the server is deleting.
    expect(server.patchTool).not.toHaveBeenCalled();
    expect(hook.result.current.tools[0]?.draft).toBe(false);
  });

  it("surfaces an error and leaves the editor unchanged when history cannot be loaded", async () => {
    server.listToolVersions.mockRejectedValue(new Error("network down"));
    const hook = await store();
    await act(async () => {
      expect(await hook.result.current.listVersions("tool_1")).toEqual([]);
    });
    expect(hook.result.current.error).toBe("network down");
    expect(hook.result.current.tools[0]).toEqual(published);
  });

  it("reports a stale-write conflict on publish instead of pretending it succeeded", async () => {
    server.publishTool.mockRejectedValue(new Error("Tool revision mismatch"));
    const hook = await store();
    await act(async () => {
      expect(await hook.result.current.publishTool("tool_1")).toBe(false);
    });
    expect(hook.result.current.error).toBe("Tool revision mismatch");
  });

  it("keeps the revision usable after a failed discard by forcing a re-read", async () => {
    server.discardToolDraft.mockRejectedValueOnce(new Error("Tool revision mismatch"));
    const hook = await store();
    await act(async () => {
      expect(await hook.result.current.discardDraft("tool_1")).toBe(false);
    });
    expect(hook.result.current.error).toBe("Tool revision mismatch");

    server.getTool.mockClear();
    await act(async () => { await hook.result.current.discardDraft("tool_1"); });
    // The stale ETag was dropped, so the retry re-reads before writing.
    expect(server.getTool).toHaveBeenCalledWith("tool_1");
  });
});
