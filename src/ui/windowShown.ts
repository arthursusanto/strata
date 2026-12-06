// "Is the window actually on screen?" — the gate for every visual clock (ink
// field, progress bar, lyric clock). `document.hidden` alone is not enough in
// WebView2: minimizing the window never sets it (measured 2026-09-09, the
// ink loop kept drawing 15 frames/s behind the taskbar), so the Tauri window's
// minimized state is tracked as well. A visible window on another monitor,
// focused or not, counts as shown — only hidden/minimized stops the clocks.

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
    /* outside Tauri (unit tests): document.hidden is all there is */
  }
}

/** True while the window is neither hidden nor minimized. */
export function windowShown(): boolean {
  start();
  return !hidden && !minimized;
}

let covered = false;

/** A Spotify page covers the scene: App.tsx hides the canvas under it. */
export function setSceneCovered(on: boolean): void {
  if (on === covered) return;
  covered = on;
  emit();
}

/** True while the canvas itself is on screen — the window shown and no
 *  Spotify page over it: the gate for the lyric and progress clocks. (The
 *  backdrop shows around a page, so it gates on `windowShown`.) */
export function sceneShown(): boolean {
  return windowShown() && !covered;
}

/** Called whenever `windowShown()` or `sceneShown()` may have changed. */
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
