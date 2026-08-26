"use client";

/**
 * How many columns the board grid has right now.
 *
 * The grid is `grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3`, and a widget's span
 * has to be capped against that number -- a 3-wide widget on a laptop would run
 * off the right edge. Mirroring the breakpoints in `matchMedia` keeps the cap
 * honest without measuring the DOM on every render.
 */

import { useSyncExternalStore } from "react";

/** Tailwind's `lg` and `2xl`, the two the board grid uses. */
const LG = "(min-width: 64rem)";
const XXL = "(min-width: 96rem)";

function subscribe(onChange: () => void) {
  const queries = [window.matchMedia(LG), window.matchMedia(XXL)];
  for (const q of queries) q.addEventListener("change", onChange);
  return () => {
    for (const q of queries) q.removeEventListener("change", onChange);
  };
}

function snapshot(): number {
  if (window.matchMedia(XXL).matches) return 3;
  if (window.matchMedia(LG).matches) return 2;
  return 1;
}

/** The server renders the single-column layout, same as a narrow viewport. */
function serverSnapshot(): number {
  return 1;
}

export function useGridColumns(): number {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
