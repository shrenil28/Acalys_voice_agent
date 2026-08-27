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
}));

vi.mock("@/lib/api/tools", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api/tools")>("@/lib/api/tools")),
  ...server,
}));

import { useToolsStore } from "@/features/tools/use-tools";

describe("Tools frontend/backend persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const tool = { ...createInitialTools()[0]!, id: "tool_server_1", name: "server_tool" };
    server.listTools.mockResolvedValue([tool]);
    server.getTool.mockResolvedValue({ tool, revision: 'W/"3"' });
    server.patchTool.mockImplementation(async (_id, updates) => ({
      tool: { ...tool, ...updates, draft: true },
      revision: 'W/"4"',
    }));
    server.createTool.mockResolvedValue({
      tool: { ...tool, id: "tool_server_2", name: "created_on_server" },
      revision: 'W/"1"',
    });
  });

  it("loads server Tools and adopts the server identity on create", async () => {
    const hook = renderHook(() => useToolsStore());
    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    expect(hook.result.current.tools.map((tool) => tool.id)).toEqual(["tool_server_1"]);

    await act(async () => {
      const created = await hook.result.current.createTool("ignored-local-name", "function");
      expect(created.id).toBe("tool_server_2");
    });
    expect(hook.result.current.tools[0]?.id).toBe("tool_server_2");
  });

  it("fetches an ETag before the first edit and PATCHes the backend", async () => {
    const hook = renderHook(() => useToolsStore());
    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));

    act(() => hook.result.current.updateTool("tool_server_1", { description: "persist me" }));

    await waitFor(() => expect(server.patchTool).toHaveBeenCalledWith(
      "tool_server_1",
      { description: "persist me" },
      'W/"3"',
    ));
    expect(server.getTool).toHaveBeenCalledWith("tool_server_1");
  });
});
