// Minimal fixed-row-height list windowing for the long track lists (liked
// songs can be 2000 rows — mapping them all kept ~10k DOM nodes alive).
// Render rows [start, end) between two spacer divs sized padTop/padBottom.
// Rows MUST have a fixed height of `rowH` px for the math to hold.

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref.current]);

  // Clamp start to the list: after switching to a (cached) shorter list the
  // stale scrollTop could otherwise place the window past the data, and the
  // huge top spacer would stop the browser from ever clamping the scroll
  // position back. With start clamped, total height is right, the browser
  // clamps, onScroll fires, and the state resyncs.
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
