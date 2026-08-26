"use client";

/**
 * Dragging a widget to a new slot on the board.
 *
 * Hand-rolled on pointer events rather than pulled from a library: the board
 * grid never reflows mid-drag, so the whole problem is "which slot is the
 * pointer over", and the answer is one `getBoundingClientRect` per slot taken
 * once at grab time. The dragged widget keeps its place in the grid while it is
 * in the air, which is what makes those rects stay true for the whole drag.
 *
 * Slots are read off the grid element's children instead of being registered by
 * each widget, so the order the hook sees is by construction the order the user
 * sees.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { columnAtX, rowAtY, targetIndexFor, type Rectish } from "./board-layout";

/** How far the pointer must travel before a press on the grip becomes a drag. */
const THRESHOLD = 4;

export type DragGhost = { x: number; y: number; width: number; height: number };

export type BoardDnd = {
  /** The slot the dragged widget came from, or null when nothing is in the air. */
  fromIndex: number | null;
  /** The slot it would land in right now. */
  overIndex: number | null;
  ghost: DragGhost | null;
  onGrab: (index: number, event: React.PointerEvent) => void;
};

type Session = {
  index: number;
  startX: number;
  startY: number;
  /** Where in the widget the pointer grabbed it, so the ghost does not jump. */
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  rects: Rectish[];
  gridRect: Rectish;
  columns: number;
  engaged: boolean;
};

export function useBoardDnd({
  gridRef,
  columns,
  onDrop,
}: {
  gridRef: React.RefObject<HTMLDivElement | null>;
  columns: number;
  onDrop: (from: number, to: number, column: number | null, row: number | null) => void;
}): BoardDnd {
  const [fromIndex, setFromIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [ghost, setGhost] = useState<DragGhost | null>(null);

  const session = useRef<Session | null>(null);
  /** Held in a ref so the teardown installed at grab time never goes stale. */
  const teardown = useRef<(() => void) | null>(null);

  const stop = useCallback(() => {
    teardown.current?.();
    teardown.current = null;
    session.current = null;
    setFromIndex(null);
    setOverIndex(null);
    setGhost(null);
  }, []);

  // A drag in flight when the board unmounts would otherwise leave its window
  // listeners and the grabbing cursor behind.
  useEffect(() => stop, [stop]);

  const onGrab = useCallback(
    (index: number, event: React.PointerEvent) => {
      // Only the primary button drags; a right-click on the grip should not.
      if (event.button !== 0) return;
      event.preventDefault();

      const slots = gridRef.current ? Array.from(gridRef.current.children) : [];
      const own = slots[index]?.getBoundingClientRect();
      const gridRect = gridRef.current?.getBoundingClientRect();
      if (!own || !gridRect) return;

      session.current = {
        index,
        startX: event.clientX,
        startY: event.clientY,
        offsetX: event.clientX - own.left,
        offsetY: event.clientY - own.top,
        width: own.width,
        height: own.height,
        rects: slots.map((el) => el.getBoundingClientRect()),
        gridRect,
        columns,
        engaged: false,
      };

      const onMove = (e: PointerEvent) => {
        const s = session.current;
        if (!s) return;

        if (!s.engaged) {
          // Below the threshold this is still a click, and a click on the grip
          // must not begin a drag the user has to cancel out of.
          if (Math.abs(e.clientX - s.startX) < THRESHOLD && Math.abs(e.clientY - s.startY) < THRESHOLD) {
            return;
          }
          s.engaged = true;
          setFromIndex(s.index);
          document.body.style.cursor = "grabbing";
          document.body.style.userSelect = "none";
        }

        setGhost({
          x: e.clientX - s.offsetX,
          y: e.clientY - s.offsetY,
          width: s.width,
          height: s.height,
        });
        const hoveredWidget = targetIndexFor(s.rects, e.clientX, e.clientY, -1);
        // Empty canvas is a real destination now; do not misleadingly light up
        // the widget's old slot when the pointer is not over any widget.
        setOverIndex(hoveredWidget === -1 ? null : hoveredWidget);
      };

      const onUp = (e: PointerEvent) => {
        const s = session.current;
        // A press that never crossed the threshold drops nothing.
        if (s?.engaged) {
          const to = targetIndexFor(s.rects, e.clientX, e.clientY, s.index);
          const columnWidth = (s.gridRect.right - s.gridRect.left) / Math.max(1, s.columns);
          // Resolve the cell from the ghost's top-left corner, not the pointer.
          // Otherwise a wide card grabbed near its right edge lands one or two
          // columns away from where its outline was shown.
          const ghostLeft = e.clientX - s.offsetX;
          const ghostTop = e.clientY - s.offsetY;
          onDrop(
            s.index,
            to,
            columnAtX(s.gridRect, ghostLeft + columnWidth / 2, s.columns),
            rowAtY(s.gridRect, ghostTop),
          );
        }
        stop();
      };

      const onKey = (e: KeyboardEvent) => {
        // Escape abandons the drag; the widget stays where it was.
        if (e.key === "Escape") stop();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", stop);
      window.addEventListener("keydown", onKey);

      teardown.current = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", stop);
        window.removeEventListener("keydown", onKey);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
    },
    [gridRef, columns, onDrop, stop],
  );

  return { fromIndex, overIndex, ghost, onGrab };
}
