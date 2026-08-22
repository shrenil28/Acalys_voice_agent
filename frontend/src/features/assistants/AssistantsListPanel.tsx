"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import Image from "next/image";
import { cn } from "@/lib/utils";
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  X,
  MoreVertical,
  Edit2,
  Trash2,
  GripVertical,
  FolderInput,
} from "lucide-react";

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
  onSelectAssistant?: (assistant: Assistant) => void;
};

export type AssistantsListPanelHandle = {
  /** Renames the given assistant to `name`, propagating an edit made elsewhere
   * (e.g. the editor header) back into this list. */
  renameAssistant: (id: string, name: string) => void;
};

const MIN_PANEL_WIDTH = 220;
const MAX_PANEL_WIDTH = 480;
const DEFAULT_PANEL_WIDTH = 280;

const ICONS_BASE = "/assets/assistants/icons";

const INITIAL_FOLDERS: AssistantFolder[] = [
  { id: "folder-temp", name: "Temp", isExpanded: false },
  { id: "folder-shrenil", name: "shrenil", isExpanded: true },
];

const INITIAL_ASSISTANTS: Assistant[] = [
  { id: "144bbc98-3cc6-4da0-8900-e888071e2c51", name: "Riley", providers: "Deepgram · OpenAI · Acalys", version: "v1", folderId: null },
  { id: "255cda11-4dd7-5eb1-9011-f777182f3d62", name: "Support Agent", providers: "Deepgram · OpenAI · Acalys", version: "v2", folderId: null },
  { id: "366deb22-6ee8-6fc2-0122-a888293g4e73", name: "Sales Qualifier", providers: "Deepgram · Anthropic · Acalys", version: "v1", folderId: null },
  { id: "assistant-scheduler", name: "Appointment Setter", providers: "Deepgram · OpenAI · Acalys", version: "v3", folderId: null },
  { id: "assistant-orders", name: "Order Assistant", providers: "Deepgram · ElevenLabs · Acalys", version: "v1", folderId: null },
];

const ASSISTANT_TEMPLATES = [
  { name: "Customer Support Agent", providers: "Deepgram · OpenAI · Acalys" },
  { name: "Sales SDR Qualifier", providers: "Deepgram · Anthropic · Acalys" },
  { name: "Appointment Scheduler", providers: "Deepgram · OpenAI · Acalys" },
  { name: "Inbound Call Router", providers: "Deepgram · ElevenLabs · Acalys" },
];

export const AssistantsListPanel = forwardRef<AssistantsListPanelHandle, AssistantsListPanelProps>(
  function AssistantsListPanel({ onSelectAssistant }, ref) {
    const [folders, setFolders] = useState<AssistantFolder[]>(INITIAL_FOLDERS);
    const [assistants, setAssistants] = useState<Assistant[]>(INITIAL_ASSISTANTS);
    const [selectedId, setSelectedId] = useState<string | null>(INITIAL_ASSISTANTS[0]?.id ?? null);
    const [searchQuery, setSearchQuery] = useState("");
    const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
    const [isResizing, setIsResizing] = useState(false);
    const [dragOverId, setDragOverId] = useState<string | null>(null);
    const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
    const [pickedUpId, setPickedUpId] = useState<string | null>(null);

    // Create folder modal state
    const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);
    const [newFolderName, setNewFolderName] = useState("");
    const [isTemplatesMenuOpen, setIsTemplatesMenuOpen] = useState(false);

    // Context menus & Inline editing
    const [openFolderMenuId, setOpenFolderMenuId] = useState<string | null>(null);
    const [openAssistantMenuId, setOpenAssistantMenuId] = useState<string | null>(null);
    const [showSubmenuId, setShowSubmenuId] = useState<string | null>(null);
    const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
    const [editingFolderName, setEditingFolderName] = useState<string>("");

    const nextAssistantNumberRef = useRef(1);
    const draggedIdRef = useRef<string | null>(null);
    const pickedUpOriginalOrderRef = useRef<Assistant[] | null>(null);
    const activeResizeCleanupRef = useRef<(() => void) | null>(null);

    const didAnnounceInitialSelectionRef = useRef(false);
    useEffect(() => {
      if (didAnnounceInitialSelectionRef.current) return;
      didAnnounceInitialSelectionRef.current = true;
      const initial = INITIAL_ASSISTANTS[0];
      if (initial) onSelectAssistant?.(initial);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Close all context menus when clicking outside
    useEffect(() => {
      if (!openAssistantMenuId && !openFolderMenuId && !isTemplatesMenuOpen) return;

      const handleGlobalClick = () => {
        setOpenAssistantMenuId(null);
        setOpenFolderMenuId(null);
        setShowSubmenuId(null);
        setIsTemplatesMenuOpen(false);
      };

      window.addEventListener("click", handleGlobalClick);
      return () => {
        window.removeEventListener("click", handleGlobalClick);
      };
    }, [openAssistantMenuId, openFolderMenuId, isTemplatesMenuOpen]);

    const handleResizeMouseDown = (event: React.MouseEvent) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = panelWidth;
      setIsResizing(true);
      document.body.style.cursor = "ew-resize";
      document.body.style.userSelect = "none";

      const handleMove = (moveEvent: MouseEvent) => {
        const next = Math.min(
          MAX_PANEL_WIDTH,
          Math.max(MIN_PANEL_WIDTH, startWidth + (moveEvent.clientX - startX)),
        );
        setPanelWidth(next);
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

    useEffect(() => {
      return () => {
        activeResizeCleanupRef.current?.();
      };
    }, []);

    const handleCreateAssistant = () => {
      const assistant: Assistant = {
        id: crypto.randomUUID(),
        name: `New Assistant ${nextAssistantNumberRef.current}`,
        providers: "Deepgram · OpenAI · Acalys",
        version: "v1",
        folderId: null,
      };
      nextAssistantNumberRef.current += 1;
      setAssistants((prev) => [assistant, ...prev]);
      setSelectedId(assistant.id);
      onSelectAssistant?.(assistant);
    };

    const handleCreateAssistantFromTemplate = (templateName: string, providers: string) => {
      const assistant: Assistant = {
        id: crypto.randomUUID(),
        name: templateName,
        providers: providers,
        version: "v1",
        folderId: null,
      };
      nextAssistantNumberRef.current += 1;
      setAssistants((prev) => [assistant, ...prev]);
      setSelectedId(assistant.id);
      onSelectAssistant?.(assistant);
      setIsTemplatesMenuOpen(false);
    };

    const handleCreateFolder = () => {
      const trimmed = newFolderName.trim();
      if (!trimmed) return;
      const newFolder: AssistantFolder = {
        id: `folder-${crypto.randomUUID()}`,
        name: trimmed,
        isExpanded: true,
      };
      setFolders((prev) => [...prev, newFolder]);
      setNewFolderName("");
      setIsCreateFolderOpen(false);
    };

    const toggleFolderExpand = (folderId: string) => {
      setFolders((prev) =>
        prev.map((f) => (f.id === folderId ? { ...f, isExpanded: !f.isExpanded } : f)),
      );
    };

    const deleteFolder = (folderId: string) => {
      setFolders((prev) => prev.filter((f) => f.id !== folderId));
      // Move any contained assistants back to root
      setAssistants((prev) =>
        prev.map((a) => (a.folderId === folderId ? { ...a, folderId: null } : a)),
      );
    };

    const renameFolder = (folderId: string, name: string) => {
      setFolders((prev) => prev.map((f) => (f.id === folderId ? { ...f, name } : f)));
    };

    const handleSaveInlineFolderRename = (folderId: string) => {
      if (editingFolderName.trim()) {
        renameFolder(folderId, editingFolderName.trim());
      }
      setEditingFolderId(null);
    };

    const moveAssistantToFolder = (assistantId: string, folderId: string | null) => {
      setAssistants((prev) =>
        prev.map((a) => (a.id === assistantId ? { ...a, folderId } : a)),
      );
    };

    const handleSelectAssistant = (assistant: Assistant) => {
      setSelectedId(assistant.id);
      setOpenAssistantMenuId(null);
      setOpenFolderMenuId(null);
      setShowSubmenuId(null);
      onSelectAssistant?.(assistant);
    };

    const clearDragState = () => {
      draggedIdRef.current = null;
      setDragOverId(null);
      setDragOverFolderId(null);
    };

    const moveAssistantToId = (draggedId: string, targetId: string) => {
      if (draggedId === targetId) return;
      setAssistants((prev) => {
        const fromIndex = prev.findIndex((a) => a.id === draggedId);
        const toIndex = prev.findIndex((a) => a.id === targetId);
        if (fromIndex === -1 || toIndex === -1) return prev;
        const next = [...prev];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        return next;
      });
    };

    const handleDragStart = (event: React.DragEvent, assistant: Assistant) => {
      draggedIdRef.current = assistant.id;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", assistant.id);
    };

    const handleDragOver = (event: React.DragEvent, assistant: Assistant) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (draggedIdRef.current && draggedIdRef.current !== assistant.id && dragOverId !== assistant.id) {
        setDragOverId(assistant.id);
      }
    };

    const handleDrop = (event: React.DragEvent, targetAssistant: Assistant) => {
      event.preventDefault();
      const draggedId = draggedIdRef.current;
      if (draggedId) {
        // Inherit the target assistant's folderId
        moveAssistantToFolder(draggedId, targetAssistant.folderId ?? null);
        moveAssistantToId(draggedId, targetAssistant.id);
      }
      clearDragState();
    };

    const handleFolderDrop = (event: React.DragEvent, folderId: string) => {
      event.preventDefault();
      const draggedId = draggedIdRef.current;
      if (draggedId) {
        moveAssistantToFolder(draggedId, folderId);
      }
      clearDragState();
    };

    const handleRootDrop = (event: React.DragEvent) => {
      event.preventDefault();
      const draggedId = draggedIdRef.current;
      if (draggedId) {
        moveAssistantToFolder(draggedId, null);
      }
      clearDragState();
    };

    const handleRowKeyDown = (event: React.KeyboardEvent, assistant: Assistant, visibleAssistants: Assistant[]) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleSelectAssistant(assistant);
        return;
      }

      if (event.key === " ") {
        event.preventDefault();
        if (pickedUpId === assistant.id) {
          setPickedUpId(null);
          pickedUpOriginalOrderRef.current = null;
        } else if (pickedUpId === null) {
          pickedUpOriginalOrderRef.current = assistants;
          setPickedUpId(assistant.id);
        }
        return;
      }

      if (pickedUpId !== assistant.id) return;

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const visibleIds = visibleAssistants.map((a) => a.id);
        const currentIndex = visibleIds.indexOf(assistant.id);
        const targetIndex = event.key === "ArrowDown" ? currentIndex + 1 : currentIndex - 1;
        if (targetIndex < 0 || targetIndex >= visibleIds.length) return;
        moveAssistantToId(assistant.id, visibleIds[targetIndex]);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (pickedUpOriginalOrderRef.current) {
          setAssistants(pickedUpOriginalOrderRef.current);
        }
        setPickedUpId(null);
        pickedUpOriginalOrderRef.current = null;
      }
    };

    useImperativeHandle(ref, () => ({
      renameAssistant: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        setAssistants((prev) => prev.map((a) => (a.id === id ? { ...a, name: trimmed } : a)));
      },
    }));

    const filteredAssistants = assistants.filter((a) =>
      a.name.toLowerCase().includes(searchQuery.trim().toLowerCase()),
    );

    const rootAssistants = filteredAssistants.filter((a) => !a.folderId);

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
          onDragStart={(event) => handleDragStart(event, assistant)}
          onDragOver={(event) => handleDragOver(event, assistant)}
          onDrop={(event) => handleDrop(event, assistant)}
          onDragEnd={clearDragState}
          onClick={() => handleSelectAssistant(assistant)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            handleSelectAssistant(assistant);
            setOpenFolderMenuId(null);
            setOpenAssistantMenuId(assistant.id);
            setShowSubmenuId(null);
          }}
          onKeyDown={(event) => handleRowKeyDown(event, assistant, filteredAssistants)}
          className="group/row relative box-border outline-none rounded-lg focus-visible:ring-1 focus-visible:ring-zinc-600/50 cursor-pointer select-none"
        >
          <div
            className={cn(
              "items-center box-border gap-2 flex relative w-full px-3 py-2 rounded-lg border border-solid transition-colors",
              isSelected ? "bg-zinc-800/80 border-zinc-700/80" : "bg-transparent border-transparent hover:bg-zinc-800/60",
              isDragOver && "ring-1 ring-zinc-500/40",
              isPickedUp && "ring-2 ring-zinc-400 bg-zinc-800/90",
              inFolder && "py-1.5",
            )}
          >
            {isSelected && (
              <div className="bg-teal-500 box-border h-[calc(100%_-_16px)] min-h-8 absolute translate-y-[-50.0%] w-0.5 rounded-full left-0 top-2/4" />
            )}
            
            {/* Title & Providers */}
            <div className="box-border flex basis-[0%] flex-col grow min-w-0 pr-1">
              <span className="box-border block text-[13px] font-medium leading-[16.25px] text-ellipsis text-nowrap overflow-hidden text-zinc-200">
                {assistant.name}
              </span>
              <p className="box-border text-zinc-400 text-xs leading-4 text-left text-ellipsis text-nowrap overflow-hidden">
                {assistant.providers}
              </p>
            </div>

            {/* Right column: Version badge + 6-dots drag handle */}
            <div className="flex flex-col items-end justify-between shrink-0 min-h-[32px] ml-auto">
              {/* Version tag */}
              <span
                aria-label={`Version ${assistant.version}`}
                className="items-center box-border text-zinc-400 flex shrink-0 text-[10px] font-medium justify-center leading-[10px] border border-zinc-800 bg-zinc-900/80 px-1.5 py-0.5 rounded-md border-solid font-mono"
              >
                {assistant.version}
              </span>

              {/* 6-dots Drag handle & Move-to-folder menu trigger below version badge */}
              <div className="relative flex items-center mt-1">
                <div
                  role="button"
                  aria-label={`Move or reorder ${assistant.name}`}
                  title="Drag to reorder/move, or click to choose folder"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenAssistantMenuId(openAssistantMenuId === assistant.id ? null : assistant.id);
                  }}
                  className="opacity-0 group-hover/row:opacity-100 transition-opacity cursor-grab active:cursor-grabbing text-zinc-500 hover:text-zinc-200 p-0.5 rounded hover:bg-zinc-800 flex items-center justify-center"
                >
                  <GripVertical className="h-3.5 w-3.5" />
                </div>

                {/* Move to folder popover menu */}
                {openAssistantMenuId === assistant.id && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="absolute right-0 top-6 z-50 w-48 bg-zinc-900 border border-zinc-800 rounded-lg shadow-2xl py-1 text-xs text-white animate-in fade-in zoom-in-95 duration-100"
                  >
                    <div className="relative">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowSubmenuId(showSubmenuId === assistant.id ? null : assistant.id);
                        }}
                        className="w-full px-3 py-1.5 text-left hover:bg-zinc-800/80 flex items-center justify-between text-zinc-300 hover:text-white transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <FolderInput className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                          <span className="truncate">Move to folder</span>
                        </div>
                        <ChevronRight
                          className={cn(
                            "h-3.5 w-3.5 text-zinc-500 shrink-0 transition-transform duration-150",
                            showSubmenuId === assistant.id && "rotate-90 text-zinc-300",
                          )}
                        />
                      </button>

                      {/* Inline Expanded Folder List */}
                      {showSubmenuId === assistant.id && (
                        <div className="bg-zinc-950/60 border-t border-zinc-800/80 py-1 mt-0.5 animate-in fade-in duration-100">
                          <div className="px-3 py-1 text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">
                            Select Folder
                          </div>
                          {folders.length === 0 ? (
                            <div className="px-3 py-1.5 text-[11px] text-zinc-500 italic">
                              No folders created
                            </div>
                          ) : (
                            folders.map((f) => (
                              <button
                                key={f.id}
                                type="button"
                                onClick={() => {
                                  moveAssistantToFolder(assistant.id, f.id);
                                  setOpenAssistantMenuId(null);
                                  setShowSubmenuId(null);
                                }}
                                className={cn(
                                  "w-full px-3 py-1.5 text-left hover:bg-zinc-800/80 flex items-center gap-2 transition-colors cursor-pointer text-xs",
                                  assistant.folderId === f.id ? "text-white font-medium bg-zinc-800/60" : "text-zinc-300 hover:text-white",
                                )}
                              >
                                <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                                <span className="truncate">{f.name}</span>
                              </button>
                            ))
                          )}
                          {assistant.folderId && (
                            <button
                              type="button"
                              onClick={() => {
                                moveAssistantToFolder(assistant.id, null);
                                setOpenAssistantMenuId(null);
                                setShowSubmenuId(null);
                              }}
                              className="w-full px-3 py-1.5 text-left hover:bg-zinc-800/80 text-amber-400 hover:text-amber-300 flex items-center gap-2 border-t border-zinc-800/60 mt-1 pt-1.5 transition-colors cursor-pointer text-xs"
                            >
                              <X className="h-3.5 w-3.5 shrink-0" />
                              <span>Remove from folder</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    };

    return (
      <div
        className="bg-neutral-900 box-border flex flex-col shrink-0 h-full relative overflow-hidden"
        style={{ width: panelWidth }}
      >
        {/* Resize handle */}
        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={handleResizeMouseDown}
          className="group box-border absolute w-3 z-20 right-0 inset-y-0 cursor-ew-resize touch-none"
        >
          <div
            className={cn(
              "box-border h-full w-px ml-auto pointer-events-none transition-colors",
              isResizing ? "w-0.5 bg-teal-500" : "bg-zinc-800 group-hover:bg-zinc-600",
            )}
          />
        </div>

        {/* Header */}
        <div className="box-border shrink-0 border-zinc-800 border-b border-solid">
          <div className="items-center box-border flex h-[52px] justify-between sticky px-3">
            <div className="items-baseline box-border flex gap-1.5">
              <h2 className="box-border text-sm font-semibold leading-5 text-white">Assistants</h2>
              <span className="box-border text-white/30 block text-[11px] leading-[11px] font-mono">
                {assistants.length}
              </span>
            </div>
            <div className="items-center box-border gap-0.5 flex" />
          </div>
        </div>

        {/* Create Assistant + Create Folder + search */}
        <div className="box-border shrink-0 border-zinc-800 p-3 border-b border-solid">
          <div className="box-border flex flex-col gap-2">
            <div className="box-border flex gap-2">
              <div className="relative flex basis-[0%] grow">
                <div className="items-stretch bg-zinc-900 shadow-sm box-border flex w-full h-8 border border-white/40 overflow-hidden rounded-md border-solid transition-colors">
                  <button
                    type="button"
                    onClick={handleCreateAssistant}
                    className="items-center bg-transparent hover:bg-zinc-800/80 active:bg-zinc-700/80 flex basis-[0%] grow text-sm font-medium justify-center leading-5 text-center px-3 py-0 text-teal-400 hover:text-teal-300 transition-colors cursor-pointer"
                  >
                    Create Assistant
                  </button>
                  <div className="items-stretch box-border flex w-[33px] overflow-hidden">
                    <div className="self-stretch bg-white/40 box-border w-px shrink-0" />
                    <button
                      type="button"
                      aria-label="Templates dropdown"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsTemplatesMenuOpen(!isTemplatesMenuOpen);
                      }}
                      className={cn(
                        "items-center bg-transparent hover:bg-zinc-800/80 active:bg-zinc-700/80 flex justify-center text-center w-8 p-0 text-teal-400 hover:text-teal-300 transition-colors cursor-pointer",
                        isTemplatesMenuOpen && "bg-zinc-800",
                      )}
                    >
                      <ChevronDown className={cn("h-3.5 w-3.5 text-teal-400 shrink-0 transition-transform duration-150", isTemplatesMenuOpen && "rotate-180")} />
                    </button>
                  </div>
                </div>

                {/* Templates Dropdown Popover */}
                {isTemplatesMenuOpen && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="absolute left-0 top-9 z-50 w-56 bg-zinc-900 border border-zinc-800 rounded-lg shadow-2xl py-1 text-xs text-white animate-in fade-in zoom-in-95 duration-100"
                  >
                    <div className="px-3 py-1.5 text-[10px] font-semibold text-zinc-400 uppercase tracking-wider border-b border-zinc-800/80">
                      Start from Template
                    </div>
                    {ASSISTANT_TEMPLATES.map((tmpl) => (
                      <button
                        key={tmpl.name}
                        type="button"
                        onClick={() => handleCreateAssistantFromTemplate(tmpl.name, tmpl.providers)}
                        className="w-full px-3 py-2 text-left hover:bg-zinc-800 flex flex-col gap-0.5 transition-colors cursor-pointer"
                      >
                        <span className="font-medium text-white text-xs">{tmpl.name}</span>
                        <span className="text-[11px] text-zinc-400">{tmpl.providers}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Create Folder button */}
              <button
                type="button"
                onClick={() => setIsCreateFolderOpen(true)}
                aria-label="Create Folder"
                title="Create Folder"
                className="items-center bg-neutral-900 shadow-sm flex shrink-0 text-sm font-medium h-8 justify-center leading-5 text-center text-nowrap w-8 border border-zinc-800 p-0 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 hover:border-zinc-700 transition-colors cursor-pointer"
              >
                <Image
                  src={`${ICONS_BASE}/icon-27.svg`}
                  alt="Create Folder"
                  width={14}
                  height={14}
                  className="box-border h-3.5 w-3.5"
                />
              </button>
            </div>

            <div className="items-center box-border flex">
              <div className="box-border basis-[0%] grow relative">
                <Image
                  src={`${ICONS_BASE}/icon-28.svg`}
                  alt=""
                  width={16}
                  height={16}
                  className="box-border text-zinc-400 h-4 absolute translate-y-[-50.0%] w-4 left-3 top-2/4 pointer-events-none"
                />
                <input
                  type="text"
                  placeholder="Search Assistants"
                  aria-label="Search Assistants"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  className="bg-zinc-900 box-border flex text-sm h-8 leading-5 w-full border border-zinc-800 pl-9 pr-8 py-1 rounded-md border-solid text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-700"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Assistant list grouped by Folders */}
        <div
          className="box-border basis-[0%] grow min-w-0"
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleRootDrop}
        >
          <div className="box-border h-full relative w-full overflow-hidden">
            <div className="box-border h-full overflow-x-hidden overflow-y-auto w-full p-2 flex flex-col gap-0.5">
              {filteredAssistants.length === 0 && folders.length === 0 ? (
                <p className="text-center text-sm text-zinc-400 py-8">No assistants found</p>
              ) : (
                <>
                  {/* Render Folders */}
                  {folders.map((folder) => {
                    const folderAssistants = filteredAssistants.filter((a) => a.folderId === folder.id);
                    const isExpanded = folder.isExpanded;
                    const isDragOverFolder = dragOverFolderId === folder.id;

                    return (
                      <div
                        key={folder.id}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setDragOverFolderId(folder.id);
                        }}
                        onDragLeave={() => setDragOverFolderId(null)}
                        onDrop={(e) => {
                          e.stopPropagation();
                          handleFolderDrop(e, folder.id);
                        }}
                        className={cn(
                          "rounded-lg transition-colors p-0.5 border border-transparent",
                          isDragOverFolder && "bg-zinc-800/80 border-zinc-700/80 ring-1 ring-zinc-600/50",
                        )}
                      >
                        {/* Folder Header Row */}
                        <div
                          onContextMenu={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            setOpenAssistantMenuId(null);
                            setShowSubmenuId(null);
                            setOpenFolderMenuId(folder.id);
                          }}
                          className="group flex items-center justify-between px-2 py-1 rounded-md hover:bg-zinc-800/60 cursor-pointer select-none text-zinc-300 hover:text-white transition-colors"
                        >
                          <div
                            className="flex items-center gap-1.5 flex-1 min-w-0"
                            onClick={() => {
                              if (editingFolderId !== folder.id) {
                                toggleFolderExpand(folder.id);
                              }
                            }}
                          >
                            <ChevronRight
                              className={cn(
                                "h-3.5 w-3.5 text-zinc-400 group-hover:text-zinc-300 transition-transform duration-150 shrink-0",
                                isExpanded && "rotate-90",
                              )}
                            />
                            {isExpanded ? (
                              <FolderOpen className="h-3.5 w-3.5 text-zinc-400 group-hover:text-zinc-200 shrink-0 transition-colors" />
                            ) : (
                              <Folder className="h-3.5 w-3.5 text-zinc-400 group-hover:text-zinc-200 shrink-0 transition-colors" />
                            )}
                            {editingFolderId === folder.id ? (
                              <input
                                type="text"
                                value={editingFolderName}
                                onChange={(e) => setEditingFolderName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    handleSaveInlineFolderRename(folder.id);
                                  } else if (e.key === "Escape") {
                                    setEditingFolderId(null);
                                  }
                                }}
                                onBlur={() => handleSaveInlineFolderRename(folder.id)}
                                onClick={(e) => e.stopPropagation()}
                                autoFocus
                                className="bg-zinc-950 border border-zinc-700 text-xs text-white px-2 py-0.5 rounded outline-none w-36 focus:border-zinc-500 focus:ring-1 focus:ring-zinc-500 font-medium"
                              />
                            ) : (
                              <span
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  setEditingFolderId(folder.id);
                                  setEditingFolderName(folder.name);
                                }}
                                className="text-xs font-medium truncate text-zinc-200 group-hover:text-white transition-colors"
                              >
                                {folder.name}
                              </span>
                            )}
                          </div>

                          {/* Folder Options Menu */}
                          <div className="relative opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              title="Folder Options"
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenFolderMenuId(openFolderMenuId === folder.id ? null : folder.id);
                              }}
                              className="p-1 hover:bg-zinc-700/60 rounded text-zinc-400 hover:text-white transition-colors"
                            >
                              <MoreVertical className="h-3.5 w-3.5" />
                            </button>
                            {openFolderMenuId === folder.id && (
                              <div
                                onClick={(e) => e.stopPropagation()}
                                className="absolute right-0 top-6 z-30 w-36 bg-zinc-900 border border-zinc-800 rounded-lg shadow-xl py-1 text-xs text-white"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingFolderId(folder.id);
                                    setEditingFolderName(folder.name);
                                    setOpenFolderMenuId(null);
                                  }}
                                  className="w-full px-3 py-1.5 text-left hover:bg-zinc-800 text-zinc-300 hover:text-white flex items-center gap-2 transition-colors"
                                >
                                  <Edit2 className="h-3 w-3 shrink-0" />
                                  <span>Rename</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    deleteFolder(folder.id);
                                    setOpenFolderMenuId(null);
                                  }}
                                  className="w-full px-3 py-1.5 text-left hover:bg-zinc-800 text-rose-400 hover:text-rose-300 flex items-center gap-2 transition-colors"
                                >
                                  <Trash2 className="h-3 w-3 shrink-0" />
                                  <span>Delete</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Folder Contents */}
                        {isExpanded && (
                          <div className="mt-0.5 flex flex-col gap-0.5 pl-1.5">
                            {folderAssistants.length === 0 ? (
                              <div className="text-[11px] text-zinc-500 italic pl-6 py-0.5 select-none">
                                No items in this section
                              </div>
                            ) : (
                              folderAssistants.map((assistant) => renderAssistantRow(assistant, true))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Render Root (Unfolderes) Assistants */}
                  {rootAssistants.map((assistant) => renderAssistantRow(assistant, false))}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Create Folder Modal */}
        {isCreateFolderOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
            <div className="relative w-full max-w-md bg-zinc-900/95 border border-zinc-800 rounded-xl shadow-2xl p-6 flex flex-col gap-4 animate-in fade-in zoom-in-95 duration-150">
              {/* Header */}
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="text-base font-semibold text-white">Create Folder</h3>
                  <p className="text-xs text-zinc-400 mt-1">Create a new folder to organize your assistants.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsCreateFolderOpen(false)}
                  className="text-zinc-400 hover:text-white p-1 rounded-md transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Input */}
              <div>
                <input
                  type="text"
                  placeholder="Folder name"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newFolderName.trim()) {
                      handleCreateFolder();
                    }
                  }}
                  autoFocus
                  className="w-full bg-zinc-950/80 border border-zinc-800 focus:border-zinc-700 focus:ring-1 focus:ring-zinc-700 focus:outline-none rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 transition-colors"
                />
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsCreateFolderOpen(false)}
                  className="px-4 py-2 text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCreateFolder}
                  disabled={!newFolderName.trim()}
                  className="px-4 py-2 text-xs font-medium bg-white hover:bg-zinc-200 text-black font-semibold rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shadow-sm"
                >
                  Create Folder
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);
