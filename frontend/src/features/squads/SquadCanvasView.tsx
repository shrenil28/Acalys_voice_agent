"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Background,
  BackgroundVariant,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Braces, Globe, Plus } from "lucide-react";
import { useSquads } from "@/features/squads/use-squads";
import { ChatPanel, ComposerPanel } from "../assistants/AssistantHeaderPanels";
import { SquadTopBar } from "./SquadTopBar";
import { CanvasDock, type CanvasMode } from "./CanvasDock";
import {
  AddAssistantPanel,
  CanvasVariablesPanel,
  SquadConfigPanel,
  SquadOverridesPanel,
} from "./SquadCanvasPanels";
import { SquadMemberNode, type SquadMemberNodeType } from "./nodes/SquadMemberNode";
import type { SquadMember } from "@/types/acalys-squad";

const nodeTypes = { squadMember: SquadMemberNode };

const FIT_VIEW_OPTIONS = { padding: 0.25, maxZoom: 1, duration: 300 };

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
    assistantOptions,
    renameSquad,
    deleteSquad,
    addMember,
    removeMember,
    updateMember,
    updateOverrides,
    setVariables,
  } = useSquads();

  const squad = squads.find((s) => s.id === squadId) ?? null;

  const [panel, setPanel] = useState<CanvasPanel | null>(null);
  const [locked, setLocked] = useState(false);
  const [mode, setMode] = useState<CanvasMode>("drag");
  const [dirty, setDirty] = useState(false);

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
        handoffTools: [
          ...member.handoffTools,
          { id: crypto.randomUUID(), name: "handoff_to_assistant", destinations: [] },
        ],
      });
    },
    [pushHistory, updateMember, squadId],
  );

  // Members are the source of truth; nodes are rebuilt whenever they change.
  useEffect(() => {
    setNodes(
      members.map((member, index) => ({
        id: member.id,
        type: "squadMember" as const,
        position: member.position,
        data: {
          name: member.assistantName,
          description: member.description,
          handoffTools: member.handoffTools.map((t) => ({ id: t.id, name: t.name })),
          isStart: index === 0,
          onDelete: () => handleDeleteMember(member.id),
          onAddHandoffTool: () => handleAddHandoffTool(member),
        },
      })),
    );
  }, [members, setNodes, handleDeleteMember, handleAddHandoffTool]);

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
      pushHistory();
      setEdges((eds) =>
        addEdge(
          { ...connection, animated: true, style: { stroke: "#2dd4bf", strokeWidth: 2 } },
          eds,
        ),
      );
    },
    [pushHistory, setEdges],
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

  if (!squad) return <div className="flex-1 bg-neutral-950" />;

  // Assistants already in the squad can't be added twice.
  const available = assistantOptions.filter(
    (a) => !members.some((m) => m.assistantId === a.id),
  );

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
        onSave={() => setDirty(false)}
        onDelete={() => {
          deleteSquad(squadId);
          router.push("/squads");
        }}
      />

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={handleNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            nodesDraggable={!locked}
            nodesConnectable={!locked}
            panOnDrag={!locked && mode === "drag"}
            selectionOnDrag={!locked && mode === "selection"}
            zoomOnScroll={!locked}
            fitView
            // Without a ceiling a lone node fills the canvas at 2x.
            fitViewOptions={FIT_VIEW_OPTIONS}
            proOptions={{ hideAttribution: true }}
            // React Flow scopes its dark tokens to `.react-flow.dark`, which it only adds
            // via colorMode. The app's `dark` class lives on <html>, so without this the
            // canvas keeps React Flow's light defaults and nodes render as white cards on
            // the dark canvas. Acalys is dark-only, so this is pinned rather than derived.
            colorMode="dark"
            className="bg-neutral-950"
          >
            <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#27272a" />
          </ReactFlow>

          {/* Floating controls sit above the canvas, inside its bounds. */}
          <div className="pointer-events-none absolute left-0 top-0 z-[5] m-[15px] flex flex-col gap-2">
            <ToolbarButton
              primary
              label="Add Member"
              onClick={() => setPanel((p) => (p === "add-assistant" ? null : "add-assistant"))}
            >
              <Plus className="h-[18px] w-[18px]" />
              Add Assistant
            </ToolbarButton>
            <ToolbarButton
              label="Member Overrides"
              onClick={() => setPanel((p) => (p === "overrides" ? null : "overrides"))}
            >
              <Globe className="h-[18px] w-[18px] text-purple-500" />
              Squad Overrides
            </ToolbarButton>
            <ToolbarButton
              label="Variables"
              onClick={() => setPanel((p) => (p === "variables" ? null : "variables"))}
            >
              <Braces className="h-[18px] w-[18px] text-teal-500" />
              Variables
            </ToolbarButton>
          </div>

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
  onClick,
  children,
}: {
  label: string;
  primary?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      onClick={onClick}
      className={
        primary
          ? "pointer-events-auto flex h-10 w-full cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md border border-gray-600 bg-teal-500 p-2 text-sm font-bold text-white shadow-sm transition-shadow hover:shadow-[0_4px_6px_-1px_rgba(55,170,157,0.3)]"
          : "pointer-events-auto flex h-10 w-full cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md border border-gray-600 bg-neutral-900 p-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
      }
    >
      {children}
    </button>
  );
}
