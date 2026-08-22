"use client";

import {
  Crosshair,
  Hand,
  Lock,
  MousePointer2,
  MoveHorizontal,
  MoveVertical,
  Redo2,
  Undo2,
  Unlock,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type CanvasMode = "selection" | "drag";

type CanvasDockProps = {
  locked: boolean;
  mode: CanvasMode;
  canUndo: boolean;
  canRedo: boolean;
  onFitView: () => void;
  onToggleLock: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onLayout: (direction: "vertical" | "horizontal") => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onModeChange: (mode: CanvasMode) => void;
};

export function CanvasDock({
  locked,
  mode,
  canUndo,
  canRedo,
  onFitView,
  onToggleLock,
  onUndo,
  onRedo,
  onLayout,
  onZoomOut,
  onZoomIn,
  onModeChange,
}: CanvasDockProps) {
  return (
    <div className="absolute bottom-0 left-1/2 z-[5] m-[15px] flex -translate-x-1/2 items-center">
      <div className="flex items-center gap-1 rounded-2xl border border-gray-700 bg-neutral-900/90 p-1 shadow-2xl backdrop-blur-sm">
        <DockButton label="Fit to View" onClick={onFitView}>
          <Crosshair className="h-[22px] w-[22px]" />
        </DockButton>
        <DockButton label={locked ? "Unlock" : "Lock"} active={locked} onClick={onToggleLock}>
          {locked ? <Lock className="h-[22px] w-[22px]" /> : <Unlock className="h-[22px] w-[22px]" />}
        </DockButton>

        <Divider />

        <DockButton label="Undo (Cmd+Z)" disabled={!canUndo} onClick={onUndo}>
          <Undo2 className="h-[22px] w-[22px]" />
        </DockButton>
        <DockButton label="Redo (Cmd+Shift+Z)" disabled={!canRedo} onClick={onRedo}>
          <Redo2 className="h-[22px] w-[22px]" />
        </DockButton>

        <Divider />

        <DockButton label="Vertical Layout" onClick={() => onLayout("vertical")}>
          <MoveVertical className="h-[22px] w-[22px]" />
        </DockButton>
        <DockButton label="Horizontal Layout" onClick={() => onLayout("horizontal")}>
          <MoveHorizontal className="h-[22px] w-[22px]" />
        </DockButton>

        <Divider />

        <DockButton label="Zoom Out" onClick={onZoomOut}>
          <ZoomOut className="h-[22px] w-[22px]" />
        </DockButton>
        <DockButton label="Zoom In" onClick={onZoomIn}>
          <ZoomIn className="h-[22px] w-[22px]" />
        </DockButton>

        <Divider />

        <div className="relative flex items-center rounded-xl bg-white/10">
          {/* Sliding thumb behind the active half. */}
          <span
            className={cn(
              "absolute left-0 h-9 w-1/2 rounded-xl bg-white/10 transition-transform",
              mode === "drag" && "translate-x-full",
            )}
          />
          <ModeButton
            label="Selection Mode"
            active={mode === "selection"}
            onClick={() => onModeChange("selection")}
          >
            <MousePointer2 className="h-[18px] w-[18px]" />
          </ModeButton>
          <ModeButton label="Drag Mode" active={mode === "drag"} onClick={() => onModeChange("drag")}>
            <Hand className="h-[18px] w-[18px]" />
          </ModeButton>
        </div>
      </div>
    </div>
  );
}

function Divider() {
  return <span className="mx-1 h-8 w-px bg-white/10" />;
}

function DockButton({
  label,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-white/10 hover:text-gray-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
        active ? "text-teal-400" : "text-gray-400",
      )}
    >
      {children}
    </button>
  );
}

function ModeButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "relative z-10 flex h-9 w-14 cursor-pointer items-center justify-center rounded-lg transition-colors",
        active ? "text-gray-100" : "text-gray-400 hover:text-gray-100",
      )}
    >
      {children}
    </button>
  );
}
