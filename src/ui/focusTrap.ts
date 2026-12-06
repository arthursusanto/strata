// Focus ownership for every dialog surface (settings, queue, library, search,
// album, artist): focus moves into the surface when it opens, Tab cycles
// inside it, and focus returns to whatever opened it when it closes — so
// keyboard users never tab into the canvas behind an open panel. Clicks
// outside are handled by the catch/dim layers in App; ESC by the dismiss stack.

import { useEffect, type RefObject } from "react";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The surface element must be focusable itself (`tabIndex={-1}`): it takes
 *  the initial focus (or `initial`, e.g. the search input) so no row shows a
 *  ring merely because the panel opened; the first Tab lands on the first
 *  control inside. */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  initial?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (initial?.current ?? el).focus();
    // On the document, not the surface: focus can leave the surface without
    // a Tab (a focused control unmounting drops it to <body>), and the next
    // Tab must still land inside.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (at instanceof HTMLElement && items.includes(at)) {
        // A control in the tab order: the browser moves on, except past the ends.
        if (e.shiftKey && at === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && at === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      // Focus is on the surface itself, outside it, or on a control that
      // disabled itself while focused (the browser would step on from there,
      // out past the surface): step from where it is, wrapping inside.
      e.preventDefault();
      const follows = (x: HTMLElement) =>
        !at || !!(at.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING);
      const target = e.shiftKey
        ? (items.filter((x) => !follows(x)).pop() ?? last)
        : (items.find(follows) ?? first);
      target.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);
}
