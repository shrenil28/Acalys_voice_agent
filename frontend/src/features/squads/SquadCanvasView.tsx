"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { Braces, Globe, Plus, Users } from "lucide-react";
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
import { planDeletion } from "./squad-graph";
import { Toast, useToast } from "@/features/monitoring/issue-ui";
import { entryNameOf } from "@/lib/api/squads";
import {
  newHandoffTool,
  newMemberDestination,
  type AcalysSquad,
  type SquadDestination,
  type SquadHandoffTool,
  type SquadMember,
  type SquadMemberOverrides,
} from "@/types/acalys-squad";
import { squadVariableSuggestions, useVariableCatalog } from "@/features/variables/variable-catalog";
import { requiredExternalVariables, templatedStrings } from "@/features/variables/variable-catalog";
import { TestCallVariablesDialog } from "@/features/assistants/TestCallVariablesDialog";
import { ActiveCallModal } from "@/features/assistants/ActiveCallModal";
import type { WebRuntimeAdmission } from "@/lib/api/calls";

/** How a destination reads on the node, using the same words the inspector shows for it. */
function destinationLabel(destination: SquadDestination): string {
  if (destination.kind === "member") return destination.toMemberName || "Unnamed member";
  if (destination.kind === "squad") return destination.toSquadId || "Another squad";
  if (destination.kind === "transient-squad") return destination.entryMemberName || "Inline squad";
  return "Routing server";
}

const ICONS_BASE = "/assets/assistants/icons";

const nodeTypes = { squadMember: SquadMemberNode };

/**
 * Reserves screen space for the floating chrome rather than padding evenly around the
 * bounds: a flat fraction lets a new Squad's first member fit-view directly beneath the
 * "Build squad" panel, close enough that the panel's blur visibly picks up the card's
 * edge underneath it. The asymmetric padding below keeps node bounds clear of the panel
 * (top-left, ~190px tall) and the dock (bottom-center, ~65px tall) at any zoom.
 */
/** Both delete keys, so the canvas answers to whichever one the keyboard has. */
const DELETE_KEYS = ["Backspace", "Delete"];
const MULTI_SELECT_KEYS = ["Meta", "Control", "Shift"];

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
    setEntryMember,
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

  const { toast, show, dismiss } = useToast();

  /**
   * A failed save has to say so somewhere the user is looking.
   *
   * `saveSquad` clears the error as the attempt STARTS, so this fires again even when a retry
   * fails with the identical message -- otherwise a second failure would look like nothing
   * happened at all.
   */
  useEffect(() => {
    if (error) show("Could not save squad", error, "error");
  }, [error, show]);

  const squad = squads.find((s) => s.id === squadId) ?? null;
  const builtInVariables = useVariableCatalog();
  const variableSuggestions = useMemo(() => squad ? squadVariableSuggestions(squad, builtInVariables) : [], [squad, builtInVariables]);

  const [panel, setPanel] = useState<CanvasPanel | null>(null);
  const [locked, setLocked] = useState(false);
  const [mode, setMode] = useState<CanvasMode>("drag");
  const [dirty, setDirty] = useState(false);
  /** Which member's inspector is open, and which of its handoff tools within it. */
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [toolMessagesOpen, setToolMessagesOpen] = useState(true);
  const [testCallOpen, setTestCallOpen] = useState(false);
  const [activeAdmission, setActiveAdmission] = useState<WebRuntimeAdmission | null>(null);
  const [activeCallId, setActiveCallId] = useState<string | null>(null);
  const [isCallActive, setIsCallActive] = useState(false);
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

  /**
   * Which nodes React Flow currently has selected.
   *
   * A ref rather than state: the node rebuild reads it, and reading it from state would make
   * the rebuild depend on the selection and re-run on every click.
   */
  const selectionRef = useRef(new Map<string, boolean>());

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
  // Repaired rather than read raw: deleting the entry member is an ordinary edit, and the
  // canvas has to keep showing an entry point until the next save resolves it.
  const entryName = squad ? entryNameOf(squad) : "";

  /**
   * The node's own delete button removes one member and reports no edges.
   *
   * It still has to run the same plan as a canvas gesture: members are addressed by name, so
   * every OTHER member's destinations naming this one have to go with it. Calling removeMember
   * directly left those behind, and the control plane stores a destination whose target does
   * not exist -- a transfer that resolves to nothing on a live call, long after this edit.
   */
  const handleDeleteMember = useCallback(
    (memberId: string) => {
      pushHistory();
      const plan = planDeletion(members, [memberId], []);
      for (const patch of plan.toolPatches) {
        updateMember(squadId, patch.memberId, { handoffTools: patch.handoffTools });
      }
      for (const id of plan.removedMemberIds) removeMember(squadId, id);
      if (selectedMemberId === memberId) {
        setSelectedMemberId(null);
        setSelectedToolId(null);
      }
    },
    [members, pushHistory, removeMember, updateMember, squadId, selectedMemberId],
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
      members.map((member) => {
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
          /**
           * React Flow owns the selection; this only takes it away where it must.
           *
           * Deriving it from `selectedMemberId` alone collapsed every multi-selection: nodes
           * are rebuilt whenever `members` changes, which a drag does on every drop, so
           * box-selecting three members and moving them left one selected behind them.
           *
           * The one case that still overrides React Flow is a handoff tool being open -- the
           * member id is needed to resolve that tool, but the whole Assistant node must not
           * look selected while an inspector is showing one of its tools.
           */
          selected:
            member.id === selectedMemberId && selectedToolId !== null
              ? false
              : (selectionRef.current.get(member.id) ?? member.id === selectedMemberId),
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
            handoffTools: member.handoffTools.map((t) => ({
              id: t.id,
              name: t.name,
              destinations: t.destinations.map((d) => ({
                id: d.id,
                label: destinationLabel(d),
                // The routing signal, not decoration: with several destinations on one tool
                // this text is what the model is given to choose between them.
                description: d.condition.trim() || d.message.trim(),
              })),
            })),
            selectedHandoffToolId: member.id === selectedMemberId ? selectedToolId : null,
            estimate: estimateMember(assistant, {
              transcriberProvider,
              modelProvider,
              model: modelId,
              voiceProvider,
            }),
            // The Squad names its entry member. Reading `index === 0` made the entry point a
            // property of array order, so reordering the canvas silently moved where a call began.
            isStart: member.memberName === entryName,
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
    entryName,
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
                // Not `animated`: that renders a dashed, marching path, which reads as a
                // connection still being made. A stored handoff is settled, so it is drawn as
                // one continuous line.
                animated: false,
                label: destination.condition || undefined,
                markerEnd: { type: MarkerType.ArrowClosed, color: "#2f8f7f", width: 14, height: 14 },
                style: { stroke: "#2f8f7f", strokeWidth: 1.5 },
                interactionWidth: 24,
                labelStyle: { fill: "#a1a1aa", fontSize: 10, fontWeight: 400 },
                labelBgStyle: { fill: "#1B1B1E", fillOpacity: 1 },
                labelBgPadding: [8, 4] as [number, number],
                labelBgBorderRadius: 4,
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
      for (const change of changes) {
        if (change.type === "select") selectionRef.current.set(change.id, change.selected);
        if (change.type === "remove") selectionRef.current.delete(change.id);
      }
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

      /**
       * Which tool the wire belongs to, resolved BEFORE anything is created.
       *
       * Dragging from the "no handoff tools configured" placeholder is how a member gets its
       * first tool. That placeholder only renders while the member has none, so reaching this
       * with `default` and an existing tool means the handle is stale -- the first of two
       * drags landing after the node re-rendered. Creating a tool for it would leave a member
       * holding two identical handoff functions the model cannot tell apart.
       */
      const existing = source.handoffTools.find((t) => t.id === connection.sourceHandle);
      const tool = existing ?? source.handoffTools[0] ?? null;

      // A destination is how this tool reaches that member. A second one to the same member
      // is unreachable: the model picks by member name, so the duplicate can never be chosen.
      if (tool?.destinations.some((d) => d.kind === "member" && d.toMemberName === target.memberName)) {
        return;
      }

      // Pushed only once the connection is known to change something. A no-op that still
      // recorded history made Undo look broken -- one press appearing to do nothing.
      pushHistory();

      const destination = newMemberDestination(target.memberName);
      updateMember(squadId, source.id, {
        handoffTools: tool
          ? source.handoffTools.map((t) =>
              t.id === tool.id ? { ...t, destinations: [...t.destinations, destination] } : t,
            )
          : [...source.handoffTools, { ...newHandoffTool(), destinations: [destination] }],
      });
    },
    [members, pushHistory, updateMember, squadId],
  );

  /**
   * One delete operation, however many elements it covers.
   *
   * React Flow reports removals as node changes and edge changes separately, so handling them
   * in the two change handlers meant a box-selected delete pushed several history entries and
   * took several presses of Undo to reverse. `onDelete` fires ONCE for the whole gesture --
   * keyboard, selection or single element -- which is the unit a user thinks in.
   *
   * The store is the source of truth either way: React Flow drops the elements from its own
   * state, and without the writes below the next rebuild would put every one of them straight
   * back from `members`.
   */
  const handleDelete = useCallback(
    ({ nodes: removedNodes, edges: removedEdges }: { nodes: SquadMemberNodeType[]; edges: Edge[] }) => {
      if (removedNodes.length === 0 && removedEdges.length === 0) return;
      pushHistory();

      const plan = planDeletion(
        members,
        removedNodes.map((node) => node.id),
        // An edge id IS a destination id: the canvas draws one edge per destination.
        removedEdges.map((edge) => edge.id),
      );

      for (const patch of plan.toolPatches) {
        updateMember(squadId, patch.memberId, { handoffTools: patch.handoffTools });
      }
      for (const id of plan.removedMemberIds) removeMember(squadId, id);

      // An inspector left open on a deleted member would keep editing something that is gone.
      if (selectedMemberId && plan.removedMemberIds.includes(selectedMemberId)) {
        setSelectedMemberId(null);
        setSelectedToolId(null);
      }
    },
    [members, pushHistory, removeMember, updateMember, squadId, selectedMemberId],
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

  const requiredTestVariables = useMemo(
    () => squad ? requiredExternalVariables(templatedStrings(squad), variableSuggestions) : [],
    [squad, variableSuggestions],
  );
  const entryMember = members.find((member) => member.memberName === entryName) ?? members[0];
  const testCallAssistant = entryMember ? assistantFor(entryMember.assistantId) ?? { name: entryMember.memberName } : { name: squad?.name ?? "Squad" };

  if (!squad) return <div className="flex-1 bg-zinc-950" />;

  // Assistants already in the squad can't be added twice.
  const available = assistants.filter((a) => !members.some((m) => m.assistantId === a.id));

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-zinc-950 font-sans text-white">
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
        onTalk={() => {
          void (async () => {
            if (dirty) {
              const saved = await saveSquad(squadId);
              if (!saved) return;
              setBaseline(null);
              setDirty(false);
            }
            setTestCallOpen(true);
          })();
        }}
        saving={saving}
        onSave={async () => {
          const saved = await saveSquad(squadId);
          // A failed save deliberately keeps the dirty marker and the working copy: the whole
          // point of the indicator is to say the graph is not yet on the server. The failure
          // itself is reported by the effect watching `error`.
          if (!saved) return;
          setBaseline(null);
          setDirty(false);
          show("Squad saved", "Your squad has been successfully saved.");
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

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={handleNodesChange}
            onEdgesChange={onEdgesChange}
            onDelete={handleDelete}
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
            // React Flow listens for Backspace alone. Delete is the key most people reach for,
            // and a canvas that ignores it reads as one where nothing can be removed.
            deleteKeyCode={locked ? null : DELETE_KEYS}
            // Shift added to the platform modifiers: it is the click-to-add-to-selection key
            // everywhere else, and box-select already exists on its own toolbar mode.
            multiSelectionKeyCode={MULTI_SELECT_KEYS}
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
            connectionLineStyle={{ stroke: "#2dd4bf", strokeWidth: 1.5 }}
            className="bg-[#0A0A0B]"
          >
            {/* A texture, not a grid. The previous dots were bright enough to read as content,
                so every node had to out-shout the surface it sat on. */}
            <Background variant={BackgroundVariant.Dots} gap={26} size={1} color="#1E1E22" />
          </ReactFlow>

          {/* Floating controls sit above the canvas, inside its bounds. */}
          <div className="pointer-events-none absolute left-4 top-4 z-[5] w-[210px] overflow-hidden rounded-xl border border-[#242427] bg-[#141416]/95 shadow-[0_20px_50px_-12px_rgba(0,0,0,0.7)] backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-[#242427] px-3.5 py-2.5">
              <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-zinc-500">
                Squad
              </span>
              <span className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums text-zinc-500">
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
                <Globe className="h-4 w-4 text-zinc-500" />
                Squad Overrides
              </ToolbarButton>
              <ToolbarButton
                active={panel === "variables"}
                label="Variables"
                onClick={() => setPanel((p) => (p === "variables" ? null : "variables"))}
              >
                <Braces className="h-4 w-4 text-zinc-500" />
                Variables
              </ToolbarButton>
            </div>
          </div>

          {members.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 z-[4] flex items-center justify-center p-8">
              <div className="pointer-events-auto max-w-sm rounded-2xl border border-[#242427] bg-[#141416]/95 p-8 text-center shadow-[0_24px_60px_-12px_rgba(0,0,0,0.8)] backdrop-blur-sm">
                <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-lg border border-[#2A2A2E] bg-[#1B1B1E] text-zinc-400">
                  <Users className="h-4 w-4" />
                </span>
                <h2 className="mt-4 text-[15px] font-medium tracking-[-0.01em] text-zinc-100">
                  Build your call flow
                </h2>
                <p className="mt-2 text-[13px] leading-5 text-zinc-500">
                  Add assistants, then drag from a handoff tool to another member to route the conversation.
                </p>
                <button
                  type="button"
                  onClick={() => setPanel("add-assistant")}
                  className="mt-6 inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-teal-500 px-4 text-[13px] font-medium text-[#0A0A0B] transition-colors hover:bg-teal-400"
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
              variableSuggestions={variableSuggestions}
              fromMemberName={selectedMember.memberName}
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
              variableSuggestions={variableSuggestions}
              assistant={assistantFor(selectedMember.assistantId)}
              isEntry={selectedMember.memberName === entryName}
              onChange={(overrides: SquadMemberOverrides) => {
                updateMember(squadId, selectedMember.id, { overrides });
                setDirty(true);
              }}
              onSetAsEntry={() => {
                pushHistory();
                setEntryMember(squadId, selectedMember.memberName);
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

      {testCallOpen ? (
        <TestCallVariablesDialog
          target={{ squadId }}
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
        assistant={testCallAssistant}
        admission={activeAdmission}
        callId={activeCallId}
        onClose={() => {
          setIsCallActive(false);
          setActiveAdmission(null);
          setActiveCallId(null);
        }}
      />

      <Toast toast={toast} onDismiss={dismiss} />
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
        // One filled control on the whole canvas, and it is the way in. Everything else is a
        // quiet row, so the eye has exactly one place to start.
        primary
          ? "bg-teal-500 text-[#0A0A0B] hover:bg-teal-400"
          : active
            ? "bg-white/[0.07] text-zinc-100"
            : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100",
      )}
    >
      {children}
    </button>
  );
}
