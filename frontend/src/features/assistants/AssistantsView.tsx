"use client";

import { useState, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { useAssistants } from "@/features/assistants/use-assistants";
import { AssistantsListPanel, AssistantsListPanelHandle } from "@/features/assistants/AssistantsListPanel";
import { AssistantEditorHeader } from "@/features/assistants/AssistantEditorHeader";
import { AssistantEditorTabs, AssistantEditorTabId } from "@/features/assistants/AssistantEditorTabs";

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

export function AssistantsView() {
  // `/assistants?assistant=<id>` — where the Logs table's owner column points.
  const requestedAssistantId = useSearchParams().get("assistant") ?? undefined;

  const {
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
    // Call simulator
    isCallActive,
    setIsCallActive,
    // Composer
    isComposerOpen,
    setIsComposerOpen,
  } = useAssistants(requestedAssistantId);

  const [isListPanelCollapsed, setIsListPanelCollapsed] = useState(false);
  const [attachedTools, setAttachedTools] = useState<AttachedTool[]>([]);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  // Assistant the user tried to open while this one had unpublished changes.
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

  const handleMoreAction = (action: MoreAction) => {
    if (action === "configuration" || action === "version-history") setHeaderPanel(action);
    // Duplicate, Docs and Delete need routes//API that don't exist yet.
  };

  const handleTalkAction = (action: TalkAction) => {
    if (action === "chat") setHeaderPanel("chat");
    else if (action === "variables") setShowVariables(true);
    else navigator.clipboard?.writeText(window.location.href);
  };
  const listPanelRef = useRef<AssistantsListPanelHandle>(null);

  const openAssistant = (id: string) => {
    setSelectedId(id);
    // Attachments are per-assistant, so they don't carry across the switch.
    setAttachedTools([]);
    setHasUnsavedChanges(false);
  };

  // Leaving the assistant is what prompts — switching editor tabs is not.
  const handleSelectAssistantFromList = (assistant: { id: string }) => {
    if (hasUnsavedChanges && assistant.id !== selectedAssistant.id) {
      setPendingAssistantId(assistant.id);
      return;
    }
    openAssistant(assistant.id);
  };

  const handleRenameAssistant = (newName: string) => {
    updateAssistant(selectedAssistant.id, { name: newName });
    listPanelRef.current?.renameAssistant(selectedAssistant.id, newName);
  };

  return (
    <div className="flex h-screen w-full bg-black text-white overflow-hidden font-sans">
      {/* Left Collapsible List Panel */}
      {!isListPanelCollapsed && (
        <AssistantsListPanel
          ref={listPanelRef}
          onSelectAssistant={handleSelectAssistantFromList}
        />
      )}

      {/* Main Detail & Editor Area */}
      <div className="flex-1 flex flex-col h-full overflow-hidden bg-neutral-950 border-l border-zinc-800">
        {/* Header */}
        <div className="border-b border-zinc-800 shrink-0">
          <AssistantEditorHeader
            assistant={{
              id: selectedAssistant.id,
              name: selectedAssistant.name,
              version: selectedAssistant.version,
            }}
            onRename={handleRenameAssistant}
            onToggleListPanel={() => setIsListPanelCollapsed(!isListPanelCollapsed)}
            onStartCall={() => setIsCallActive(true)}
            onMoreAction={handleMoreAction}
            onTalkAction={handleTalkAction}
            onViewFullHistory={() => setHeaderPanel("version-history")}
            onOpenComposer={() => setHeaderPanel("composer")}
            versions={versions}
          />
        </div>

        {/* Tab Selection Bar & Preset Controls */}
        <div className="border-b border-zinc-800/80 bg-neutral-900/50 shrink-0 px-4">
          <AssistantEditorTabs
            activeTab={activeTab}
            onTabChange={(tab: AssistantEditorTabId) => setActiveTab(tab)}
          />
        </div>

        {/* Main Tab Content */}
        {/* Logs runs edge-to-edge with its own padding; the other tabs stay centred. */}
        <div
          className={cn(
            "hide-scrollbar flex-1 overflow-y-auto",
            activeTab === "logs" ? "w-full" : "mx-auto w-full max-w-[1280px] p-4 md:p-6",
          )}
        >
          {activeTab === "assistant" && (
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
          )}

          {activeTab === "logs" && <AssistantLogsTab assistantId={selectedAssistant.id} />}

          {activeTab === "tools" && (
            <AssistantToolsTab
              assistantId={selectedAssistant.id}
              attached={attachedTools}
              onAttachedChange={setAttachedTools}
              onDirty={() => setHasUnsavedChanges(true)}
            />
          )}

          {activeTab === "analysis" && (
            <AssistantAnalysisTab onAddField={() => setIsStructuredOutputOpen(true)} />
          )}

          {activeTab === "advanced" && (
            <AssistantAdvancedTab assistantId={selectedAssistant.id} />
          )}
        </div>
      </div>

      {/* Each config card opens an in-flow right side panel, not a centred modal. */}
      <TranscriberSettingsPanel
        open={activeConfigDrawerSection === "transcriber"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onModelChange={(m) => updateTranscriberConfig(selectedAssistant.id, { model: m.name })}
      />

      <ModelSettingsPanel
        open={activeConfigDrawerSection === "model"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onModelChange={(m) => updateModelConfig(selectedAssistant.id, { model: m.name })}
      />

      <VoiceSettingsPanel
        open={activeConfigDrawerSection === "voice"}
        onClose={() => setActiveConfigDrawerSection(null)}
        onVoiceChange={(v) => updateVoiceConfig(selectedAssistant.id, { voiceId: v.id, name: v.name })}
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
          onEdit={(v) => setEditingVersion(v)}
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
            setVersions((prev) =>
              prev.map((v) => (v.id === editingVersion.id ? { ...v, name, description } : v)),
            );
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
