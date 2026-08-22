"use client";

/**
 * Boards store.
 *
 * Same localStorage-backed external store as the other features. A first visit
 * has no boards at all, so `useBoards` seeds one rather than making the page
 * handle a boardless state that the real dashboard never shows.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { newBoard, nextBoardName, type Board, type Insight } from "@/types/acalys-board";

const STORAGE_KEY = "acalys.boards.v1";

const EMPTY: Board[] = [];
let cache: Board[] | null = null;
const listeners = new Set<() => void>();

function read(): Board[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as Board[]) : EMPTY;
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

const noopSubscribe = () => () => {};

export function useBoards() {
  const boards = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so nothing flashes. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createBoard = useCallback(() => {
    const board = newBoard(nextBoardName(read().map((b) => b.name)));
    write([...read(), board]);
    return board;
  }, []);

  // A board list is never empty in the real dashboard, so seed the first one.
  useEffect(() => {
    if (hydrated && read().length === 0) createBoard();
  }, [hydrated, createBoard]);

  const updateBoard = useCallback((id: string, updates: Partial<Board>) => {
    write(read().map((board) => (board.id === id ? { ...board, ...updates } : board)));
  }, []);

  const deleteBoard = useCallback((id: string) => {
    write(read().filter((board) => board.id !== id));
  }, []);

  const addInsight = useCallback((boardId: string, insight: Insight) => {
    write(
      read().map((board) =>
        board.id === boardId ? { ...board, insights: [...board.insights, insight] } : board,
      ),
    );
  }, []);

  const deleteInsight = useCallback((boardId: string, insightId: string) => {
    write(
      read().map((board) =>
        board.id === boardId
          ? { ...board, insights: board.insights.filter((i) => i.id !== insightId) }
          : board,
      ),
    );
  }, []);

  return {
    boards,
    hydrated,
    createBoard,
    updateBoard,
    deleteBoard,
    addInsight,
    deleteInsight,
  };
}
