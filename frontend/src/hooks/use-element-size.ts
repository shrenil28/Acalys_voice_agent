"use client";

import { useEffect, useRef, useState } from "react";

export type ElementSize = { width: number; height: number };

/**
 * Tracks a container's rendered size.
 *
 * The charts draw real SVG pixels rather than stretching a fixed viewBox, so
 * text and stroke widths stay correct at any panel width — that means they need
 * the measured box, and they need it to follow sidebar collapses and window
 * resizes.
 */
export function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<ElementSize>({ width: 0, height: 0 });

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      setSize((prev) =>
        prev.width === Math.round(box.width) && prev.height === Math.round(box.height)
          ? prev
          : { width: Math.round(box.width), height: Math.round(box.height) },
      );
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return { ref, size } as const;
}
