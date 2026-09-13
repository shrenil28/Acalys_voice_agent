"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AcalysAssistant } from "@/types/acalys-assistant";
import { useAssistants } from "@/features/assistants/use-assistants";
import { AssistantsListPanel, type Assistant as ListAssistant } from "@/features/assistants/AssistantsListPanel";
import { AssistantEditorHeader } from "@/features/assistants/AssistantEditorHeader";
import { AssistantEditorTabs, type AssistantEditorTabId } from "@/features/assistants/AssistantEditorTabs";
import { AssistantsEmptyState } from "./AssistantsEmptyState";
import { Toast, useToast } from "@/features/monitoring/issue-ui";
import { publishAssistant } from "@/lib/api/assistants";
import { messageOf } from "@/lib/api/client";
import { assistantProvidersLabel } from "./assistant-templates";

import { AssistantMainTab } from "./tabs/AssistantMainTab";
import { AssistantLogsTab } from "./tabs/AssistantLogsTab";
import {
  AssistantToolsTab,
  LATEST_VERSION_ID,
  UnsavedChangesDialog,
  type AssistantTool,
  type AttachedTool,
  type ToolVersionOption,
} from "./tabs/AssistantToolsTab";
import { useAssistantTools } from "./use-assistant-tools";
import { AssistantAnalysisTab, CreateStructuredOutputDrawer } from "./tabs/AssistantAnalysisTab";
import { AssistantAdvancedTab } from "./tabs/AssistantAdvancedTab";

import { TranscriberSettingsPanel } from "./TranscriberSettingsPanel";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { ActiveCallModal } from "./ActiveCallModal";
import { TestCallVariablesDialog } from "./TestCallVariablesDialog";
import { requiredExternalVariables, useVariableCatalog } from "@/features/variables/variable-catalog";
import type { WebRuntimeAdmission } from "@/lib/api/calls";
import {
  ChatPanel,
  ComposerPanel,
  ConfigurationPanel,
  EditVersionModal,
  VariablesPopover,
  VersionHistoryPanel,
  type AssistantVersion,
  type MoreAction,
  type TalkAction,
} from "./AssistantHeaderPanels";

function toListAssistant(assistant: AcalysAssistant): ListAssistant {
  return {
    id: assistant.id,
    name: assistant.name,
    providers: assistantProvidersLabel(assistant),
    version: assistant.version,
    folderId: assistant.folderId ?? null,
  };
}

export function AssistantsView({ assistantId }: { assistantId?: string } = {}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  /**
   * The route segment wins; `?assistant=` is the older spelling the Logs table still links
   * with, kept working here and rewritten to the path form by the effect below.
   */
  const requestedAssistantId = assistantId ?? searchParams.get("assistant") ?? undefined;
  const [testCallOpen, setTestCallOpen] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const { toast, show, dismiss } = useToast();
  const [activeAdmission, setActiveAdmission] = useState<WebRuntimeAdmission | null>(null);
  const [activeCallId, setActiveCallId] = useState<string | null>(null);

  const {
    assistants,
    hydrated,
    selectedId,
    setSelectedId,
    selectedAssistant,
    activeTab,
    setActiveTab,
    activeConfigDrawerSection,
    setActiveConfigDrawerSection,
    updateAssistant,
    updateModelConfig,
    updateVoiceConfig,
    updateTranscriberConfig,
    updateAdvancedConfig,
    createAssistant,
    createAssistantFromTemplate,
    duplicateAssistant,
    deleteAssistant,
    reorderAssistants,
    reloadAssistants,
    isCallActive,
    setIsCallActive,
    isComposerOpen,
    setIsComposerOpen,
  } = useAssistants(requestedAssistantId);

  const [isListPanelCollapsed, setIsListPanelCollapsed] = useState(false);
  // Tool attachments are server state, not component state. They were previously held here
  // and thrown away on unmount, so attaching a Tool changed nothing the runtime would see.
  const assistantTools = useAssistantTools(selectedAssistant?.id ?? null);
  const variableCatalog = useVariableCatalog();
  const requiredTestVariables = useMemo(() => selectedAssistant ? requiredExternalVariables([
    selectedAssistant.model.systemPrompt,
    selectedAssistant.model.firstMessage,
    selectedAssistant.analysis.summaryPrompt,
    selectedAssistant.analysis.successEvaluationPrompt,
  ], variableCatalog) : [], [selectedAssistant, variableCatalog]);

  const toolCatalogue = useMemo<AssistantTool[]>(
    () => assistantTools.catalogue.map((tool) => ({
      id: tool.id,
      name: tool.name,
      type: tool.apiType,
      description: tool.description,
    })),
    [assistantTools.catalogue],
  );

  const attachedTools = useMemo<AttachedTool[]>(
    () => assistantTools.bindings.map((binding) => ({
      id: binding.toolId,
      // A `latest` binding is the reserved marker; a pinned one names the version it holds.
      version: binding.versionMode === "latest" ? LATEST_VERSION_ID : binding.toolVersionId ?? LATEST_VERSION_ID,
    })),
    [assistantTools.bindings],
  );

  /**
   * Real published versions, shaped for the picker. A Tool whose versions have not been
   * fetched yet contributes nothing, so its menu shows only the follow-the-tool entry until
   * the request lands.
   */
  const toolVersionOptions = useMemo<Record<string, ToolVersionOption[]>>(() => {
    const options: Record<string, ToolVersionOption[]> = {};
    for (const [toolId, versions] of Object.entries(assistantTools.versionsByTool)) {
      options[toolId] = versions.map((version) => ({
        id: version.id,
        badge: version.label,
        title: version.label,
        subtitle: new Date(version.publishedAt).toLocaleString(),
        label: version.label,
      }));
    }
    return options;
  }, [assistantTools.versionsByTool]);

  const saveAttachedTools = useCallback((next: AttachedTool[]) => {
    void assistantTools.save(next.map((entry) => (
      entry.version === LATEST_VERSION_ID
        ? { toolId: entry.id, versionMode: "latest" as const }
        : { toolId: entry.id, versionMode: "pinned" as const, toolVersionId: entry.version }
    )));
  }, [assistantTools]);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [pendingAssistantId, setPendingAssistantId] = useState<string | null>(null);
  const [isStructuredOutputOpen, setIsStructuredOutputOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [headerPanel, setHeaderPanel] = useState<
    "configuration" | "version-history" | "composer" | "chat" | null
  >(null);
  const [showVariables, setShowVariables] = useState(false);
  const [editingVersion, setEditingVersion] = useState<AssistantVersion | null>(null);
  const [versions, setVersions] = useState<AssistantVersion[]>([
    {
      id: "v1",
      label: "v1",
      name: "Untitled version",
      description: "",
      published: "August 16, 2026 19:18 GMT+5:30",
      current: true,
    },
  ]);

  /**
   * The open Assistant is what the URL says.
   *
   * Selection used to live only in component state, so every Assistant shared the one
   * `/assistants` address: a reload lost which one was open, the editor could not be linked
   * to, and Back did not step between them. This puts the id on the path, including for the
   * Assistant selected by default, and upgrades a `?assistant=` link to the same address.
   *
   * `replace` rather than `push` so picking through the list does not bury the previous page
   * under one history entry per click.
   */
  useEffect(() => {
    if (!selectedId) return;
    const target = `/assistants/${selectedId}`;
    if (pathname === target) return;
    const params = new URLSearchParams(searchParams.toString());
    // The path now carries what this parameter used to say.
    params.delete("assistant");
    const search = params.toString();
    router.replace(search ? `${target}?${search}` : target, { scroll: false });
  }, [pathname, router, searchParams, selectedId]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 1199px)");
    const collapseForCompactLayout = () => {
      if (compact.matches) setIsListPanelCollapsed(true);
    };
    collapseForCompactLayout();
    compact.addEventListener("change", collapseForCompactLayout);
    return () => compact.removeEventListener("change", collapseForCompactLayout);
  }, []);

  if (!hydrated) {
    return <div className="h-screen w-full bg-background" aria-label="Loading Assistants" />;
  }

  if (!selectedAssistant) {
    return (
      <div className="flex h-screen w-full flex-col overflow-hidden bg-background font-sans text-foreground">
        <header className="flex h-[52px] shrink-0 items-center border-b border-border px-5">
          <h1 className="text-[15px] font-semibold text-foreground">Assistants</h1>
        </header>
        <AssistantsEmptyState
          onCreateScratch={() => {
            createAssistant();
          }}
          onCreateTemplate={(templateId) => {
            void createAssistantFromTemplate(templateId);
          }}
        />
      </div>
    );
  }

  const openAssistant = (id: string) => {
    setSelectedId(id);
    // No attachment reset here. These are server state, reloaded for whichever Assistant is
    // selected; clearing them would have PUT an empty binding list -- and at this point the
    // selection has not re-rendered yet, so it would have detached every Tool from the
    // Assistant being navigated AWAY from.
    setHasUnsavedChanges(false);
  };

  const handleSelectAssistantFromList = (assistant: ListAssistant) => {
    if (hasUnsavedChanges && assistant.id !== selectedAssistant.id) {
      setPendingAssistantId(assistant.id);
      return;
    }
    openAssistant(assistant.id);
  };

  const handleRenameAssistant = (newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    updateAssistant(selectedAssistant.id, { name: trimmed });
  };

  /**
   * Publish, so the Assistant can actually be called.
   *
   * Reported through the toast rather than an inline banner: publishing is initiated from the
   * header, and the result has to be visible from wherever the author happens to be looking --
   * including from inside the test-call dialog that raised the "not published" conflict.
   */
  const handlePublish = async () => {
    if (publishing) return;
    setPublishing(true);
    try {
      await publishAssistant(selectedAssistant.id);
      show("Assistant published", "This version is now the one calls will run.");
    } catch (error) {
      show("Publish failed", messageOf(error), "error");
    } finally {
      setPublishing(false);
    }
  };

  const handleMoreAction = async (action: MoreAction) => {
    if (action === "configuration" || action === "version-history") {
      setHeaderPanel(action);
      return;
    }
    if (action === "duplicate") {
      // Awaited: the copy is made by the server now, so the panel must not reset until the
      // duplicate actually exists.
      const duplicated = await duplicateAssistant(selectedAssistant.id);
      if (duplicated) {
        setHasUnsavedChanges(false);
        setHeaderPanel(null);
      }
      return;
    }
    if (action === "delete") {
      setIsDeleteModalOpen(true);
    }
  };

  const handleTalkAction = (action: TalkAction) => {
    if (action === "chat") setHeaderPanel("chat");
    else if (action === "variables") setShowVariables(true);
    else navigator.clipboard?.writeText(window.location.href);
  };

  const listAssistants = assistants.map(toListAssistant);

  return (
    <div className="relative flex h-screen w-full overflow-hidden bg-background font-sans text-foreground">
      {!isListPanelCollapsed ? (
        <div className="absolute inset-y-0 left-0 z-40 h-full shadow-2xl xl:static xl:z-auto xl:shadow-none">
          <AssistantsListPanel
            assistants={listAssistants}
            selectedId={selectedId}
            onSelectAssistant={(assistant) => {
              handleSelectAssistantFromList(assistant);
              if (window.matchMedia("(max-width: 1199px)").matches) setIsListPanelCollapsed(true);
            }}
            onCreateAssistant={async () => toListAssistant(await createAssistant())}
            onCreateAssistantFromTemplate={async (templateId) => toListAssistant(await createAssistantFromTemplate(templateId))}
            onMoveAssistant={(assistantId, folderId) => updateAssistant(assistantId, { folderId })}
            onReorderAssistants={reorderAssistants}
            onReloadAssistants={reloadAssistants}
          />
        </div>
      ) : null}

      <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden border-l border-border bg-background">
        <div className="shrink-0 border-b border-border">
          <AssistantEditorHeader
            assistant={{
              id: selectedAssistant.id,
              name: selectedAssistant.name,
              version: selectedAssistant.version,
            }}
            onRename={handleRenameAssistant}
            onPublish={handlePublish}
            publishing={publishing}
            onToggleListPanel={() => setIsListPanelCollapsed((collapsed) => !collapsed)}
            onStartCall={() => setTestCallOpen(true)}
            onMoreAction={handleMoreAction}
            onTalkAction={handleTalkAction}
            onViewFullHistory={() => setHeaderPanel("version-history")}
            onOpenComposer={() => {
              setActiveTab("assistant");
              setIsComposerOpen(true);
            }}
            versions={versions}
          />
        </div>

        <div className="shrink-0 border-b border-border bg-card px-4">
          <AssistantEditorTabs
            activeTab={activeTab}
            onTabChange={(tab: AssistantEditorTabId) => setActiveTab(tab)}
          />
        </div>

        <div
          className={cn(
            "hide-scrollbar flex-1 overflow-y-auto",
            activeTab === "logs" ? "w-full" : "mx-auto w-full max-w-[1280px] p-4 md:p-6",
          )}
        >
          {activeTab === "assistant" ? (
            <AssistantMainTab
              assistant={selectedAssistant}
              onUpdateModel={(updates) => updateModelConfig(selectedAssistant.id, updates)}
              onSelectConfigSection={(section) => setActiveConfigDrawerSection(section)}
              onOpenComposer={() => setIsComposerOpen(true)}
              isComposerOpen={isComposerOpen}
              onCloseComposer={() => setIsComposerOpen(false)}
              onAddFile={(file) =>
                updateAssistant(selectedAssistant.id, {
                  files: [...selectedAssistant.files, file],
                })
              }
            />
          ) : null}

          {activeTab === "logs" ? <AssistantLogsTab assistantId={selectedAssistant.id} /> : null}

          {activeTab === "tools" ? (
            <AssistantToolsTab
              assistantId={selectedAssistant.id}
              catalogue={toolCatalogue}
              versionsByTool={toolVersionOptions}
              onLoadVersions={assistantTools.loadVersions}
              attached={attachedTools}
              onAttachedChange={saveAttachedTools}
              onDirty={() => setHasUnsavedChanges(true)}
            />
          ) : null}

          {activeTab === "analysis" ? (
            <AssistantAnalysisTab onAddField={() => setIsStructuredOutputOpen(true)} />
          ) : null}

          {activeTab === "advanced" ? (
            <AssistantAdvancedTab
              assistantId={selectedAssistant.id}
              advanced={selectedAssistant.advanced}
              onUpdateAdvanced={(updates) => updateAdvancedConfig(selectedAssistant.id, updates)}
            />
          ) : null}
        </div>
      </div>

      <TranscriberSettingsPanel
        open={activeConfigDrawerSection === "transcriber"}
        onClose={() => setActiveConfigDrawerSection(null)}
        current={selectedAssistant.transcriber}
        // Provider and model id together, for the same reason as the model panel: saving a display
        // name ("Flux General English") produced an id the provider does not have.
        onModelChange={(choice) => updateTranscriberConfig(selectedAssistant.id, {
          provider: choice.provider,
          model: choice.model,
          ...(choice.language === undefined ? {} : { language: choice.language }),
        })}
      />

      <ModelSettingsPanel
        open={activeConfigDrawerSection === "model"}
        onClose={() => setActiveConfigDrawerSection(null)}
        current={selectedAssistant.model}
        // Provider and model id together: saving only the id would leave an Anthropic model under
        // an OpenAI provider, and saving a display name is what the provider refused at call time.
        onModelChange={(choice) => updateModelConfig(selectedAssistant.id, { provider: choice.provider, model: choice.model })}
      />

      <VoiceSettingsPanel
        open={activeConfigDrawerSection === "voice"}
        onClose={() => setActiveConfigDrawerSection(null)}
        current={selectedAssistant.voice}
        // Provider, voice id and model together. Saving only a voice id kept whatever provider was
        // already set, so an Acalys voice name landed under OpenAI or Deepgram, which have no such voice.
        onVoiceChange={(choice) => updateVoiceConfig(selectedAssistant.id, {
          provider: choice.provider,
          voiceId: choice.voiceId,
          name: choice.name,
          ...(choice.model === undefined ? {} : { model: choice.model }),
        })}
      />

      {isStructuredOutputOpen ? (
        <CreateStructuredOutputDrawer
          assistants={[{ id: selectedAssistant.id, name: selectedAssistant.name }]}
          currentAssistantId={selectedAssistant.id}
          onClose={() => setIsStructuredOutputOpen(false)}
        />
      ) : null}

      {pendingAssistantId ? (
        <UnsavedChangesDialog
          onStay={() => setPendingAssistantId(null)}
          onLeave={() => {
            openAssistant(pendingAssistantId);
            setPendingAssistantId(null);
          }}
        />
      ) : null}

      {headerPanel === "configuration" ? (
        <ConfigurationPanel config={selectedAssistant} onClose={() => setHeaderPanel(null)} />
      ) : null}

      {headerPanel === "version-history" ? (
        <VersionHistoryPanel
          versions={versions}
          onClose={() => setHeaderPanel(null)}
          onEdit={(version) => setEditingVersion(version)}
        />
      ) : null}

      {headerPanel === "composer" ? (
        <ComposerPanel subject={selectedAssistant.name} onClose={() => setHeaderPanel(null)} />
      ) : null}

      {headerPanel === "chat" ? (
        <ChatPanel
          firstMessage={selectedAssistant.model.firstMessage ?? "Hello! How may I help you today?"}
          onClose={() => setHeaderPanel(null)}
        />
      ) : null}

      {editingVersion ? (
        <EditVersionModal
          version={editingVersion}
          onClose={() => setEditingVersion(null)}
          onSave={(name, description) => {
            setVersions((current) => current.map((version) => (
              version.id === editingVersion.id ? { ...version, name, description } : version
            )));
            setEditingVersion(null);
          }}
        />
      ) : null}

      {showVariables ? <VariablesPopover onClose={() => setShowVariables(false)} /> : null}

      {testCallOpen ? (
        <TestCallVariablesDialog
          target={{ assistantId: selectedAssistant.id }}
          requiredVariables={requiredTestVariables}
          onClose={() => setTestCallOpen(false)}
          onError={(title, message) => show(title, message, "error")}
          onConnected={(callId, admission) => {
            setActiveCallId(callId);
            setActiveAdmission(admission);
            setTestCallOpen(false);
            setIsCallActive(true);
          }}
        />
      ) : null}

      <ActiveCallModal
        isOpen={isCallActive}
        assistant={selectedAssistant}
        admission={activeAdmission}
        callId={activeCallId}
        onClose={() => {
          setIsCallActive(false);
          setActiveAdmission(null);
          setActiveCallId(null);
        }}
      />

      {isDeleteModalOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="flex w-full max-w-md flex-col gap-4 rounded-xl border border-zinc-800 bg-zinc-900/95 p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-white">Delete Assistant</h3>
                <p className="mt-1 text-xs text-zinc-400">
                  Delete <span className="font-medium text-white">{selectedAssistant.name}</span>? This removes the Assistant from this workspace.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsDeleteModalOpen(false)}
                className="rounded-md p-1 text-zinc-400 transition-colors hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsDeleteModalOpen(false)}
                className="cursor-pointer rounded-lg bg-zinc-800 px-4 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  deleteAssistant(selectedAssistant.id);
                  setHasUnsavedChanges(false);
                  setPendingAssistantId(null);
                  setHeaderPanel(null);
                  setActiveConfigDrawerSection(null);
                  setIsDeleteModalOpen(false);
                }}
                className="cursor-pointer rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-rose-500"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}
