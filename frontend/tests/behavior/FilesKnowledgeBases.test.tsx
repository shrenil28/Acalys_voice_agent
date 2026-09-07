import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FilesView } from "@/features/files/FilesView";
import { useFiles } from "@/features/files/use-files";
import { useKnowledgeBases } from "@/features/files/use-knowledge-bases";
import { AcalysApiError } from "@/lib/api/client";
import type { AcalysFile } from "@/types/acalys-file";
import type { AcalysKnowledgeBase } from "@/types/acalys-knowledge-base";

const filesMock = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), upload: vi.fn(), retry: vi.fn(),
  rename: vi.fn(), remove: vi.fn(), downloadUrl: vi.fn(() => "/api/acalys/files/file_1/content"),
}));
const kbMock = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(),
  replaceFiles: vi.fn(), reindex: vi.fn(), query: vi.fn(), remove: vi.fn(),
  toolReferences: vi.fn(), replaceToolReferences: vi.fn(),
}));
vi.mock("@/lib/api/files", () => ({ filesApi: filesMock }));
vi.mock("@/lib/api/knowledge-bases", () => ({ knowledgeBasesApi: kbMock }));

function file(overrides: Partial<AcalysFile> = {}): AcalysFile {
  return {
    id: "file_1", name: "handbook.md", originalFilename: "handbook.md", mimeType: "text/markdown",
    sizeBytes: 2048, checksumSha256: "a".repeat(64), status: "ready", revision: 3,
    chunkCount: 7, textCharCount: 4200, processingVersion: 1, parserId: "text-v1:markdown",
    errorCode: null, errorMessage: null,
    uploadedAt: new Date(0).toISOString(), readyAt: new Date(0).toISOString(),
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function knowledgeBase(overrides: Partial<AcalysKnowledgeBase> = {}): AcalysKnowledgeBase {
  return {
    id: "kb_1", name: "Support", description: "", status: "active", revision: 1,
    fileCount: 1, indexStatus: "ready", indexedChunkCount: 7, lastIndexedAt: new Date(0).toISOString(),
    indexErrorCode: null, indexErrorMessage: null,
    embedding: { provider: "deterministic", model: "acalys-hash-v1", dimensions: 256 },
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  filesMock.list.mockResolvedValue([]);
  kbMock.list.mockResolvedValue([]);
});

describe("Files are server state, not browser state", () => {
  it("renders what the server returned and never writes files to local storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    filesMock.list.mockResolvedValue([file()]);
    render(<FilesView />);

    await waitFor(() => expect(screen.getByText("handbook.md")).toBeTruthy());
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText("7 chunks")).toBeTruthy();
    // The previous implementation persisted the list under `acalys.files.v1`. Nothing may.
    expect(setItem.mock.calls.some(([key]) => String(key).includes("acalys.files"))).toBe(false);
  });

  it("shows an empty state only after the first load settles, so it cannot flash", async () => {
    let resolve!: (rows: AcalysFile[]) => void;
    filesMock.list.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<FilesView />);

    expect(screen.queryByText("No files uploaded yet")).toBeNull();
    await act(async () => { resolve([]); });
    await waitFor(() => expect(screen.getByText("No files uploaded yet")).toBeTruthy());
  });

  it("surfaces a failed file's reason and offers retry only for that file", async () => {
    filesMock.list.mockResolvedValue([
      file({ id: "file_bad", name: "scan.pdf", status: "failed", chunkCount: null,
        errorCode: "pdf_no_extractable_text", errorMessage: "This PDF has no extractable text layer." }),
      file({ id: "file_ok", name: "notes.md" }),
    ]);
    render(<FilesView />);

    await waitFor(() => expect(screen.getByText("Failed")).toBeTruthy());
    expect(screen.getByText(/no text layer/i)).toBeTruthy();
    // Retry is a failed-file action; a healthy file must not offer one.
    expect(screen.getByRole("button", { name: "Retry ingestion for scan.pdf" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry ingestion for notes.md" })).toBeNull();
  });

  it("does not offer a download for a file whose bytes are gone", async () => {
    filesMock.list.mockResolvedValue([file({ status: "deleting", name: "going.md" })]);
    render(<FilesView />);
    await waitFor(() => expect(screen.getByText("going.md")).toBeTruthy());
    expect(screen.queryByRole("link", { name: "Download going.md" })).toBeNull();
  });

  it("reports an API failure instead of rendering an empty list as success", async () => {
    filesMock.list.mockRejectedValue(new AcalysApiError(503, "API_UNAVAILABLE", "The dashboard API is unavailable"));
    render(<FilesView />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("unavailable"));
  });
});

describe("useFiles", () => {
  it("keeps a failed upload attached to its own file rather than the whole batch", async () => {
    filesMock.upload
      .mockResolvedValueOnce(file({ id: "file_ok", name: "good.md" }))
      .mockRejectedValueOnce(new AcalysApiError(415, "UNSUPPORTED_FILE_FORMAT", "Archives are not supported."));
    // The batch ends with a reload, and the server is authoritative: it reports the file
    // that landed and knows nothing about the one it refused.
    filesMock.list.mockResolvedValue([file({ id: "file_ok", name: "good.md" })]);
    const { result } = renderHook(() => useFiles());
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    await act(async () => {
      await result.current.addFiles([
        new File(["ok"], "good.md", { type: "text/markdown" }),
        new File(["zip"], "bundle.zip", { type: "application/zip" }),
      ]);
    });

    // The good file landed; the bad one is still listed as pending WITH its own reason.
    expect(result.current.files.map((row) => row.id)).toContain("file_ok");
    const failed = result.current.pending.find((row) => row.name === "bundle.zip");
    expect(failed?.error).toContain("Archives are not supported");
    expect(result.current.pending.some((row) => row.name === "good.md")).toBe(false);
  });

  it("uses a stable idempotency key per file, so a retried upload cannot duplicate it", async () => {
    filesMock.upload.mockResolvedValue(file());
    const { result } = renderHook(() => useFiles());
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    await act(async () => {
      await result.current.addFiles([
        new File(["a"], "a.md", { type: "text/markdown" }),
        new File(["b"], "b.md", { type: "text/markdown" }),
      ]);
    });

    const keys = filesMock.upload.mock.calls.map(([, key]) => key as string);
    expect(keys).toHaveLength(2);
    // One key per file, and never the same key for two different files.
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((key) => key.startsWith("upload_"))).toBe(true);
  });

  it("does not let a list load that started earlier overwrite a completed mutation", async () => {
    let releaseFirstLoad!: (rows: AcalysFile[]) => void;
    filesMock.list
      .mockReturnValueOnce(new Promise((resolve) => { releaseFirstLoad = resolve; }))
      .mockResolvedValue([file({ id: "file_new", name: "after.md" })]);
    filesMock.remove.mockResolvedValue(undefined);

    const { result } = renderHook(() => useFiles());
    // A mutation completes while the very first list request is still outstanding.
    await act(async () => { await result.current.deleteFile(file({ id: "file_stale" })); });
    // The stale answer arrives afterwards and must not be applied as-is.
    await act(async () => { releaseFirstLoad([file({ id: "file_stale", name: "stale.md" })]); });

    await waitFor(() => expect(result.current.files.map((row) => row.id)).toEqual(["file_new"]));
  });

  it("stops polling once every file has settled", async () => {
    vi.useFakeTimers();
    try {
      filesMock.list.mockResolvedValue([file({ status: "ready" })]);
      const { result } = renderHook(() => useFiles());
      await vi.waitFor(() => expect(result.current.hydrated).toBe(true));
      expect(result.current.settling).toBe(false);

      const callsAfterLoad = filesMock.list.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      // An idle page must be idle: no timer, no requests.
      expect(filesMock.list.mock.calls.length).toBe(callsAfterLoad);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps polling while a file is still being processed", async () => {
    vi.useFakeTimers();
    try {
      filesMock.list.mockResolvedValue([file({ status: "processing", chunkCount: null, readyAt: null })]);
      const { result } = renderHook(() => useFiles());
      await vi.waitFor(() => expect(result.current.settling).toBe(true));

      const before = filesMock.list.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(filesMock.list.mock.calls.length).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads after a revision conflict rather than guessing the current state", async () => {
    filesMock.list.mockResolvedValue([file()]);
    filesMock.rename.mockRejectedValue(new AcalysApiError(412, "REVISION_MISMATCH", "The resource changed since it was loaded."));
    const { result } = renderHook(() => useFiles());
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    const before = filesMock.list.mock.calls.length;

    await act(async () => { await result.current.renameFile(file(), "new name").catch(() => {}); });

    expect(result.current.error).toContain("changed");
    await waitFor(() => expect(filesMock.list.mock.calls.length).toBeGreaterThan(before));
  });
});

describe("useKnowledgeBases", () => {
  it("sends the complete membership set, not an incremental change", async () => {
    kbMock.list.mockResolvedValue([knowledgeBase()]);
    kbMock.replaceFiles.mockResolvedValue({ ...knowledgeBase({ revision: 2, fileCount: 2 }), files: [] });
    const { result } = renderHook(() => useKnowledgeBases());
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    await act(async () => { await result.current.replaceFiles(knowledgeBase(), ["file_a", "file_b"]); });

    expect(kbMock.replaceFiles).toHaveBeenCalledWith(expect.objectContaining({ id: "kb_1" }), ["file_a", "file_b"]);
    // The list stores the summary; the membership array does not leak into it.
    expect(result.current.bases[0]).not.toHaveProperty("files");
    expect(result.current.bases[0]?.revision).toBe(2);
  });

  it("removes a deleted knowledge base from the list without waiting for a reload", async () => {
    kbMock.list.mockResolvedValue([knowledgeBase()]);
    kbMock.remove.mockResolvedValue(undefined);
    const { result } = renderHook(() => useKnowledgeBases());
    await waitFor(() => expect(result.current.bases).toHaveLength(1));

    await act(async () => { await result.current.deleteBase(knowledgeBase()); });
    expect(result.current.bases).toHaveLength(0);
  });

  it("surfaces the server's refusal to delete a knowledge base a query tool still uses", async () => {
    kbMock.list.mockResolvedValue([knowledgeBase()]);
    kbMock.remove.mockRejectedValue(new AcalysApiError(
      409, "KNOWLEDGE_BASE_IN_USE", "This Knowledge Base is used by a Query Tool. Detach it there first."));
    const { result } = renderHook(() => useKnowledgeBases());
    await waitFor(() => expect(result.current.bases).toHaveLength(1));

    await act(async () => { await result.current.deleteBase(knowledgeBase()).catch(() => {}); });

    expect(result.current.error).toContain("Query Tool");
    // The row stays, because the server did not delete it.
    expect(result.current.bases).toHaveLength(1);
  });

  it("stops polling when nothing is indexing", async () => {
    vi.useFakeTimers();
    try {
      kbMock.list.mockResolvedValue([knowledgeBase({ indexStatus: "ready" })]);
      const { result } = renderHook(() => useKnowledgeBases());
      await vi.waitFor(() => expect(result.current.hydrated).toBe(true));
      const before = kbMock.list.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(kbMock.list.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
