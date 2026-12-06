// Keyboard / screen-reader plumbing shared by the library, search and peek
// surfaces: dialog focus ownership, row activation keys, and menu arrow-key
// navigation. Visuals stay untouched — only the global :focus-visible ring
// appears, and only for keyboard focus.

import { useLayoutEffect, type KeyboardEvent, type RefObject } from "react";

export { useDialogFocus } from "./focusTrap";

/** A menu owns focus while open: its first item on mount, `trigger` (the
 *  row or button it belongs to) on unmount. Call it AFTER the effect that
 *  positions the menu, and never let focus scroll: a menu inside a scroll
 *  container would otherwise drag the list to wherever it sat unpositioned. */
export function useMenuFocus(menu: RefObject<HTMLElement | null>, trigger: HTMLElement | null): void {
  useLayoutEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => trigger?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Row keys: Enter = the row's primary action; ContextMenu / Shift+F10 =
 *  its menu, anchored at the row. Keys from a nested control (a row's own
 *  button) are left to that control. */
export function rowKeyHandler(primary: () => void, menu: (row: HTMLElement) => void) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter") {
      e.preventDefault();
      // A held Enter would start the row again on every auto-repeat.
      if (!e.repeat) primary();
    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menu(e.currentTarget);
    }
  };
}

/** Arrow keys move focus between a menu's items (wrapping); Home/End jump.
 *  Items are real buttons, so Enter/Space activate natively. */
export function menuKeyHandler(e: KeyboardEvent<HTMLElement>): void {
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  if (items.length === 0) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  let next: number;
  if (e.key === "ArrowDown") next = (i + 1) % items.length;
  else if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = items.length - 1;
  else return;
  e.preventDefault();
  e.stopPropagation();
  items[next].focus();
}
