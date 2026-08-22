"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import type { AcalysAssistant } from "@/types/acalys-assistant";
import { useAssistants } from "@/features/assistants/use-assistants";
import { AssistantsListPanel, type Assistant as ListAssistant } from "@/features/assistants/AssistantsListPanel";
import { AssistantEditorHeader } from "@/features/assistants/AssistantEditorHeader";
import { AssistantEditorTabs, type AssistantEditorTabId } from "@/features/assistants/AssistantEditorTabs";
import { AssistantsEmptyState } from "./AssistantsEmptyState";
import { assistantProvidersLabel } from "./assistant-templates";

import { AssistantMainTab } from "./tabs/AssistantMainTab";
import { AssistantLogsTab } from "./tabs/AssistantLogsTab";
import { AssistantToolsTab, UnsavedChangesDialog, type AttachedTool } from "./tabs/AssistantToolsTab";
import { AssistantAnalysisTab, CreateStructuredOutputDrawer } from "./tabs/AssistantAnalysisTab";
import { AssistantAdvancedTab } from "./tabs/AssistantAdvancedTab";

import { TranscriberSettingsPanel } from "./TranscriberSettingsPanel";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { ComposerModal } from "./ComposerModal";
import { ActiveCallModal } from "./ActiveCallModal";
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

export function AssistantsView() {
  const requestedAssistantId = useSearchParams().get("assistant") ?? undefined;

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
    createAssistant,
    createAssistantFromTemplate,
    duplicateAssistant,
    deleteAssistant,
    reorderAssistants,
    isCallActive,
    setIsCallActive,
    isComposerOpen,
    setIsComposerOpen,
  } = useAssistants(requestedAssistantId);

  const [isListPanelCollapsed, setIsListPanelCollapsed] = useState(false);
  const [attachedTools, setAttachedTools] = useState<AttachedTool[]>([]);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [pendingAssistantId, setPendingAssistantId] = useState<string | null>(null);
  const [isStructuredOutputOpen, setIsStructuredOutputOpen] = useState(false);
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

  if (!hydrated) {
    return <div className="h-screen w-full bg-neutral-950" aria-label="Loading Assistants" />;
  }

  if (!selectedAssistant) {
    return (
      <div className="flex h-screen w-full flex-col overflow-hidden bg-neutral-950 font-sans text-white">
        <header className="flex h-[52px] shrink-0 items-center border-b border-zinc-800 px-5">
          <h1 className="text-[15px] font-semibold text-white">Assistants</h1>
        </header>
        <AssistantsEmptyState
          onCreateScratch={() => {
            createAssistant();
          }}
          onCreateTemplate={(templateId) => {
            createAssistantFromTemplate(templateId);
          }}
        />
      </div>
    );
  }

  const openAssistant = (id: string) => {
    setSelectedId(id);
    setAttachedTools([]);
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

  const handleMoreAction = (action: MoreAction) => {
    if (action === "configuration" || action === "version-history") {
      setHeaderPanel(action);
      return;
    }
    if (action === "duplicate") {
      const duplicated = duplicateAssistant(selectedAssistant.id);
      if (duplicated) {
        setAttachedTools([]);
        setHasUnsavedChanges(false);
        setHeaderPanel(null);
      }
      return;
    }
    if (action === "delete") {
      const confirmed = window.confirm(`Delete ${selectedAssistant.name}? This removes the Assistant from this workspace.`);
      if (!confirmed) return;
      deleteAssistant(selectedAssistant.id);
      setAttachedTools([]);
      setHasUnsavedChanges(false);
      setPendingAssistantId(null);
      setHeaderPanel(null);
      setActiveConfigDrawerSection(null);
    }
  };

  const handleTalkAction = (action: TalkAction) => {
    if (action === "chat") setHeaderPanel("chat");
    else if (action === "variables") setShowVariables(true);
    else navigator.clipboard?.writeText(window.location.href);
  };

  const listAssistants = assistants.map(toListAssistant);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-black font-sans text-white">
      {!isListPanelCollapsed ? (
        <AssistantsListPanel
          assistants={listAssistants}
          selectedId={selectedId}
          onSelectAssistant={handleSelectAssistantFromList}
          onCreateAssistant={() => toListAssistant(createAssistant())}
          onCreateAssistantFromTemplate={(templateId) => toListAssistant(createAssistantFromTemplate(templateId))}
          onMoveAssistant={(assistantId, folderId) => updateAssistant(assistantId, { folderId })}
          onReorderAssistants={reorderAssistants}
        />
      ) : null}

      <div className="flex h-full flex-1 flex-col overflow-hidden border-l border-zinc-800 bg-neutral-950">
        <div className="shrink-0 border-b border-zinc-800">
          <AssistantEditorHeader
            assistant={{
              id: selectedAssistant.id,
              name: selectedAssistant.name,
              version: selectedAssistant.version,
            }}
            onRename={handleRenameAssistant}
            onToggleListPanel={() => setIsListPanelCollapsed((collapsed) => !collapsed)}
            onStartCall={() => setIsCallActive(true)}
            onMoreAction={handleMoreAction}
            onTalkAction={handleTalkAction}
            onViewFullHistory={() => setHeaderPanel("version-history")}
            onOpenComposer={() => setHeaderPanel("composer")}
            versions={versions}
          />
        </div>

        <div className="shrink-0 border-b border-zinc-800/80 bg-neutral-900/50 px-4">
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
              attached={attachedTools}
              onAttachedChange={setAttachedTools}
              onDirty={() => setHasUnsavedChanges(true)}
            />
          ) : null}

          {activeTab === "analysis" ? (
            <AssistantAnalysisTab onAddField={() => setIsStructuredOutputOpen(true)} />
          ) : null}

          {activeTab === "advanced" ? (
            <AssistantAdvancedTab assistantId={selectedAssistant.id} />
          ) : null}
        </div>
      </div>

      <TranscriberSettingsPanel
        open={activeConfigDrawerSection === "transcriber"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onModelChange={(model) => updateTranscriberConfig(selectedAssistant.id, { model: model.name })}
      />

      <ModelSettingsPanel
        open={activeConfigDrawerSection === "model"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onModelChange={(model) => updateModelConfig(selectedAssistant.id, { model: model.name })}
      />

      <VoiceSettingsPanel
        open={activeConfigDrawerSection === "voice"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onVoiceChange={(voice) => updateVoiceConfig(selectedAssistant.id, { voiceId: voice.id, name: voice.name })}
      />

      {isStructuredOutputOpen ? (
        <CreateStructuredOutputDrawer
          assistants={[{ id: selectedAssistant.id, name: selectedAssistant.name }]}
          currentAssistantId={selectedAssistant.id}
          onClose={() => setIsStructuredOutputOpen(false)}
        />
      ) : null}

      <ComposerModal
        isOpen={isComposerOpen}
        onClose={() => setIsComposerOpen(false)}
        currentPrompt={selectedAssistant.model.systemPrompt}
        onApplyPrompt={(newPrompt) => updateModelConfig(selectedAssistant.id, { systemPrompt: newPrompt })}
      />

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

      <ActiveCallModal
        isOpen={isCallActive}
        assistant={selectedAssistant}
        onClose={() => setIsCallActive(false)}
      />
    </div>
  );
}
