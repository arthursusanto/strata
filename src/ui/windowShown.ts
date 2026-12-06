// WebView2 never sets `document.hidden` when the window is minimized
// (measured 2026-09-09: the ink loop kept drawing 15 frames/s behind the
// taskbar), so the Tauri window's minimized state is tracked as well.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";

let hidden = typeof document !== "undefined" && document.hidden;
let minimized = false;
const subs = new Set<() => void>();
let started = false;

function emit() {
  for (const fn of subs) fn();
}

function start() {
  if (started) return;
  started = true;
  document.addEventListener("visibilitychange", () => {
    hidden = document.hidden;
    emit();
  });
  try {
    const win = getCurrentWindow();
    const refresh = () =>
      win
        .isMinimized()
        .then((m) => {
          if (!!m !== minimized) {
            minimized = !!m;
            emit();
          }
        })
        .catch(() => {});
    // Minimize/restore both arrive as resize events.
    win.onResized(refresh).catch(() => {});
    refresh();
  } catch {
    /* outside Tauri (unit tests) */
  }
}

export function windowShown(): boolean {
  start();
  return !hidden && !minimized;
}

let covered = false;

export function setSceneCovered(on: boolean): void {
  if (on === covered) return;
  covered = on;
  emit();
}

export function sceneShown(): boolean {
  return windowShown() && !covered;
}

export function subscribeWindowShown(fn: () => void): () => void {
  start();
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

export function useWindowShown(): boolean {
  const [shown, setShown] = useState(windowShown);
  useEffect(() => subscribeWindowShown(() => setShown(windowShown())), []);
  return shown;
}

export function useSceneShown(): boolean {
  const [shown, setShown] = useState(sceneShown);
  useEffect(() => subscribeWindowShown(() => setShown(sceneShown())), []);
  return shown;
}
