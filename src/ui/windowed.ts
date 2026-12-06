// Rows must have a fixed height of `rowH` px.

import { useEffect, useState, type RefObject, type UIEvent } from "react";

const OVERSCAN = 10;

export function useWindowed(
  ref: RefObject<HTMLDivElement | null>,
  rowH: number,
  count: number,
): {
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
  onScroll: (e: UIEvent<HTMLDivElement>) => void;
} {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setViewH(el.clientHeight || 600);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [ref.current]);

  // Clamped to the list: after a switch to a shorter list the stale scrollTop
  // would place the window past the data, and the huge top spacer would stop
  // the browser from ever clamping the scroll position back.
  const start = Math.min(
    Math.max(0, Math.floor(scrollTop / rowH) - OVERSCAN),
    Math.max(0, count - 1),
  );
  const end = Math.min(count, Math.max(start, Math.ceil((scrollTop + viewH) / rowH)) + OVERSCAN);

  return {
    start,
    end,
    padTop: start * rowH,
    padBottom: Math.max(0, (count - end) * rowH),
    onScroll: (e) => setScrollTop(e.currentTarget.scrollTop),
  };
}
