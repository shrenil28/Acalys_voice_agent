/**
 * Geometry for the board canvas.
 *
 * Everything here is a pure function over numbers, deliberately: the widget
 * measures the DOM and then asks these for the answer, which keeps the drag and
 * resize handlers free of arithmetic and lets the rules be tested without a
 * layout engine.
 */

import { emptyInsight, type Board, type Insight } from "@/types/acalys-board";

export const MIN_HEIGHT = 220;
export const MAX_HEIGHT = 720;
export const DEFAULT_HEIGHT = 300;
/** The widest the grid ever gets, at the 2xl breakpoint. */
export const MAX_SPAN = 3;
/** `gap-4` on the grid, in px. Used to convert a drag into whole columns. */
export const GRID_GAP = 16;
/** Small vertical unit used by the free-position board grid. */
export const GRID_ROW_UNIT = 10;
/** Nearby card edges magnetically align within this many vertical units. */
export const ROW_SNAP_DISTANCE = 4;

export type Rectish = { left: number; top: number; right: number; bottom: number };

export function clampHeight(height: number): number {
  if (!Number.isFinite(height)) return DEFAULT_HEIGHT;
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(height)));
}

/**
 * A span is only meaningful against the columns currently on screen -- a
 * 3-column widget on a 2-column viewport would run off the right edge, so it is
 * narrowed for as long as the window is small rather than being rewritten.
 */
export function clampSpan(span: number, columns: number): number {
  const ceiling = Math.min(MAX_SPAN, Math.max(1, columns));
  if (!Number.isFinite(span)) return 1;
  return Math.min(ceiling, Math.max(1, Math.round(span)));
}

/** Keeps a widget's left edge inside the grid after span or viewport changes. */
export function clampColumn(column: number, span: number, columns: number): number {
  const safeColumns = Math.max(1, columns);
  const safeSpan = clampSpan(span, safeColumns);
  if (!Number.isFinite(column)) return 0;
  return Math.min(safeColumns - safeSpan, Math.max(0, Math.round(column)));
}

/** Column under a pointer, or null when the pointer is outside the grid. */
export function columnAtX(
  grid: Pick<Rectish, "left" | "right">,
  x: number,
  columns: number,
): number | null {
  if (columns < 1 || x < grid.left || x > grid.right || grid.right <= grid.left) return null;
  return Math.min(columns - 1, Math.floor(((x - grid.left) / (grid.right - grid.left)) * columns));
}

export function rowAtY(grid: Pick<Rectish, "top" | "bottom">, y: number): number | null {
  if (y < grid.top || y > grid.bottom) return null;
  return Math.max(0, Math.floor((y - grid.top) / GRID_ROW_UNIT));
}

export type WidgetPlacement = { column: number; row: number; rowSpan: number; span: number };

/**
 * Places widgets in a real two-dimensional grid. Explicit drops are honored;
 * automatic/legacy widgets take the earliest free rectangle without overlap.
 */
export function layoutInsights(
  insights: Pick<Insight, "id" | "column" | "row" | "span" | "height">[],
  columns: number,
): Map<string, WidgetPlacement> {
  const occupied = new Set<string>();
  const result = new Map<string, WidgetPlacement>();

  for (const insight of insights) {
    const span = clampSpan(insight.span, columns);
    const rowSpan = Math.max(1, Math.ceil((clampHeight(insight.height) + GRID_GAP) / GRID_ROW_UNIT));
    const preferredColumn = clampColumn(insight.column, span, columns);
    let row = typeof insight.row === "number" ? Math.max(0, Math.round(insight.row)) : 0;
    let column = preferredColumn;

    // A pointer drop is intentionally precise, but almost-aligned cards look
    // accidental. Snap to an existing top edge within 40px before checking for
    // collisions; cards in different columns can then share the exact row.
    if (typeof insight.row === "number") {
      const neighbor = Array.from(result.values()).find(
        (placement) => Math.abs(placement.row - row) <= ROW_SNAP_DISTANCE,
      );
      if (neighbor) row = neighbor.row;
    }

    const fits = (candidateColumn: number, candidateRow: number) => {
      for (let x = candidateColumn; x < candidateColumn + span; x++) {
        for (let y = candidateRow; y < candidateRow + rowSpan; y++) {
          if (occupied.has(`${x}:${y}`)) return false;
        }
      }
      return true;
    };

    if (!fits(column, row)) {
      search: for (let candidateRow = row; ; candidateRow++) {
        for (let candidateColumn = 0; candidateColumn <= columns - span; candidateColumn++) {
          if (fits(candidateColumn, candidateRow)) {
            row = candidateRow;
            column = candidateColumn;
            break search;
          }
        }
      }
    }

    for (let x = column; x < column + span; x++) {
      for (let y = row; y < row + rowSpan; y++) occupied.add(`${x}:${y}`);
    }
    result.set(insight.id, { column, row, rowSpan, span });
  }

  return result;
}

/** The distance from one column's left edge to the next one's. */
export function columnUnit(gridWidth: number, columns: number, gap = GRID_GAP): number {
  if (columns <= 1) return gridWidth;
  return (gridWidth - gap * (columns - 1)) / columns + gap;
}

/** Horizontal drag distance, in whole columns, added to the span it started at. */
export function spanFromDrag(startSpan: number, dx: number, unit: number, columns: number): number {
  if (!(unit > 0)) return clampSpan(startSpan, columns);
  return clampSpan(startSpan + Math.round(dx / unit), columns);
}

/** Removes the item at `from` and re-inserts it at `to`, leaving no hole. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to) return list;
  if (from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/**
 * The slot the pointer is over. A drop outside every slot returns `fallback`
 * -- the index the drag started from -- so releasing in the gutter puts the
 * widget back rather than flinging it to an arbitrary end of the board.
 */
export function targetIndexFor(rects: Rectish[], x: number, y: number, fallback: number): number {
  const hit = rects.findIndex((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  return hit === -1 ? fallback : hit;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Repairs what came out of localStorage.
 *
 * Boards saved before widgets had a size carry neither `span` nor `height`, and
 * a widget rendered with `height: undefined` collapses to nothing. Anything
 * that is not a board at all is dropped instead of being handed to the view.
 */
export function normalizeBoards(raw: unknown): Board[] {
  if (!Array.isArray(raw)) return [];

  const template = emptyInsight();

  return raw.flatMap((board): Board[] => {
    if (!isRecord(board) || typeof board.id !== "string" || typeof board.name !== "string") {
      return [];
    }

    const insights = Array.isArray(board.insights)
      ? board.insights.flatMap((insight): Insight[] => {
          if (!isRecord(insight) || typeof insight.id !== "string") return [];
          const span = typeof insight.span === "number" ? insight.span : 1;
          const column = typeof insight.column === "number" ? insight.column : 0;
          const height = typeof insight.height === "number" ? insight.height : DEFAULT_HEIGHT;
          return [
            {
              ...template,
              ...(insight as unknown as Insight),
              span: clampSpan(span, MAX_SPAN),
              column: clampColumn(column, span, MAX_SPAN),
              height: clampHeight(height),
            },
          ];
        })
      : [];

    return [{ ...(board as unknown as Board), insights }];
  });
}
