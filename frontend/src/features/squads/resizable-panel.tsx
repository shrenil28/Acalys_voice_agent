"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Drag-to-resize for the canvas side panels.
 *
 * The panels hold long forms beside a graph the user is also reading, and one fixed width
 * cannot serve both -- a prompt needs room, a node being wired needs the canvas. So the split
 * is the user's to make.
 *
 * The chosen width is remembered per panel, in this browser only. It is a per-viewer
 * convenience, not squad configuration: it never reaches the control plane, and a browser that
 * refuses storage simply opens at the default.
 */

const STORAGE_PREFIX = "acalys.panel-width.";

function readStored(key: string, fallback: number): number {
  // Private windows and blocked site data throw on access rather than returning null, so the
  // read itself has to be guarded, not just its result.
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function useResizablePanel({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
  edge,
}: {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  /** Which side the drag handle sits on: the panel's inner edge, facing the canvas. */
  edge: "left" | "right";
}) {
  const [width, setWidth] = useState(defaultWidth);
  const [dragging, setDragging] = useState(false);

  // Read after mount rather than during the first render: the server renders this markup too,
  // and a width taken from localStorage there would not exist, producing a hydration mismatch.
  useEffect(() => {
    setWidth(clamp(readStored(storageKey, defaultWidth), minWidth, maxWidth));
  }, [storageKey, defaultWidth, minWidth, maxWidth]);

  /**
   * The live width, readable from inside a drag handler.
   *
   * Mirrored through an effect rather than assigned during render: a ref written while
   * rendering is a value React may discard, and the drag would resume from a stale width.
   */
  const widthRef = useRef(width);
  useEffect(() => {
    widthRef.current = width;
  }, [width]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(true);
      const startX = event.clientX;
      const startWidth = widthRef.current;
      // A drag that crosses the form underneath would otherwise select its text as it went,
      // leaving the panel resized and half its labels highlighted.
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = "none";

      const move = (moveEvent: PointerEvent) => {
        // A panel on the right grows as the pointer moves LEFT, so the delta is signed by the
        // edge the handle sits on rather than by the drag direction alone.
        const delta = edge === "left" ? startX - moveEvent.clientX : moveEvent.clientX - startX;
        setWidth(clamp(startWidth + delta, minWidth, maxWidth));
      };

      const end = () => {
        setDragging(false);
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        try {
          window.localStorage.setItem(STORAGE_PREFIX + storageKey, String(widthRef.current));
        } catch {
          // A width that cannot be remembered is still a width that worked for this session.
        }
      };

      // Listened for on the window, not the handle: the pointer routinely leaves a 5px strip
      // mid-drag, and a handle-scoped listener would drop the gesture the moment it did.
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    },
    [edge, minWidth, maxWidth, storageKey],
  );

  const handle = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panel"
      onPointerDown={onPointerDown}
      onDoubleClick={() => setWidth(defaultWidth)}
      className={cn(
        "absolute bottom-0 top-0 z-30 w-1.5 cursor-col-resize transition-colors",
        edge === "left" ? "-left-0.5" : "-right-0.5",
        dragging ? "bg-teal-500/70" : "bg-transparent hover:bg-teal-500/40",
      )}
    />
  );

  return { width, handle };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
