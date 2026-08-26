"use client";

/**
 * Boards store.
 *
 * Same localStorage-backed external store as the other features. A first visit
 * has no boards at all, so `useBoards` seeds one rather than making the page
 * handle a boardless state that the real dashboard never shows.
 *
 * The mutations live on `boardsStore` rather than inside the hook: the canvas
 * commits a drag or a resize from a pointer handler that has no render of its
 * own to hang a callback on, and a plain object is far easier to assert against
 * than a re-rendered hook.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { moveItem, normalizeBoards } from "./board-layout";
import {
  copyOfInsight,
  newBoard,
  nextBoardName,
  type Board,
  type Insight,
} from "@/types/acalys-board";

const STORAGE_KEY = "acalys.boards.v1";

const EMPTY: Board[] = [];
let cache: Board[] | null = null;
const listeners = new Set<() => void>();

function read(): Board[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    // Normalized on the way in, so a board saved before widgets had a size does
    // not reach the grid with an undefined height.
    cache = raw ? normalizeBoards(JSON.parse(raw)) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: Board[]) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked; the in-memory list still works.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The server has no storage, so it renders the empty list. */
function serverSnapshot(): Board[] {
  return EMPTY;
}

/** Rewrites one board in place, leaving the others untouched. */
function patchBoard(id: string, fn: (board: Board) => Board) {
  write(read().map((board) => (board.id === id ? fn(board) : board)));
}

export const boardsStore = {
  snapshot: read,

  createBoard(): Board {
    const board = newBoard(nextBoardName(read().map((b) => b.name)));
    write([...read(), board]);
    return board;
  },

  updateBoard(id: string, updates: Partial<Board>) {
    patchBoard(id, (board) => ({ ...board, ...updates }));
  },

  deleteBoard(id: string) {
    write(read().filter((board) => board.id !== id));
  },

  addInsight(boardId: string, insight: Insight) {
    patchBoard(boardId, (board) => ({ ...board, insights: [...board.insights, insight] }));
  },

  updateInsight(boardId: string, insightId: string, updates: Partial<Insight>) {
    patchBoard(boardId, (board) => ({
      ...board,
      insights: board.insights.map((i) => (i.id === insightId ? { ...i, ...updates } : i)),
    }));
  },

  deleteInsight(boardId: string, insightId: string) {
    patchBoard(boardId, (board) => ({
      ...board,
      insights: board.insights.filter((i) => i.id !== insightId),
    }));
  },

  /** The copy lands next to its original, where the eye expects it. */
  cloneInsight(boardId: string, insightId: string) {
    patchBoard(boardId, (board) => {
      const at = board.insights.findIndex((i) => i.id === insightId);
      if (at === -1) return board;
      const insights = board.insights.slice();
      insights.splice(at + 1, 0, copyOfInsight(insights[at]));
      return { ...board, insights };
    });
  },

  /**
   * Commits a drag: `from` and `to` are positions in the board's own order.
   *
   * Reports whether anything actually moved, so a drop back onto the widget's
   * own slot -- or an arrow key at either end of the board -- does not announce
   * a change that never happened.
   */
  moveInsight(boardId: string, from: number, to: number): boolean {
    const board = read().find((b) => b.id === boardId);
    if (!board) return false;
    const insights = moveItem(board.insights, from, to);
    if (insights === board.insights) return false;
    patchBoard(boardId, (b) => ({ ...b, insights }));
    return true;
  },
};

const noopSubscribe = () => () => {};

export function useBoards() {
  const boards = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so nothing flashes. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createBoard = useCallback(() => boardsStore.createBoard(), []);

  // A board list is never empty in the real dashboard, so seed the first one.
  useEffect(() => {
    if (hydrated && read().length === 0) createBoard();
  }, [hydrated, createBoard]);

  return {
    boards,
    hydrated,
    createBoard,
    updateBoard: boardsStore.updateBoard,
    deleteBoard: boardsStore.deleteBoard,
    addInsight: boardsStore.addInsight,
    updateInsight: boardsStore.updateInsight,
    deleteInsight: boardsStore.deleteInsight,
    cloneInsight: boardsStore.cloneInsight,
    moveInsight: boardsStore.moveInsight,
  };
}
