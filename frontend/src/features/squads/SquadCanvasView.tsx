"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Braces, Globe, Plus, Sparkles, Users } from "lucide-react";
import { useSquads } from "@/features/squads/use-squads";
import { ChatPanel, ComposerPanel } from "../assistants/AssistantHeaderPanels";
import { cn } from "@/lib/utils";
import { SquadTopBar } from "./SquadTopBar";
import { CanvasDock, type CanvasMode } from "./CanvasDock";
import {
  AddAssistantPanel,
  CanvasVariablesPanel,
  SquadConfigPanel,
  SquadOverridesPanel,
} from "./SquadCanvasPanels";
import { SquadMemberNode, type SquadMemberNodeType } from "./nodes/SquadMemberNode";
import { SquadMemberInspector } from "./SquadMemberInspector";
import { SquadHandoffToolInspector } from "./SquadHandoffToolInspector";
import { estimateMember } from "./squad-metrics";
import {
  newHandoffTool,
  newMemberDestination,
  type AcalysSquad,
  type SquadHandoffTool,
  type SquadMember,
  type SquadMemberOverrides,
} from "@/types/acalys-squad";

const ICONS_BASE = "/assets/assistants/icons";

const nodeTypes = { squadMember: SquadMemberNode };

/**
 * Reserves screen space for the floating chrome rather than padding evenly around the
 * bounds: a flat fraction lets a new Squad's first member fit-view directly beneath the
 * "Build squad" panel, close enough that the panel's blur visibly picks up the card's
 * edge underneath it. The asymmetric padding below keeps node bounds clear of the panel
 * (top-left, ~190px tall) and the dock (bottom-center, ~65px tall) at any zoom.
 */
const FIT_VIEW_OPTIONS = {
  padding: { top: "210px", bottom: "95px", left: "48px", right: "48px" },
  maxZoom: 1,
  duration: 300,
} as const;

/** Keep both the viewport and squad members unconstrained in every direction. */
const INFINITE_CANVAS_EXTENT: [[number, number], [number, number]] = [
  [-Infinity, -Infinity],
  [Infinity, Infinity],
];

/** Which drawer, if any, is open. Only one at a time, as in the dashboard. */
type CanvasPanel = "add-assistant" | "overrides" | "variables" | "config" | "chat" | "composer";

export function SquadCanvasView({ squadId }: { squadId: string }) {
  return (
    <ReactFlowProvider>
      <SquadCanvas squadId={squadId} />
    </ReactFlowProvider>
  );
}

function SquadCanvas({ squadId }: { squadId: string }) {
  const router = useRouter();
  const {
    squads,
    hydrated,
    assistants,
    renameSquad,
    deleteSquad,
    addMember,
    removeMember,
    replaceSquad,
    saveSquad,
    saving,
    error,
    updateMember,
    updateHandoffTool,
    removeHandoffTool,
    updateOverrides,
    setVariables,
  } = useSquads();

  const squad = squads.find((s) => s.id === squadId) ?? null;

  const [panel, setPanel] = useState<CanvasPanel | null>(null);
  const [locked, setLocked] = useState(false);
  const [mode, setMode] = useState<CanvasMode>("drag");
  const [dirty, setDirty] = useState(false);
  /** Which member's inspector is open, and which of its handoff tools within it. */
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [toolMessagesOpen, setToolMessagesOpen] = useState(true);
  /**
   * The squad as it was at the last save, so Discard has something to restore.
   *
   * Edits are a working copy held in the store rather than a write per keystroke, so the
   * last-saved state has to be remembered separately or "unsaved changes" is only a dot on a
   * button. Cleared after a successful save so the guard below re-captures the server's
   * version -- which carries the ids the server assigned, not the local ones it replaced.
   */
  const [baseline, setBaseline] = useState<AcalysSquad | null>(null);
  // Adjusted during render rather than from an effect: an effect would let one
  // frame paint with no baseline, and the repo bans setState-in-effect for the
  // cascading render it causes. Guarded on `!baseline` so it runs once -- a
  // later run would overwrite the baseline with the edits Discard must undo.
  if (squad && !baseline) setBaseline(squad);

  const [nodes, setNodes, onNodesChange] = useNodesState<SquadMemberNodeType>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  // The getters are stable, unlike `nodes`/`edges`, so callbacks built on them
  // don't re-fire the effect that rebuilds the nodes.
  const { fitView, zoomIn, zoomOut, getNodes, getEdges } = useReactFlow<SquadMemberNodeType, Edge>();

  // Undo/redo over graph snapshots. `past` grows as the user edits; `future`
  // refills only while stepping backwards.
  const [past, setPast] = useState<{ nodes: SquadMemberNodeType[]; edges: Edge[] }[]>([]);
  const [future, setFuture] = useState<{ nodes: SquadMemberNodeType[]; edges: Edge[] }[]>([]);

  const pushHistory = useCallback(() => {
    setPast((p) => [...p.slice(-49), { nodes: getNodes(), edges: getEdges() }]);
    setFuture([]);
    setDirty(true);
  }, [getNodes, getEdges]);

  // A squad that never loads (bad id, cleared storage) sends the user back.
  useEffect(() => {
    if (hydrated && !squad) router.replace("/squads");
  }, [hydrated, squad, router]);

  const members = useMemo(() => squad?.members ?? [], [squad]);

  const handleDeleteMember = useCallback(
    (memberId: string) => {
      pushHistory();
      removeMember(squadId, memberId);
    },
    [pushHistory, removeMember, squadId],
  );

  const handleAddHandoffTool = useCallback(
    (member: SquadMember) => {
      pushHistory();
      updateMember(squadId, member.id, {
        handoffTools: [...member.handoffTools, newHandoffTool()],
      });
    },
    [pushHistory, updateMember, squadId],
  );

  /** The saved Assistant a member points at, or null if it has been deleted. */
  const assistantFor = useCallback(
    (assistantId: string) => assistants.find((a) => a.id === assistantId) ?? null,
    [assistants],
  );

  // Members are the source of truth; nodes are rebuilt whenever they change.
  useEffect(() => {
    setNodes(
      members.map((member, index) => {
        const assistant = assistantFor(member.assistantId);
        const o = member.overrides;
        const transcriberProvider = o.transcriber?.provider ?? assistant?.transcriber.provider;
        const modelProvider = o.model?.provider ?? assistant?.model.provider;
        const modelId = o.model?.model ?? assistant?.model.model;
        const voiceProvider = o.voice?.provider ?? assistant?.voice.provider;

        return {
          id: member.id,
          type: "squadMember" as const,
          position: member.position,
          // A handoff-tool click needs the member id to resolve its tool, but it
          // must not visually select the complete Assistant node.
          selected: member.id === selectedMemberId && selectedToolId === null,
          data: {
            name: o.name?.trim() || member.assistantName,
            description: o.description?.trim() || member.description,
            providers: [
              {
                key: "transcriber",
                src: `${ICONS_BASE}/icon-51.svg`,
                title: `Transcriber: ${transcriberProvider ?? "not set"}`,
              },
              {
                key: "model",
                src: `${ICONS_BASE}/icon-52.svg`,
                title: `Model: ${modelProvider ?? "not set"}${modelId ? ` · ${modelId}` : ""}`,
              },
              {
                key: "voice",
                src: `${ICONS_BASE}/icon-53.svg`,
                title: `Voice: ${voiceProvider ?? "not set"}`,
              },
            ],
            tools: (assistant?.tools ?? []).map((t) => ({ id: t.id, name: t.name })),
            handoffTools: member.handoffTools.map((t) => ({ id: t.id, name: t.name })),
            selectedHandoffToolId: member.id === selectedMemberId ? selectedToolId : null,
            estimate: estimateMember(assistant, {
              transcriberProvider,
              modelProvider,
              model: modelId,
              voiceProvider,
            }),
            isStart: index === 0,
            onDelete: () => handleDeleteMember(member.id),
            onAddHandoffTool: () => handleAddHandoffTool(member),
            onSelectHandoffTool: (toolId: string) => {
              setSelectedMemberId(member.id);
              setSelectedToolId(toolId);
              setPanel(null);
            },
          },
        };
      }),
    );
  }, [
    members,
    setNodes,
    assistantFor,
    selectedMemberId,
    selectedToolId,
    handleDeleteMember,
    handleAddHandoffTool,
  ]);

  /**
   * Edges are a view of the handoff destinations, not state of their own.
   *
   * They used to live only in React Flow, so every wire the user drew vanished
   * on reload while the node positions beside them survived. Rebuilding from the
   * persisted destinations is what makes a drawn handoff mean something.
   */
  useEffect(() => {
    const memberByName = new Map(members.map((m) => [m.memberName, m.id]));
    setEdges(
      members.flatMap((member) =>
        member.handoffTools.flatMap((tool) =>
          tool.destinations.flatMap((destination) => {
            // Only member handoffs have a node to draw to. Dynamic and cross-Squad
            // destinations are still configuration this editor must not lose, so they
            // are carried through the save untouched rather than pruned for not
            // rendering.
            if (destination.kind !== "member") return [];
            const target = memberByName.get(destination.toMemberName);
            // A destination pointing at a member that has since been removed is
            // kept in storage but has nothing to draw to.
            if (!target) return [];
            return [
              {
                id: destination.id,
                source: member.id,
                sourceHandle: tool.id,
                target,
                animated: true,
                label: destination.condition || undefined,
                markerEnd: { type: MarkerType.ArrowClosed, color: "#2dd4bf", width: 18, height: 18 },
                style: { stroke: "#2dd4bf", strokeWidth: 2 },
                interactionWidth: 24,
                labelStyle: { fill: "#d4d4d8", fontSize: 11, fontWeight: 500 },
                labelBgStyle: { fill: "#18181b", fillOpacity: 0.96 },
                labelBgPadding: [7, 4] as [number, number],
                labelBgBorderRadius: 5,
              },
            ];
          }),
        ),
      ),
    );
  }, [members, setEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<SquadMemberNodeType>[]) => {
      onNodesChange(changes);
      // Persist a drag only once it finishes, not on every animation frame.
      for (const change of changes) {
        if (change.type === "position" && !change.dragging && change.position) {
          updateMember(squadId, change.id, { position: change.position });
          setDirty(true);
        }
      }
    },
    [onNodesChange, updateMember, squadId],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      const source = members.find((m) => m.id === connection.source);
      const target = members.find((m) => m.id === connection.target);
      // Self-handoff would let a member transfer to itself, which never terminates.
      if (!source || !target || source.id === target.id) return;

      pushHistory();

      // Dragging from the "no handoff tools configured" placeholder is how a
      // member gets its first tool, so the tool is created before the
      // destination that needs somewhere to live.
      let tools = source.handoffTools;
      let toolId = connection.sourceHandle;
      if (!toolId || toolId === "default" || !tools.some((t) => t.id === toolId)) {
        const created = newHandoffTool();
        tools = [...tools, created];
        toolId = created.id;
      }

      const alreadyRouted = tools.some(
        (t) =>
          t.id === toolId &&
          t.destinations.some((d) => d.kind === "member" && d.toMemberName === target.memberName),
      );
      if (alreadyRouted) return;

      updateMember(squadId, source.id, {
        handoffTools: tools.map((t) =>
          t.id === toolId
            ? {
                ...t,
                destinations: [...t.destinations, newMemberDestination(target.memberName)],
              }
            : t,
        ),
      });
    },
    [members, pushHistory, updateMember, squadId],
  );

  /**
   * Deleting an edge deletes the destination behind it.
   *
   * React Flow would otherwise drop the edge from its own state while the
   * destination stayed in storage, and the next rebuild would put the edge
   * straight back.
   */
  const handleEdgesChange = useCallback(
    (changes: Parameters<typeof onEdgesChange>[0]) => {
      const removed = new Set(
        changes.flatMap((c) => (c.type === "remove" ? [c.id] : [])),
      );
      if (removed.size === 0) {
        onEdgesChange(changes);
        return;
      }
      pushHistory();
      for (const member of members) {
        const next = member.handoffTools.map((tool) => ({
          ...tool,
          destinations: tool.destinations.filter((d) => !removed.has(d.id)),
        }));
        const changed = next.some(
          (tool, i) => tool.destinations.length !== member.handoffTools[i].destinations.length,
        );
        if (changed) updateMember(squadId, member.id, { handoffTools: next });
      }
    },
    [members, onEdgesChange, pushHistory, updateMember, squadId],
  );

  const undo = useCallback(() => {
    setPast((p) => {
      if (p.length === 0) return p;
      const previous = p[p.length - 1];
      setFuture((f) => [{ nodes: getNodes(), edges: getEdges() }, ...f]);
      setNodes(previous.nodes);
      setEdges(previous.edges);
      return p.slice(0, -1);
    });
  }, [getNodes, getEdges, setNodes, setEdges]);

  const redo = useCallback(() => {
    setFuture((f) => {
      if (f.length === 0) return f;
      const next = f[0];
      setPast((p) => [...p, { nodes: getNodes(), edges: getEdges() }]);
      setNodes(next.nodes);
      setEdges(next.edges);
      return f.slice(1);
    });
  }, [getNodes, getEdges, setNodes, setEdges]);

  /** Lays members out in a single column or row, in member order. */
  const layout = useCallback(
    (direction: "vertical" | "horizontal") => {
      pushHistory();
      members.forEach((member, i) => {
        const position =
          direction === "vertical"
            ? { x: 300, y: 100 + i * 380 }
            : { x: 200 + i * 420, y: 160 };
        updateMember(squadId, member.id, { position });
      });
      window.setTimeout(() => fitView(FIT_VIEW_OPTIONS), 50);
    },
    [pushHistory, members, updateMember, squadId, fitView],
  );

  const selectedMember = members.find((m) => m.id === selectedMemberId) ?? null;
  const selectedTool =
    selectedMember?.handoffTools.find((t) => t.id === selectedToolId) ?? null;

  if (!squad) return <div className="flex-1 bg-neutral-950" />;

  // Assistants already in the squad can't be added twice.
  const available = assistants.filter((a) => !members.some((m) => m.assistantId === a.id));

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-950 font-sans text-white">
      <SquadTopBar
        name={squad.name}
        squadId={squad.id}
        variables={squad.variables}
        dirty={dirty}
        composerOpen={panel === "composer"}
        configOpen={panel === "config"}
        chatOpen={panel === "chat"}
        onRename={(name) => {
          renameSquad(squadId, name);
          setDirty(true);
        }}
        onVariablesChange={(next) => {
          setVariables(squadId, next);
          setDirty(true);
        }}
        onToggleComposer={() => setPanel((p) => (p === "composer" ? null : "composer"))}
        onToggleConfig={() => setPanel((p) => (p === "config" ? null : "config"))}
        onToggleChat={() => setPanel((p) => (p === "chat" ? null : "chat"))}
        onTalk={() => setPanel("chat")}
        saving={saving}
        onSave={async () => {
          const saved = await saveSquad(squadId);
          // A failed save deliberately keeps the dirty marker and the working copy: the whole
          // point of the indicator is to say the graph is not yet on the server.
          if (!saved) return;
          setBaseline(null);
          setDirty(false);
        }}
        onDiscard={() => {
          if (!baseline) return;
          replaceSquad(baseline);
          setPast([]);
          setFuture([]);
          setSelectedMemberId(null);
          setSelectedToolId(null);
          setDirty(false);
        }}
        onDelete={async () => {
          // Navigate only once the server has accepted the delete, so a rejected one leaves
          // the user on the canvas with the error rather than on a list still showing it.
          await deleteSquad(squadId);
          router.push("/squads");
        }}
      />

      {error ? (
        // A save that failed must say so. Without this the dirty dot simply stays lit and the
        // user re-clicks Save, with no way to learn the server rejected the graph.
        <div
          role="alert"
          className="flex items-start gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-sm text-red-200"
        >
          <span className="font-medium">Could not save:</span>
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, node) => {
              setSelectedMemberId(node.id);
              // Opening a different member drops the previous member's tool
              // selection, which would otherwise show a tool that is no longer
              // on screen.
              setSelectedToolId(null);
              setPanel(null);
            }}
            onPaneClick={() => {
              setSelectedMemberId(null);
              setSelectedToolId(null);
            }}
            nodesDraggable={!locked}
            nodesConnectable={!locked}
            panOnDrag={!locked && mode === "drag"}
            selectionOnDrag={!locked && mode === "selection"}
            zoomOnScroll={!locked}
            translateExtent={INFINITE_CANVAS_EXTENT}
            nodeExtent={INFINITE_CANVAS_EXTENT}
            fitView
            // Without a ceiling a lone node fills the canvas at 2x.
            fitViewOptions={FIT_VIEW_OPTIONS}
            proOptions={{ hideAttribution: true }}
            // React Flow scopes its dark tokens to `.react-flow.dark`, which it only adds
            // via colorMode. The app's `dark` class lives on <html>, so without this the
            // canvas keeps React Flow's light defaults and nodes render as white cards on
            // the dark canvas. Acalys is dark-only, so this is pinned rather than derived.
            colorMode="dark"
            connectionLineStyle={{ stroke: "#2dd4bf", strokeWidth: 2 }}
            className="bg-[#0b0d0e]"
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="#27272a" />
          </ReactFlow>

          {/* Floating controls sit above the canvas, inside its bounds. */}
          <div className="pointer-events-none absolute left-4 top-4 z-[5] w-[210px] overflow-hidden rounded-xl border border-white/10 bg-neutral-900/90 shadow-2xl backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-3">
              <span className="flex items-center gap-2 text-xs font-semibold text-white">
                <Sparkles className="h-3.5 w-3.5 text-teal-400" />
                Build squad
              </span>
              <span className="flex items-center gap-1.5 rounded-full bg-white/[0.06] px-2 py-1 text-[10px] font-medium text-zinc-400">
                <Users className="h-3 w-3" />
                {members.length}
              </span>
            </div>
            <div className="space-y-1 p-2">
              <ToolbarButton
                primary
                active={panel === "add-assistant"}
                label="Add Member"
                onClick={() => setPanel((p) => (p === "add-assistant" ? null : "add-assistant"))}
              >
                <Plus className="h-4 w-4" />
                Add Assistant
              </ToolbarButton>
              <ToolbarButton
                active={panel === "overrides"}
                label="Member Overrides"
                onClick={() => setPanel((p) => (p === "overrides" ? null : "overrides"))}
              >
                <Globe className="h-4 w-4 text-purple-400" />
                Squad Overrides
              </ToolbarButton>
              <ToolbarButton
                active={panel === "variables"}
                label="Variables"
                onClick={() => setPanel((p) => (p === "variables" ? null : "variables"))}
              >
                <Braces className="h-4 w-4 text-teal-400" />
                Variables
              </ToolbarButton>
            </div>
          </div>

          {members.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 z-[4] flex items-center justify-center p-8">
              <div className="pointer-events-auto max-w-sm rounded-2xl border border-dashed border-zinc-700 bg-neutral-900/90 p-7 text-center shadow-2xl backdrop-blur-sm">
                <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-teal-500/10 text-teal-400">
                  <Users className="h-5 w-5" />
                </span>
                <h2 className="mt-4 text-base font-semibold text-white">Build your call flow</h2>
                <p className="mt-2 text-sm leading-5 text-zinc-400">
                  Add assistants, then drag from a handoff tool to another member to route the conversation.
                </p>
                <button
                  type="button"
                  onClick={() => setPanel("add-assistant")}
                  className="mt-5 inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-teal-500 px-4 text-sm font-semibold text-neutral-950 transition-colors hover:bg-teal-400"
                >
                  <Plus className="h-4 w-4" />
                  Add first assistant
                </button>
              </div>
            </div>
          ) : null}

          <CanvasDock
            locked={locked}
            mode={mode}
            canUndo={past.length > 0}
            canRedo={future.length > 0}
            onFitView={() => fitView(FIT_VIEW_OPTIONS)}
            onToggleLock={() => setLocked((v) => !v)}
            onUndo={undo}
            onRedo={redo}
            onLayout={layout}
            onZoomOut={() => zoomOut({ duration: 200 })}
            onZoomIn={() => zoomIn({ duration: 200 })}
            onModeChange={setMode}
          />

          {panel === "add-assistant" ? (
            <AddAssistantPanel
              assistants={available}
              onAdd={(assistantId) => {
                pushHistory();
                addMember(squadId, assistantId);
                setPanel(null);
              }}
              onClose={() => setPanel(null)}
            />
          ) : null}

          {panel === "variables" ? (
            <CanvasVariablesPanel squad={squad} onClose={() => setPanel(null)} />
          ) : null}

          {panel === "overrides" ? (
            <SquadOverridesPanel
              overrides={squad.overrides}
              onChange={(updates) => {
                updateOverrides(squadId, updates);
                setDirty(true);
              }}
              onClose={() => setPanel(null)}
            />
          ) : null}

          {panel === "config" ? (
            <SquadConfigPanel squad={squad} onClose={() => setPanel(null)} />
          ) : null}

          {/* The handoff tool inspector takes precedence: selecting a tool is a
              deliberate step into the member the user already had open. */}
          {selectedMember && selectedTool ? (
            <SquadHandoffToolInspector
              tool={selectedTool}
              expanded={toolMessagesOpen}
              onToggleExpanded={() => setToolMessagesOpen((v) => !v)}
              onChange={(updates: Partial<SquadHandoffTool>) => {
                updateHandoffTool(squadId, selectedMember.id, selectedTool.id, updates);
                setDirty(true);
              }}
              onDelete={() => {
                pushHistory();
                removeHandoffTool(squadId, selectedMember.id, selectedTool.id);
                setSelectedToolId(null);
              }}
              onClose={() => setSelectedToolId(null)}
            />
          ) : null}

          {selectedMember && !selectedTool && panel === null ? (
            <SquadMemberInspector
              member={selectedMember}
              assistant={assistantFor(selectedMember.assistantId)}
              onChange={(overrides: SquadMemberOverrides) => {
                updateMember(squadId, selectedMember.id, { overrides });
                setDirty(true);
              }}
              onEditAssistant={() => {
                // A transient member is defined inline and has no saved Assistant to open,
                // so there is no id to address one with.
                if (!selectedMember.assistantId) return;
                router.push(`/assistants/${encodeURIComponent(selectedMember.assistantId)}`);
              }}
              onRemove={() => {
                handleDeleteMember(selectedMember.id);
                setSelectedMemberId(null);
              }}
              onClose={() => setSelectedMemberId(null)}
            />
          ) : null}
        </div>

        {panel === "composer" ? (
          <ComposerPanel
            subject={squad.name}
            placeholder="Make my agent more engaging"
            quickActions={false}
            overlay
            onClose={() => setPanel(null)}
          />
        ) : null}

        {panel === "chat" ? (
          <ChatPanel
            title="Chat with Squad"
            firstMessage="Thank you for calling Wellness Partners. This is Riley, your scheduling assistant. How may I help you today?"
            overlay
            onClose={() => setPanel(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

function ToolbarButton({
  label,
  primary,
  active,
  onClick,
  children,
}: {
  label: string;
  primary?: boolean;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "pointer-events-auto flex h-9 w-full cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-lg px-3 text-left text-sm font-medium transition-colors",
        primary
          ? "bg-teal-500 text-neutral-950 hover:bg-teal-400"
          : active
            ? "bg-white/10 text-white"
            : "text-zinc-300 hover:bg-white/[0.06] hover:text-white",
        primary && active && "ring-2 ring-teal-300/50 ring-offset-1 ring-offset-neutral-900",
      )}
    >
      {children}
    </button>
  );
}
