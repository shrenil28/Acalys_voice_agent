import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_HEIGHT,
  MIN_HEIGHT,
  clampColumn,
  clampHeight,
  clampSpan,
  columnUnit,
  columnAtX,
  layoutInsights,
  rowAtY,
  moveItem,
  normalizeBoards,
  spanFromDrag,
  targetIndexFor,
} from "@/features/boards/board-layout";
import { InsightWidget } from "@/features/boards/InsightWidget";
import type { BoardDnd } from "@/features/boards/use-board-dnd";
import { copyOfInsight, emptyInsight, newBoard, type Board } from "@/types/acalys-board";

/** A board with nothing in the air, which is every state but a live drag. */
const idleDnd: BoardDnd = { fromIndex: null, overIndex: null, ghost: null, onGrab: () => {} };

/**
 * The board canvas: reorder by dragging, resize from the corner, and the widget
 * menu behind the three dots.
 *
 * The geometry lives in `board-layout.ts` as pure functions precisely so it can
 * be asserted here -- jsdom gives every element a zero-sized rect, so a test
 * that dragged a real widget would be measuring nothing and passing anyway.
 */

describe("board layout geometry", () => {
  it("moves an item to the dropped index, closing the gap it left behind", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
  });

  it("leaves the list alone when either index is off the end", () => {
    // A drop that lands nowhere must not silently drop or duplicate a widget.
    expect(moveItem(["a", "b"], -1, 1)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 0, 5)).toEqual(["a", "b"]);
  });

  it("clamps a span to the columns the viewport actually has", () => {
    // A 3-wide widget on a 2-column screen would overflow the grid.
    expect(clampSpan(3, 2)).toBe(2);
    expect(clampSpan(3, 3)).toBe(3);
    expect(clampSpan(0, 3)).toBe(1);
    expect(clampSpan(2, 1)).toBe(1);
  });

  it("allows an insight to occupy an empty column while keeping its full span in bounds", () => {
    expect(clampColumn(1, 1, 3)).toBe(1);
    expect(clampColumn(2, 2, 3)).toBe(1);
    expect(clampColumn(2, 1, 1)).toBe(0);
    expect(columnAtX({ left: 0, right: 900 }, 450, 3)).toBe(1);
    expect(columnAtX({ left: 0, right: 900 }, 950, 3)).toBeNull();
    expect(rowAtY({ top: 100, bottom: 900 }, 350)).toBe(25);
  });

  it("packs automatic widgets around explicit two-dimensional placements", () => {
    const wide = { ...emptyInsight(), id: "wide", span: 2, column: 1, row: 0, height: 300 };
    const free = { ...emptyInsight(), id: "free", span: 1, column: 0, row: 0, height: 300 };
    const next = { ...emptyInsight(), id: "next", span: 1, column: 0, row: undefined, height: 300 };
    const layout = layoutInsights([wide, free, next], 3);

    expect(layout.get("wide")).toMatchObject({ column: 1, row: 0, span: 2 });
    expect(layout.get("free")).toMatchObject({ column: 0, row: 0, span: 1 });
    expect(layout.get("next")?.row).toBeGreaterThan(0);
  });

  it("moves conflicting explicit widgets to the first complete free rectangle", () => {
    const first = { ...emptyInsight(), id: "first", span: 2, column: 0, row: 0, height: 300 };
    const overlapping = { ...emptyInsight(), id: "overlap", span: 2, column: 1, row: 0, height: 300 };
    const layout = layoutInsights([first, overlapping], 3);

    expect(layout.get("first")).toMatchObject({ column: 0, row: 0 });
    expect(layout.get("overlap")?.row).toBeGreaterThan(0);
  });

  it("reflows safely when a stored desktop layout is viewed in one column", () => {
    const left = { ...emptyInsight(), id: "left", column: 0, row: 0, height: 300 };
    const right = { ...emptyInsight(), id: "right", column: 2, row: 0, height: 300 };
    const layout = layoutInsights([left, right], 1);

    expect(layout.get("left")).toMatchObject({ column: 0, row: 0, span: 1 });
    expect(layout.get("right")).toMatchObject({ column: 0, span: 1 });
    expect(layout.get("right")?.row).toBeGreaterThan(0);
  });

  it("reserves a taller widget's full area before packing the next widget", () => {
    const tall = { ...emptyInsight(), id: "tall", column: 0, row: 0, height: 700 };
    const next = { ...emptyInsight(), id: "next", column: 0, row: undefined, height: 220 };
    const layout = layoutInsights([tall, next], 1);

    const tallPlacement = layout.get("tall");
    expect(layout.get("next")?.row).toBeGreaterThanOrEqual(
      (tallPlacement?.row ?? 0) + (tallPlacement?.rowSpan ?? 0),
    );
  });

  it("magnetically aligns nearby cards to the same top edge", () => {
    const left = { ...emptyInsight(), id: "left", column: 0, row: 40, height: 300 };
    const right = { ...emptyInsight(), id: "right", column: 1, row: 43, height: 300 };
    const layout = layoutInsights([left, right], 3);

    expect(layout.get("left")?.row).toBe(40);
    expect(layout.get("right")?.row).toBe(40);
  });

  it("keeps clearly separated rows separate", () => {
    const top = { ...emptyInsight(), id: "top", column: 0, row: 10, height: 220 };
    const lower = { ...emptyInsight(), id: "lower", column: 1, row: 20, height: 220 };
    const layout = layoutInsights([top, lower], 3);

    expect(layout.get("top")?.row).toBe(10);
    expect(layout.get("lower")?.row).toBe(20);
  });

  it("clamps height to the resize bounds", () => {
    expect(clampHeight(10)).toBe(MIN_HEIGHT);
    expect(clampHeight(9000)).toBe(MAX_HEIGHT);
    expect(clampHeight(400)).toBe(400);
  });

  it("measures one column plus its gap, so a drag of that distance is exactly one column", () => {
    // 3 columns in 1000px with two 16px gaps: each column is 322.67px, and the
    // next column starts a gap later.
    expect(columnUnit(1000, 3, 16)).toBeCloseTo(338.67, 1);
    expect(columnUnit(500, 1, 16)).toBe(500);
  });

  it("turns a horizontal drag into whole columns and never past the grid edge", () => {
    const unit = 300;
    expect(spanFromDrag(1, 0, unit, 3)).toBe(1);
    expect(spanFromDrag(1, 300, unit, 3)).toBe(2);
    expect(spanFromDrag(1, 160, unit, 3)).toBe(2); // past halfway rounds up
    expect(spanFromDrag(1, 140, unit, 3)).toBe(1);
    expect(spanFromDrag(2, -300, unit, 3)).toBe(1);
    expect(spanFromDrag(1, 9000, unit, 2)).toBe(2); // clamped to the column count
    expect(spanFromDrag(1, -9000, unit, 3)).toBe(1);
  });

  it("has no column unit to divide by when the grid has not been measured", () => {
    // Guards the div-by-zero that would make span NaN and blank the board.
    expect(spanFromDrag(2, 50, 0, 3)).toBe(2);
  });

  it("finds the slot under the pointer, and keeps the widget put when there is none", () => {
    const rects = [
      { left: 0, top: 0, right: 100, bottom: 100 },
      { left: 100, top: 0, right: 200, bottom: 100 },
    ];
    expect(targetIndexFor(rects, 150, 50, 0)).toBe(1);
    expect(targetIndexFor(rects, 50, 50, 1)).toBe(0);
    // Dropped in the gutter: fall back to where it started rather than guessing.
    expect(targetIndexFor(rects, 400, 400, 1)).toBe(1);
  });
});

describe("stored board migration", () => {
  it("gives widgets saved before the canvas a size, instead of rendering them zero-high", () => {
    const legacy = [
      {
        ...newBoard("Board"),
        insights: [{ ...emptyInsight(), span: undefined, height: undefined }],
      },
    ] as unknown as Board[];

    const [board] = normalizeBoards(legacy);
    expect(board.insights[0].span).toBe(1);
    expect(board.insights[0].height).toBe(300);
  });

  it("keeps a size that was already stored, and repairs a corrupt one", () => {
    const stored = [
      {
        ...newBoard("Board"),
        insights: [
          { ...emptyInsight(), span: 2, height: 480 },
          { ...emptyInsight(), span: 99, height: -5 },
        ],
      },
    ] as unknown as Board[];

    const [board] = normalizeBoards(stored);
    expect(board.insights[0]).toMatchObject({ span: 2, column: 0, height: 480 });
    expect(board.insights[1]).toMatchObject({ span: 3, height: MIN_HEIGHT });
  });

  it("survives a stored value that is not a board list at all", () => {
    expect(normalizeBoards(null)).toEqual([]);
    expect(normalizeBoards({ nope: true })).toEqual([]);
    expect(normalizeBoards([{ id: "x" }])).toEqual([]);
  });
});

describe("cloning a widget", () => {
  it("gives the copy its own id at every level, so edits cannot reach the original", () => {
    const original = emptyInsight();
    original.queries[0].filters.push({
      id: "filter-1",
      field: "assistant",
      operator: "equals",
      value: "",
    });

    const copy = copyOfInsight(original);

    expect(copy.id).not.toBe(original.id);
    expect(copy.queries[0].id).not.toBe(original.queries[0].id);
    expect(copy.queries[0].filters[0].id).not.toBe(original.queries[0].filters[0].id);
    // Shared arrays would let a push on the copy mutate the original.
    expect(copy.queries).not.toBe(original.queries);
    expect(copy.groupBy).not.toBe(original.groupBy);
  });

  it("names the copy the way the board labels it", () => {
    expect(copyOfInsight({ ...emptyInsight(), name: "New Insight" }).name).toBe("New Insight Copy");
  });
});

/** A fresh store per test: the module caches the parsed list at module scope. */
async function freshStore() {
  window.localStorage.clear();
  vi.resetModules();
  return import("@/features/boards/use-boards");
}

describe("boards store", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists a resize, so a reload does not reset the board to default sizes", async () => {
    const { boardsStore } = await freshStore();
    const board = boardsStore.createBoard();
    const insight = emptyInsight();
    boardsStore.addInsight(board.id, insight);

    boardsStore.updateInsight(board.id, insight.id, { span: 2, height: 500 });

    const stored = JSON.parse(window.localStorage.getItem("acalys.boards.v1") ?? "[]") as Board[];
    expect(stored[0].insights[0]).toMatchObject({ span: 2, height: 500 });
  });

  it("reorders on drop and inserts a clone next to its original", async () => {
    const { boardsStore } = await freshStore();
    const board = boardsStore.createBoard();
    const a = { ...emptyInsight(), name: "A" };
    const b = { ...emptyInsight(), name: "B" };
    boardsStore.addInsight(board.id, a);
    boardsStore.addInsight(board.id, b);

    expect(boardsStore.moveInsight(board.id, 0, 1)).toBe(true);
    expect(boardsStore.snapshot()[0].insights.map((i) => i.name)).toEqual(["B", "A"]);

    // A drop back on its own slot, and an arrow key at the end of the board:
    // neither changed anything, so neither should announce a change.
    expect(boardsStore.moveInsight(board.id, 0, 0)).toBe(false);
    expect(boardsStore.moveInsight(board.id, 1, 2)).toBe(false);

    boardsStore.cloneInsight(board.id, b.id);
    expect(boardsStore.snapshot()[0].insights.map((i) => i.name)).toEqual(["B", "B Copy", "A"]);
  });

  it("ignores a clone of a widget that is no longer on the board", async () => {
    const { boardsStore } = await freshStore();
    const board = boardsStore.createBoard();
    boardsStore.addInsight(board.id, emptyInsight());

    boardsStore.cloneInsight(board.id, "gone");
    expect(boardsStore.snapshot()[0].insights).toHaveLength(1);
  });
});

describe("the widget menu", () => {
  const insight = { ...emptyInsight(), name: "Answer rate", span: 1, height: 300 };
  const board = newBoard("Board");

  function renderWidget(overrides: { dnd?: BoardDnd } = {}) {
    const handlers = {
      onEdit: vi.fn(),
      onClone: vi.fn(),
      onDelete: vi.fn(),
      onResize: vi.fn(),
      onMoveBy: vi.fn(),
    };
    render(
      <InsightWidget
        insight={insight}
        board={board}
        index={0}
        columns={3}
        gridRef={{ current: null }}
        dnd={idleDnd}
        {...handlers}
        {...overrides}
      />,
    );
    return handlers;
  }

  it("offers edit, clone and delete behind the three dots", () => {
    const handlers = renderWidget();
    fireEvent.click(screen.getByLabelText("Answer rate options"));

    fireEvent.click(screen.getByRole("menuitem", { name: "Clone" }));
    expect(handlers.onClone).toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Answer rate options"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(handlers.onEdit).toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Answer rate options"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(handlers.onDelete).toHaveBeenCalled();
  });

  it("keeps the grip and the menu button visible while the menu is open", () => {
    renderWidget();
    const trigger = screen.getByLabelText("Answer rate options");
    // Otherwise they fade out the moment the pointer leaves the header for the
    // menu, and the menu appears to belong to nothing.
    expect(trigger.className).toContain("opacity-0");
    fireEvent.click(trigger);
    expect(screen.getByLabelText("Answer rate options").className).not.toContain("opacity-0");
    expect(screen.getByLabelText("Drag Answer rate").className).not.toContain("opacity-0");
  });

  it("reorders from the keyboard, since a pointer drag leaves keyboard users stuck", () => {
    const handlers = renderWidget();
    const grip = screen.getByLabelText("Drag Answer rate");

    fireEvent.keyDown(grip, { key: "ArrowRight" });
    expect(handlers.onMoveBy).toHaveBeenCalledWith(1);

    fireEvent.keyDown(grip, { key: "ArrowLeft" });
    expect(handlers.onMoveBy).toHaveBeenCalledWith(-1);

    // Everything else on the grip still behaves like a button.
    fireEvent.keyDown(grip, { key: "a" });
    expect(handlers.onMoveBy).toHaveBeenCalledTimes(2);
  });

  it("drags only from the grip, so the chart and the menu stay clickable", () => {
    const onGrab = vi.fn();
    renderWidget({ dnd: { ...idleDnd, onGrab } });

    fireEvent.pointerDown(screen.getByLabelText("Answer rate options"));
    expect(onGrab).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByLabelText("Drag Answer rate"), { clientX: 5, clientY: 5 });
    expect(onGrab).toHaveBeenCalledWith(0, expect.anything());
  });
});
