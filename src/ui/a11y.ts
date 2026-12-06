import { useLayoutEffect, type KeyboardEvent, type RefObject } from "react";

export { useDialogFocus } from "./focusTrap";

/** Call it after the effect that positions the menu, and never let focus
 *  scroll: a menu inside a scroll container would drag the list to wherever
 *  it sat unpositioned. */
export function useMenuFocus(menu: RefObject<HTMLElement | null>, trigger: HTMLElement | null): void {
  useLayoutEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => trigger?.focus({ preventScroll: true });
  }, []);
}

export function rowKeyHandler(primary: () => void, menu: (row: HTMLElement) => void) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) primary();
    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menu(e.currentTarget);
    }
  };
}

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
