import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QuerySections } from "@/features/tools/HandoffQuerySections";
import type { AcalysTool } from "@/types/acalys-tool";
import type { AcalysFile } from "@/types/acalys-file";

/**
 * The Query Tool's Knowledge Base files control.
 *
 * This is the control that used to be a `Dropdown` with `options={[]}` hardcoded: it read
 * "No uploaded documents yet" regardless of what had been uploaded, and selecting a file
 * was impossible. These tests exist because nothing previously proved it listed anything,
 * so nothing noticed that it never could.
 */
const listMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/files", () => ({ filesApi: { list: listMock } }));

function file(overrides: Partial<AcalysFile> = {}): AcalysFile {
  return {
    id: "file_ready", name: "handbook.pdf", originalFilename: "handbook.pdf",
    mimeType: "application/pdf", sizeBytes: 2048, checksumSha256: "a".repeat(64),
    status: "ready", revision: 3, chunkCount: 12, textCharCount: 4000,
    processingVersion: 1, parserId: "pdf-pdfjs-v1", errorCode: null, errorMessage: null,
    uploadedAt: "2026-09-01T00:00:00.000Z", readyAt: "2026-09-01T00:01:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:01:00.000Z",
    ...overrides,
  };
}

function tool(fileIds: string[] = []): AcalysTool {
  return {
    query: { knowledgeBases: [{ id: "kb1", name: "policies", description: "Company policy", model: "Gemini 2.5 Flash", fileIds }] },
  } as unknown as AcalysTool;
}

/**
 * The Knowledge Bases card is collapsed until opened, so every test has to expand it
 * before the editor -- and the files control inside it -- exists in the document at all.
 */
async function openFilesPicker() {
  await userEvent.click(await screen.findByRole("button", { name: /Knowledge Bases/i }));
  await userEvent.click(await screen.findByRole("button", { name: /^Knowledge base files$/i }));
}

describe("Query Tool knowledge base files", () => {
  beforeEach(() => listMock.mockReset());
  afterEach(() => cleanup());

  it("lists the organization's uploaded files instead of an empty menu", async () => {
    listMock.mockResolvedValue([file(), file({ id: "file_two", name: "pricing.md", sizeBytes: 512 })]);
    render(<QuerySections tool={tool()} onChange={() => {}} />);

    await openFilesPicker();
    // The exact failure this replaced: a permanently empty list.
    expect(await screen.findByText("handbook.pdf")).toBeTruthy();
    expect(screen.getByText("pricing.md")).toBeTruthy();
    expect(screen.queryByText(/No uploaded documents yet/i)).toBeNull();
  });

  it("attaches a file to the knowledge base when one is chosen", async () => {
    listMock.mockResolvedValue([file()]);
    const onChange = vi.fn();
    render(<QuerySections tool={tool()} onChange={onChange} />);

    await openFilesPicker();
    await userEvent.click(await screen.findByText("handbook.pdf"));

    // The selection reaches the tool's configuration, which is where a Knowledge Base lives.
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const update = onChange.mock.calls.at(-1)![0];
    expect(update.query.knowledgeBases[0].fileIds).toEqual(["file_ready"]);
  });

  it("shows a file that is still processing but refuses to attach it", async () => {
    listMock.mockResolvedValue([file({ id: "file_busy", name: "scan.pdf", status: "processing", chunkCount: null })]);
    const onChange = vi.fn();
    render(<QuerySections tool={tool()} onChange={onChange} />);

    await openFilesPicker();
    // Visible, because a file uploaded moments ago is exactly what someone is looking for
    // here and hiding it reads as a lost upload.
    expect(await screen.findByText("scan.pdf")).toBeTruthy();
    expect(screen.getByText(/Processing/)).toBeTruthy();

    await userEvent.click(screen.getByText("scan.pdf"));
    // Selected in the menu, but never written into the Knowledge Base: nothing is indexed
    // behind it yet.
    const updates = onChange.mock.calls.map((call) => call[0].query.knowledgeBases[0].fileIds);
    for (const fileIds of updates) expect(fileIds).not.toContain("file_busy");
  });

  it("keeps an unavailable saved reference instead of silently dropping it", async () => {
    listMock.mockResolvedValue([file()]);
    render(<QuerySections tool={tool(["file_deleted_elsewhere"])} onChange={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: /Knowledge Bases/i }));

    // Rewriting saved configuration on render would discard it the moment the editor opened.
    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
  });

  it("keeps the file picker open when the autosave replaces a new knowledge base's id", async () => {
    // The server replaces a client id it has not stored with one of its own. Keyed by that id,
    // the row was rebuilt when the save landed, and the picker the customer had just opened
    // closed -- the intermittent end-to-end failure this reproduces deterministically.
    listMock.mockResolvedValue([file()]);
    const { rerender } = render(<QuerySections tool={tool()} onChange={() => {}} />);
    await openFilesPicker();
    expect(await screen.findByLabelText("Search Knowledge base files")).toBeTruthy();

    const saved = {
      query: { knowledgeBases: [{ id: "toolPart_server_1", name: "policies", description: "Company policy", model: "Gemini 2.5 Flash", fileIds: [] }] },
    } as unknown as AcalysTool;
    rerender(<QuerySections tool={saved} onChange={() => {}} />);

    expect(screen.getByLabelText("Search Knowledge base files")).toBeTruthy();
    expect(screen.getByText("handbook.pdf")).toBeTruthy();
  });

  it("explains a failed load and offers a retry rather than looking empty", async () => {
    listMock.mockRejectedValueOnce(new Error("Network unreachable"));
    render(<QuerySections tool={tool()} onChange={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: /Knowledge Bases/i }));

    expect(await screen.findByText(/Network unreachable/)).toBeTruthy();
    const retry = screen.getByRole("button", { name: /try again/i });

    listMock.mockResolvedValue([file()]);
    await userEvent.click(retry);
    await userEvent.click(await screen.findByRole("button", { name: /^Knowledge base files$/i }));
    expect(await screen.findByText("handbook.pdf")).toBeTruthy();
  });
});
