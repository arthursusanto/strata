// Window chrome: the top-left clock, the top-right icon bar (search /
// library / settings), a divider, and the frameless-window controls (— ▢ ✕).
// The window is undecorated (tauri.conf.json), so a drag strip along the
// top edge moves it.

import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useUi } from "../ui/store";
import { warmOn } from "../views/SpotifyView";
import { GearIcon, LibraryIcon, QueueIcon, SearchIcon } from "./icons";
import "./chrome.css";

const win = () => getCurrentWindow();

export function DragStrip() {
  return <div className="drag-strip" data-tauri-drag-region />;
}

/** Top-left clock, on the top bar's line. Styled like the song title
 *  (UI sans, 600) — the canvas should read as one composed surface. */
export function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    // Only minutes are displayed — tick on the minute boundary (+250ms slack)
    // instead of re-rendering every second.
    let t: ReturnType<typeof setTimeout>;
    const arm = () => {
      t = setTimeout(() => {
        setNow(new Date());
        arm();
      }, 60_000 - (Date.now() % 60_000) + 250);
    };
    arm();
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="top-clock">
      {now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </div>
  );
}

export function WindowControls() {
  return (
    <div className="win-controls">
      <button className="win-controls__btn" title="Minimize" onClick={() => win().minimize()}>
        —
      </button>
      <button
        className="win-controls__btn win-controls__btn--max"
        title="Maximize"
        onClick={() => win().toggleMaximize()}
      >
        ▢
      </button>
      <button className="win-controls__btn" title="Close" onClick={() => win().close()}>
        ✕
      </button>
    </div>
  );
}

/** The canvas's top-right bar: app icons + divider + window controls. A
 *  Spotify page covers the whole window with no title strip, and the bar —
 *  window controls included — is gone while it is open: the page's own ✕ is
 *  then the only close on screen, never to be mistaken for the window's.
 *  Closing the page brings the bar back. */
export function TopRightBar({ showApps }: { showApps: boolean }) {
  const overlay = useUi((s) => s.overlay);
  const openOverlay = useUi((s) => s.openOverlay);
  const closeOverlay = useUi((s) => s.closeOverlay);
  const queueOpen = overlay?.kind === "queue";
  if (showApps && overlay?.kind === "spotify") return null;

  return (
    <div className="top-right-bar">
      {showApps && (
        <>
          <button
            className="icon-btn"
            title="Search (Ctrl+K)"
            aria-label="Search"
            onClick={() => {
              useUi.getState().setSearchQuery(""); // fresh open starts blank
              openOverlay({ kind: "spotify", page: { kind: "search" } });
            }}
            // On the press only: a hover would route the hidden client off
            // the playing track's preloaded pages.
            {...warmOn({ kind: "search", query: "" }, { pressOnly: true })}
          >
            <SearchIcon />
          </button>
          <button
            className="icon-btn"
            title="Library"
            aria-label="Library"
            // Spotify's own library, from Strata's own desktop client (Strata's
            // library takes its place when that isn't available).
            onClick={() => openOverlay({ kind: "spotify", page: { kind: "library" } })}
            {...warmOn({ kind: "library" })}
          >
            <LibraryIcon />
          </button>
          <button
            className={`icon-btn ${queueOpen ? "icon-btn--active" : ""}`}
            title="Queue"
            aria-label="Queue"
            aria-pressed={queueOpen}
            onClick={() => (queueOpen ? closeOverlay() : openOverlay({ kind: "queue" }))}
          >
            <QueueIcon size={13} color={queueOpen ? "var(--acc-fill)" : "rgba(255,255,255,.6)"} />
          </button>
          <button
            className={`icon-btn ${overlay?.kind === "settings" ? "icon-btn--active" : ""}`}
            title="Settings"
            aria-label="Settings"
            aria-pressed={overlay?.kind === "settings"}
            onClick={() =>
              overlay?.kind === "settings" ? closeOverlay() : openOverlay({ kind: "settings" })
            }
          >
            <GearIcon />
          </button>
          <div className="top-right-bar__divider" />
        </>
      )}
      <WindowControls />
    </div>
  );
}
