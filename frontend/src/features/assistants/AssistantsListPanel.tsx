"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  ChevronDown,
  ChevronRight,
  Edit2,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GripVertical,
  MoreVertical,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  createAssistantFolder,
  deleteAssistantFolder,
  listAssistantFolders,
  renameAssistantFolder,
} from "@/lib/api/assistant-folders";
import {
  ASSISTANT_TEMPLATES,
  type AssistantTemplateId,
} from "./assistant-templates";

export type Assistant = {
  id: string;
  name: string;
  providers: string;
  version: string;
  folderId?: string | null;
};

export type AssistantFolder = {
  id: string;
  name: string;
  isExpanded: boolean;
};

type AssistantsListPanelProps = {
  assistants: Assistant[];
  selectedId: string | null;
  onSelectAssistant: (assistant: Assistant) => void;
  onCreateAssistant: () => Assistant | Promise<Assistant>;
  onCreateAssistantFromTemplate: (templateId: AssistantTemplateId) => Assistant | Promise<Assistant>;
  onMoveAssistant: (assistantId: string, folderId: string | null) => void;
  onReorderAssistants: (orderedIds: string[], folderId: string | null) => void;
  onReloadAssistants: () => void;
};

const MIN_PANEL_WIDTH = 220;
const MAX_PANEL_WIDTH = 480;
const DEFAULT_PANEL_WIDTH = 280;
const ICONS_BASE = "/assets/assistants/icons";
export function AssistantsListPanel({
  assistants,
  selectedId,
  onSelectAssistant,
  onCreateAssistant,
  onCreateAssistantFromTemplate,
  onMoveAssistant,
  onReorderAssistants,
  onReloadAssistants,
}: AssistantsListPanelProps) {
  const [folders, setFolders] = useState<AssistantFolder[]>([]);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [pickedUpId, setPickedUpId] = useState<string | null>(null);
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [isTemplatesMenuOpen, setIsTemplatesMenuOpen] = useState(false);
  const [openFolderMenuId, setOpenFolderMenuId] = useState<string | null>(null);
  const [openAssistantMenuId, setOpenAssistantMenuId] = useState<string | null>(null);
  const [showSubmenuId, setShowSubmenuId] = useState<string | null>(null);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");

  const draggedIdRef = useRef<string | null>(null);
  const pickedUpOriginalOrderRef = useRef<{ ids: string[]; folderId: string | null } | null>(null);
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);

  const commitFolders = (change: (current: AssistantFolder[]) => AssistantFolder[]) => {
    setFolders(change);
  };

  useEffect(() => {
    const controller = new AbortController();
    void listAssistantFolders(controller.signal).then((remote) => {
      setFolders(remote.map((folder) => ({ ...folder, isExpanded: true })));
      setFolderError(null);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setFolderError(error instanceof Error ? error.message : "Could not load folders.");
      }
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!openAssistantMenuId && !openFolderMenuId && !isTemplatesMenuOpen) return;
    const close = () => {
      setOpenAssistantMenuId(null);
      setOpenFolderMenuId(null);
      setShowSubmenuId(null);
      setIsTemplatesMenuOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [openAssistantMenuId, openFolderMenuId, isTemplatesMenuOpen]);

  useEffect(() => () => activeResizeCleanupRef.current?.(), []);

  const handleResizeMouseDown = (event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelWidth;
    setIsResizing(true);
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";

    const handleMove = (moveEvent: MouseEvent) => {
      setPanelWidth(Math.min(
        MAX_PANEL_WIDTH,
        Math.max(MIN_PANEL_WIDTH, startWidth + moveEvent.clientX - startX),
      ));
    };
    const handleUp = () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      activeResizeCleanupRef.current = null;
      setIsResizing(false);
    };
    activeResizeCleanupRef.current = handleUp;
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  const createScratch = async () => {
    // Creation is persisted server-side, so this awaits the real Assistant before
    // selecting it -- selecting a not-yet-created id would 404 on the next request.
    const assistant = await onCreateAssistant();
    onSelectAssistant(assistant);
  };

  const createFromTemplate = async (templateId: AssistantTemplateId) => {
    const assistant = await onCreateAssistantFromTemplate(templateId);
    onSelectAssistant(assistant);
    setIsTemplatesMenuOpen(false);
  };

  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      const folder = await createAssistantFolder(name);
      commitFolders((current) => [...current, { ...folder, isExpanded: true }]);
      setFolderError(null);
      setNewFolderName("");
      setIsCreateFolderOpen(false);
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : "Could not create folder.");
    }
  };

  const deleteFolder = async (folderId: string) => {
    try {
      await deleteAssistantFolder(folderId);
      commitFolders((current) => current.filter((folder) => folder.id !== folderId));
      setFolderError(null);
      // Folder deletion moves its Assistants to root atomically on the server. Reload their
      // new folder IDs and revisions rather than issuing stale, duplicate move requests.
      onReloadAssistants();
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : "Could not delete folder.");
    }
  };

  const saveFolderRename = async (folderId: string) => {
    const name = editingFolderName.trim();
    if (name) {
      try {
        const renamed = await renameAssistantFolder(folderId, name);
        commitFolders((current) => current.map((folder) => (
          folder.id === folderId ? { ...folder, name: renamed.name } : folder
        )));
        setFolderError(null);
      } catch (error) {
        setFolderError(error instanceof Error ? error.message : "Could not rename folder.");
        return;
      }
    }
    setEditingFolderId(null);
  };

  const toggleFolder = (folderId: string) => {
    commitFolders((current) => current.map((folder) => (
      folder.id === folderId ? { ...folder, isExpanded: !folder.isExpanded } : folder
    )));
  };

  const moveAssistantToFolder = (assistantId: string, folderId: string | null) => {
    onMoveAssistant(assistantId, folderId);
    setOpenAssistantMenuId(null);
    setShowSubmenuId(null);
  };

  const reorder = (draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    const dragged = assistants.find((assistant) => assistant.id === draggedId);
    const target = assistants.find((assistant) => assistant.id === targetId);
    if (!dragged || !target) return;

    // Ordering is per folder: `position` only means anything within one, and the endpoint
    // expects every active Assistant in that folder exactly once. Sending the whole list was
    // rejected outright as soon as any Assistant lived in a folder.
    const folderId = dragged.folderId ?? null;
    // Dropping onto a row in a different folder is a move, not a reorder, and is handled by
    // the folder drop target rather than here.
    if ((target.folderId ?? null) !== folderId) return;

    const ids = assistants
      .filter((assistant) => (assistant.folderId ?? null) === folderId)
      .map((assistant) => assistant.id);
    const fromIndex = ids.indexOf(draggedId);
    const targetIndex = ids.indexOf(targetId);
    if (fromIndex < 0 || targetIndex < 0) return;
    ids.splice(fromIndex, 1);
    ids.splice(targetIndex, 0, draggedId);
    onReorderAssistants(ids, folderId);
  };

  const clearDragState = () => {
    draggedIdRef.current = null;
    setDragOverId(null);
    setDragOverFolderId(null);
  };

  const filteredAssistants = assistants.filter((assistant) =>
    assistant.name.toLowerCase().includes(searchQuery.trim().toLowerCase()),
  );
  const rootAssistants = filteredAssistants.filter((assistant) => !assistant.folderId);

  const handleRowKeyDown = (event: React.KeyboardEvent, assistant: Assistant) => {
    if (event.key === "Enter") {
      event.preventDefault();
      onSelectAssistant(assistant);
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      if (pickedUpId === assistant.id) {
        setPickedUpId(null);
        pickedUpOriginalOrderRef.current = null;
      } else if (pickedUpId === null) {
        {
          const folderId = assistant.folderId ?? null;
          pickedUpOriginalOrderRef.current = {
            folderId,
            ids: assistants
              .filter((item) => (item.folderId ?? null) === folderId)
              .map((item) => item.id),
          };
        }
        setPickedUpId(assistant.id);
      }
      return;
    }
    if (pickedUpId !== assistant.id) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const visibleIds = filteredAssistants.map((item) => item.id);
      const currentIndex = visibleIds.indexOf(assistant.id);
      const targetIndex = event.key === "ArrowDown" ? currentIndex + 1 : currentIndex - 1;
      if (targetIndex >= 0 && targetIndex < visibleIds.length) {
        reorder(assistant.id, visibleIds[targetIndex]!);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (pickedUpOriginalOrderRef.current) {
        onReorderAssistants(
          pickedUpOriginalOrderRef.current.ids,
          pickedUpOriginalOrderRef.current.folderId,
        );
      }
      setPickedUpId(null);
      pickedUpOriginalOrderRef.current = null;
    }
  };

  const renderAssistantRow = (assistant: Assistant, inFolder = false) => {
    const isSelected = selectedId === assistant.id;
    const isDragOver = dragOverId === assistant.id;
    const isPickedUp = pickedUpId === assistant.id;

    return (
      <div
        key={assistant.id}
        role="button"
        aria-label={assistant.name}
        aria-pressed={isSelected}
        aria-roledescription="draggable"
        aria-grabbed={isPickedUp}
        tabIndex={0}
        draggable
        onDragStart={(event) => {
          draggedIdRef.current = assistant.id;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", assistant.id);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          if (draggedIdRef.current && draggedIdRef.current !== assistant.id) {
            setDragOverId(assistant.id);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          const draggedId = draggedIdRef.current;
          if (draggedId) {
            onMoveAssistant(draggedId, assistant.folderId ?? null);
            reorder(draggedId, assistant.id);
          }
          clearDragState();
        }}
        onDragEnd={clearDragState}
        onClick={() => onSelectAssistant(assistant)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onSelectAssistant(assistant);
          setOpenFolderMenuId(null);
          setOpenAssistantMenuId(assistant.id);
          setShowSubmenuId(null);
        }}
        onKeyDown={(event) => handleRowKeyDown(event, assistant)}
        className="group/row relative box-border cursor-pointer select-none rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-zinc-600/50"
      >
        <div
          className={cn(
            "relative flex w-full items-center gap-2 rounded-lg border border-solid px-3 py-2 transition-colors",
            isSelected ? "border-primary/35 bg-accent text-accent-foreground" : "border-transparent bg-transparent hover:bg-muted",
            isDragOver && "ring-1 ring-zinc-500/40",
            isPickedUp && "bg-zinc-800/90 ring-2 ring-zinc-400",
            inFolder && "py-1.5",
          )}
        >
          {isSelected ? (
            <div className="absolute left-0 top-1/2 h-[calc(100%_-_16px)] min-h-8 w-0.5 -translate-y-1/2 rounded-full bg-teal-500" />
          ) : null}
          <div className="min-w-0 flex-1 pr-1">
            <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-medium leading-[16.25px] text-zinc-200">
              {assistant.name}
            </span>
            <p className="overflow-hidden text-ellipsis whitespace-nowrap text-left text-xs leading-4 text-zinc-400">
              {assistant.providers}
            </p>
          </div>
          <div className="ml-auto flex min-h-[32px] shrink-0 flex-col items-end justify-between">
            <span
              aria-label={`Version ${assistant.version}`}
              className="flex shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900/80 px-1.5 py-0.5 font-mono text-[10px] font-medium leading-[10px] text-zinc-400"
            >
              {assistant.version}
            </span>
            <div className="relative mt-1 flex items-center">
              <button
                type="button"
                aria-label={`Move or reorder ${assistant.name}`}
                title="Drag to reorder/move, or click to choose folder"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenAssistantMenuId(openAssistantMenuId === assistant.id ? null : assistant.id);
                }}
                className="flex cursor-grab items-center justify-center rounded p-0.5 text-zinc-500 opacity-0 transition-opacity hover:bg-zinc-800 hover:text-zinc-200 active:cursor-grabbing group-hover/row:opacity-100"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </button>
              {openAssistantMenuId === assistant.id ? (
                <div
                  onClick={(event) => event.stopPropagation()}
                  className="absolute right-0 top-6 z-50 w-48 rounded-lg border border-zinc-800 bg-zinc-900 py-1 text-xs text-white shadow-2xl"
                >
                  <button
                    type="button"
                    onClick={() => setShowSubmenuId(showSubmenuId === assistant.id ? null : assistant.id)}
                    className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-zinc-300 transition-colors hover:bg-zinc-800/80 hover:text-white"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FolderInput className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      <span className="truncate">Move to folder</span>
                    </span>
                    <ChevronRight className={cn(
                      "h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform",
                      showSubmenuId === assistant.id && "rotate-90 text-zinc-300",
                    )} />
                  </button>
                  {showSubmenuId === assistant.id ? (
                    <div className="mt-0.5 border-t border-zinc-800/80 bg-zinc-950/60 py-1">
                      <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        Select Folder
                      </div>
                      {folders.length === 0 ? (
                        <div className="px-3 py-1.5 text-[11px] italic text-zinc-500">No folders created</div>
                      ) : folders.map((folder) => (
                        <button
                          key={folder.id}
                          type="button"
                          onClick={() => moveAssistantToFolder(assistant.id, folder.id)}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-zinc-800/80",
                            assistant.folderId === folder.id ? "bg-zinc-800/60 font-medium text-white" : "text-zinc-300 hover:text-white",
                          )}
                        >
                          <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                          <span className="truncate">{folder.name}</span>
                        </button>
                      ))}
                      {assistant.folderId ? (
                        <button
                          type="button"
                          onClick={() => moveAssistantToFolder(assistant.id, null)}
                          className="mt-1 flex w-full cursor-pointer items-center gap-2 border-t border-zinc-800/60 px-3 py-1.5 pt-1.5 text-left text-xs text-amber-400 transition-colors hover:bg-zinc-800/80 hover:text-amber-300"
                        >
                          <X className="h-3.5 w-3.5 shrink-0" />
                          Remove from folder
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="relative flex h-full shrink-0 flex-col overflow-hidden border-r border-border bg-card" style={{ width: panelWidth }}>
      <div
        role="separator"
        aria-orientation="vertical"
        onMouseDown={handleResizeMouseDown}
        className="group absolute inset-y-0 right-0 z-20 w-3 cursor-ew-resize touch-none"
      >
        <div className={cn(
          "ml-auto h-full w-px transition-colors",
          isResizing ? "w-0.5 bg-primary" : "bg-border group-hover:bg-muted-foreground/60",
        )} />
      </div>

      <div className="shrink-0 border-b border-border">
        <div className="flex h-[52px] items-center justify-between px-3">
          <div className="flex items-baseline gap-1.5">
            <h2 className="text-sm font-semibold leading-5 text-foreground">Assistants</h2>
            <span className="font-mono text-[11px] leading-[11px] text-muted-foreground">{assistants.length}</span>
          </div>
        </div>
      </div>

      <div className="shrink-0 border-b border-border p-3">
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <div className="relative flex flex-1">
              <div className="flex h-8 w-full items-stretch overflow-hidden rounded-md border border-border bg-background shadow-sm transition-colors">
                <button
                  type="button"
                  onClick={createScratch}
                  className="flex flex-1 cursor-pointer items-center justify-center bg-transparent px-3 text-sm font-medium leading-5 text-primary transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  Create Assistant
                </button>
                <div className="flex w-[33px] items-stretch overflow-hidden">
                  <div className="w-px shrink-0 self-stretch bg-border" />
                  <button
                    type="button"
                    aria-label="Templates dropdown"
                    onClick={(event) => {
                      event.stopPropagation();
                      setIsTemplatesMenuOpen((open) => !open);
                    }}
                    className={cn(
                      "flex w-8 cursor-pointer items-center justify-center bg-transparent p-0 text-teal-400 transition-colors hover:bg-zinc-800/80 hover:text-teal-300",
                      isTemplatesMenuOpen && "bg-zinc-800",
                    )}
                  >
                    <ChevronDown className={cn(
                      "h-3.5 w-3.5 shrink-0 transition-transform",
                      isTemplatesMenuOpen && "rotate-180",
                    )} />
                  </button>
                </div>
              </div>

              {isTemplatesMenuOpen ? (
                <div
                  onClick={(event) => event.stopPropagation()}
                  className="absolute left-0 top-9 z-50 w-60 rounded-lg border border-zinc-800 bg-zinc-900 py-1 text-xs text-white shadow-2xl"
                >
                  <div className="border-b border-zinc-800/80 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Start from Template
                  </div>
                  {ASSISTANT_TEMPLATES.map((template) => (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => createFromTemplate(template.id)}
                      className="flex w-full cursor-pointer flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                    >
                      <span className="text-xs font-medium text-white">{template.name}</span>
                      <span className="text-[11px] text-zinc-400">{template.providers}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => setIsCreateFolderOpen(true)}
              aria-label="Create Folder"
              title="Create Folder"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-card p-0 text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
            >
              <FolderPlus aria-hidden className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="relative flex-1">
            <Image
              src={`${ICONS_BASE}/icon-28.svg`}
              alt=""
              width={16}
              height={16}
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400"
            />
            <input
              type="text"
              placeholder="Search Assistants"
              aria-label="Search Assistants"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              className="h-8 w-full rounded-md border border-border bg-background py-1 pl-9 pr-8 text-sm leading-5 text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>
        </div>
      </div>

      <div
        className="min-w-0 flex-1"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const draggedId = draggedIdRef.current;
          if (draggedId) onMoveAssistant(draggedId, null);
          clearDragState();
        }}
      >
        <div className="h-full w-full overflow-hidden">
          <div className="flex h-full w-full flex-col gap-0.5 overflow-x-hidden overflow-y-auto p-2">
            {folderError ? (
              <p role="alert" className="mb-1 rounded-md border border-rose-900/60 bg-rose-950/40 px-2 py-1.5 text-xs text-rose-300">
                {folderError}
              </p>
            ) : null}
            {filteredAssistants.length === 0 && folders.length === 0 ? (
              <p className="py-8 text-center text-sm text-zinc-400">No assistants found</p>
            ) : (
              <>
                {folders.map((folder) => {
                  const folderAssistants = filteredAssistants.filter((assistant) => assistant.folderId === folder.id);
                  const isDragOverFolder = dragOverFolderId === folder.id;
                  return (
                    <div
                      key={folder.id}
                      onDragOver={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setDragOverFolderId(folder.id);
                      }}
                      onDragLeave={() => setDragOverFolderId(null)}
                      onDrop={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const draggedId = draggedIdRef.current;
                        if (draggedId) onMoveAssistant(draggedId, folder.id);
                        clearDragState();
                      }}
                      className={cn(
                        "rounded-lg border border-transparent p-0.5 transition-colors",
                        isDragOverFolder && "border-zinc-700/80 bg-zinc-800/80 ring-1 ring-zinc-600/50",
                      )}
                    >
                      <div className="group flex cursor-pointer select-none items-center justify-between rounded-md px-2 py-1 text-zinc-300 transition-colors hover:bg-zinc-800/60 hover:text-white">
                        <div
                          className="flex min-w-0 flex-1 items-center gap-1.5"
                          onClick={() => {
                            if (editingFolderId !== folder.id) toggleFolder(folder.id);
                          }}
                        >
                          <ChevronRight className={cn(
                            "h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform",
                            folder.isExpanded && "rotate-90",
                          )} />
                          {folder.isExpanded ? (
                            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                          ) : (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                          )}
                          {editingFolderId === folder.id ? (
                            <input
                              autoFocus
                              value={editingFolderName}
                              onChange={(event) => setEditingFolderName(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") event.currentTarget.blur();
                                if (event.key === "Escape") setEditingFolderId(null);
                              }}
                              onBlur={() => void saveFolderRename(folder.id)}
                              onClick={(event) => event.stopPropagation()}
                              className="w-36 rounded border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-xs font-medium text-white outline-none focus:border-zinc-500"
                            />
                          ) : (
                            <span className="truncate text-xs font-medium text-zinc-200">{folder.name}</span>
                          )}
                        </div>
                        <div className="relative opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            title="Folder Options"
                            onClick={(event) => {
                              event.stopPropagation();
                              setOpenFolderMenuId(openFolderMenuId === folder.id ? null : folder.id);
                            }}
                            className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-700/60 hover:text-white"
                          >
                            <MoreVertical className="h-3.5 w-3.5" />
                          </button>
                          {openFolderMenuId === folder.id ? (
                            <div
                              onClick={(event) => event.stopPropagation()}
                              className="absolute right-0 top-6 z-30 w-36 rounded-lg border border-zinc-800 bg-zinc-900 py-1 text-xs text-white shadow-xl"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingFolderId(folder.id);
                                  setEditingFolderName(folder.name);
                                  setOpenFolderMenuId(null);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
                              >
                                <Edit2 className="h-3 w-3" /> Rename
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  void deleteFolder(folder.id);
                                  setOpenFolderMenuId(null);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-400 transition-colors hover:bg-zinc-800 hover:text-rose-300"
                              >
                                <Trash2 className="h-3 w-3" /> Delete
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>

                      {folder.isExpanded ? (
                        <div className="mt-0.5 flex flex-col gap-0.5 pl-1.5">
                          {folderAssistants.length === 0 ? (
                            <div className="select-none py-0.5 pl-6 text-[11px] italic text-zinc-500">
                              No items in this section
                            </div>
                          ) : folderAssistants.map((assistant) => renderAssistantRow(assistant, true))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {rootAssistants.map((assistant) => renderAssistantRow(assistant))}
              </>
            )}
          </div>
        </div>
      </div>

      {isCreateFolderOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div role="dialog" aria-modal="true" aria-labelledby="create-folder-title" className="flex w-full max-w-md flex-col gap-4 rounded-xl border border-border bg-popover p-6 text-popover-foreground shadow-2xl">
            <div className="flex items-start justify-between">
              <div>
                <h3 id="create-folder-title" className="text-base font-semibold text-foreground">Create Folder</h3>
                <p className="mt-1 text-xs text-muted-foreground">Create a new folder to organize your assistants.</p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateFolderOpen(false)}
                aria-label="Close create folder dialog"
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              autoFocus
              type="text"
              placeholder="Folder name"
              value={newFolderName}
              onChange={(event) => setNewFolderName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && newFolderName.trim()) void createFolder();
              }}
              className="w-full rounded-lg border border-input bg-background px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsCreateFolderOpen(false)}
                className="cursor-pointer rounded-lg border border-border bg-secondary px-4 py-2 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void createFolder()}
                disabled={!newFolderName.trim()}
                className="cursor-pointer rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Create Folder
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
