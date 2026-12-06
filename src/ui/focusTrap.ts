import { useEffect, type RefObject } from "react";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The surface element must be focusable itself (`tabIndex={-1}`). */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  initial?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (initial?.current ?? el).focus();
    // On the document, not the surface: a focused control unmounting drops
    // focus to <body>, and the next Tab must still land inside.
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
        if (e.shiftKey && at === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && at === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      // From a control that disabled itself while focused, the browser would
      // step on out past the surface.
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
  }, [ref]);
}
