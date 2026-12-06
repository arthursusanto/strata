// The peek drawer: a glass card pinned to the right edge that tucks to a 34px
// sliver. Lists the ENTIRE selected playlist (default Liked Songs). Rows:
// double-click (or Enter) plays, right-click (or the ContextMenu key) opens
// the queue context menu.

import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api } from "../lib/api";
import { formatMs, artistNames } from "../lib/format";
import { usePlayer } from "../lib/player";
import type { Page, PlaylistSummary, PlaylistTracks, Track } from "../lib/types";
import { Cover } from "../components/Cover";
import { ChevronRightIcon } from "../components/icons";
import { startContent, queueTrack } from "../ui/actions";
import { menuKeyHandler, rowKeyHandler, useMenuFocus } from "../ui/a11y";
import {
  PLAYLISTS_KEY,
  fetchPlaylistTracks,
  fetchPlaylists,
  playlistTracksKey,
  LIBRARY_TTL,
  LIKED_TTL,
  TRACKS_TTL,
} from "../ui/libraryData";
import { playLiked } from "../ui/likedPlayback";
import { useCachedList } from "../ui/queryCache";
import { useWindowed } from "../ui/windowed";
import { useDismissable, useUi, type PeekPlaylist } from "../ui/store";
import { warmOn } from "./SpotifyView";
import "./peek.css";

/** Row context menu: `y` is the anchor in the body's CONTENT coordinates
 *  (the menu scrolls with the rows); `trigger` gets focus back on close. */
type Menu = { index: number; y: number; trigger: HTMLElement };

const ROW_H = 42; // .peek__row fixed height — windowing depends on it

/** The playlist switcher. ESC and a click elsewhere close it (the drawer's
 *  pointerdown handler covers the latter); a failed playlist fetch shows a
 *  retry without disturbing the collection currently on screen. */
function Switcher({
  current,
  trigger,
  onPick,
  onClose,
}: {
  current: PeekPlaylist;
  trigger: HTMLElement | null;
  onPick: (p: PeekPlaylist) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismissable(true, onClose, trigger);
  useMenuFocus(ref, trigger);
  // Shared cache key with the library overlay.
  const { data, failed, retry } = useCachedList<Page<PlaylistSummary>>(PLAYLISTS_KEY, fetchPlaylists, {
    ttlMs: LIBRARY_TTL,
    persist: true,
  });
  const playlists = data?.items ?? null;
  const item = (label: string, hi: boolean, pick: PeekPlaylist) => (
    <button
      role="menuitem"
      className={`peek__menu-item ${hi ? "peek__menu-item--hi" : ""}`}
      onClick={() => onPick(pick)}
    >
      {label}
    </button>
  );
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Choose a collection"
      className="peek__menu peek__menu--switcher"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={menuKeyHandler}
    >
      {item("Liked Songs", !current, null)}
      <div className="peek__menu-divider" />
      <div className="peek__menu-scroll slim-scroll">
        {playlists === null && !failed && <div className="peek__menu-note">Loading…</div>}
        {failed && (
          <div className="peek__menu-note">
            Couldn't load playlists —{" "}
            <button className="peek__retry" onClick={retry}>
              Retry
            </button>
          </div>
        )}
        {playlists?.map((pl) => item(pl.name, pl.id === current?.id, { id: pl.id, name: pl.name }))}
        {playlists?.length === 0 && <div className="peek__menu-note">No playlists</div>}
      </div>
    </div>
  );
}

/** The row context menu, positioned inside the scrolling body against its
 *  VISIBLE box (scrollTop..scrollTop+clientHeight) using the menu's real
 *  height — "Go to album" is only there when the track has an album. */
function RowMenu({
  track,
  y,
  bodyRef,
  trigger,
  onPlayNow,
  onDone,
}: {
  track: Track;
  y: number;
  bodyRef: RefObject<HTMLDivElement | null>;
  trigger: HTMLElement;
  onPlayNow: () => void;
  onDone: () => void;
}) {
  const openOverlay = useUi((s) => s.openOverlay);
  const ref = useRef<HTMLDivElement>(null);
  useDismissable(true, onDone, trigger);
  // Position first (layout effects run in order), then take focus.
  useLayoutEffect(() => {
    const el = ref.current!;
    const body = bodyRef.current!;
    const low = body.scrollTop + 8;
    const high = body.scrollTop + body.clientHeight - el.offsetHeight - 8;
    el.style.top = `${Math.max(low, Math.min(y, high))}px`;
  }, [y, bodyRef]);
  useMenuFocus(ref, trigger);
  const item = (label: string, className: string, action: () => void, warm?: ReturnType<typeof warmOn>) => (
    <button
      role="menuitem"
      className={`peek__menu-item ${className}`}
      onClick={() => {
        action();
        onDone();
      }}
      {...warm}
    >
      {label}
    </button>
  );
  const album = track.album;
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Track actions"
      className="peek__menu peek__menu--ctx"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={menuKeyHandler}
    >
      {item("Play now", "", onPlayNow)}
      {item("Add to queue", "peek__menu-item--hi", () => queueTrack(track.uri))}
      {album?.id && (
        <>
          <div className="peek__menu-divider" />
          {item(
            "Go to album",
            "peek__menu-item--dim",
            () =>
              openOverlay({
                kind: "spotify",
                page: { kind: "album", id: album.id!, name: album.name },
              }),
            warmOn({ kind: "album", id: album.id }),
          )}
        </>
      )}
    </div>
  );
}

export function PeekDrawer() {
  const open = useUi((s) => s.peekOpen);
  const setOpen = useUi((s) => s.setPeekOpen);
  const playlist = useUi((s) => s.peekPlaylist);
  const setPlaylist = useUi((s) => s.setPeekPlaylist);
  const likedDepth = useUi((s) => s.likedDepth);
  const p = usePlayer();

  const [switcher, setSwitcher] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const switcherRef = useRef<HTMLButtonElement>(null);

  // Liked Songs keys on the configured depth so changing it in Settings
  // re-fetches instead of serving the shallower cached list. Fetched eagerly
  // at boot (owner call: the drawer must be ready the moment it's opened) —
  // and persisted, so every launch after the first serves the previous
  // session's list instantly and just revalidates behind it. Opening the
  // drawer re-checks the TTL (`revalidateOn`): a drawer that stays mounted
  // for hours must not keep serving the list it booted with.
  const liked = useCachedList<Track[]>(
    `liked:${likedDepth}`,
    () => api.getSavedTracks(likedDepth),
    { ttlMs: LIKED_TTL, persist: true, enabled: !playlist, revalidateOn: open },
  );
  const pl = useCachedList<PlaylistTracks>(
    playlist ? playlistTracksKey(playlist.id) : "pl-tracks:__none",
    () => fetchPlaylistTracks(playlist!.id),
    { ttlMs: TRACKS_TTL, enabled: !!playlist, revalidateOn: open },
  );
  const tracks = playlist ? (pl.data?.tracks ?? null) : liked.data;
  const failed = playlist ? pl.failed : liked.failed;
  const retry = playlist ? pl.retry : liked.retry;
  const restricted = !!playlist && !!pl.data?.restricted;

  const win = useWindowed(bodyRef, ROW_H, tracks?.length ?? 0);

  // Dismissal rule (owner, 2026-07-23): a click that closes a surface must be
  // SWALLOWED, never delivered to what's underneath. No window-level
  // click-away listeners anywhere in the app — they dismiss AND perform the
  // background action (closing the drawer used to also seek if the click
  // landed on a lyric). Use catch layers (like .pop-catch) instead.
  const closeMenus = () => {
    setMenu(null);
    setSwitcher(false);
  };

  const title = useMemo(() => (playlist?.name ?? "LIKED SONGS").toUpperCase(), [playlist]);

  const contextUri = playlist ? `spotify:playlist:${playlist.id}` : null;

  function playRow(index: number) {
    // A playlist plays by POSITION (the same track can appear twice); Liked
    // Songs plays as Spotify's collection context from this row
    // (likedPlayback.ts).
    if (contextUri) startContent.context(contextUri, pl.data!.positions[index]);
    else if (tracks) playLiked(tracks, index);
    setMenu(null);
  }

  function openMenu(index: number, row: HTMLElement, y: number) {
    if (open) setMenu({ index, y, trigger: row });
  }

  return (
    <>
      {open && (
        <div
          className="peek-catch"
          onClick={(e) => {
            e.stopPropagation();
            closeMenus();
            setOpen(false);
          }}
        />
      )}
      <aside
        className={`peek ${open ? "peek--open" : "peek--tucked"}`}
        onClick={() => {
          if (!open) setOpen(true);
        }}
        onPointerDown={(e) => {
          // Clicks inside the drawer close an open menu/switcher unless they
          // land on the menu itself.
          if ((menu || switcher) && !(e.target as HTMLElement).closest(".peek__menu")) {
            closeMenus();
          }
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
      {open && (
        <button
          className="peek__handle"
          title="Hide panel"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(false);
          }}
        >
          <ChevronRightIcon size={12} color="rgba(255,255,255,.6)" strokeWidth={2.2} />
        </button>
      )}
      <header className="peek__head">
        <button
          ref={switcherRef}
          className="peek__switcher"
          aria-haspopup="menu"
          aria-expanded={switcher}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (open) setSwitcher((v) => !v);
          }}
        >
          <span className="peek__diamond" />
          {title}
          <span className="peek__caret">▾</span>
        </button>
        <span className="peek__meta">{tracks ? tracks.length : "…"}</span>
      </header>

      {switcher && (
        <Switcher
          current={playlist}
          trigger={switcherRef.current}
          onPick={(next) => {
            setPlaylist(next);
            setSwitcher(false);
          }}
          onClose={() => setSwitcher(false)}
        />
      )}

      <div className="peek__body slim-scroll" ref={bodyRef} onScroll={win.onScroll}>
        {tracks === null && !failed && (
          <div className="peek__loading">
            {Array.from({ length: 9 }).map((_, i) => (
              <div key={i} className="peek__row">
                <div className="shimmer" style={{ width: 30, height: 30, borderRadius: 5 }} />
                <div style={{ flex: 1 }}>
                  <div className="shimmer" style={{ width: "70%", height: 10 }} />
                  <div className="shimmer" style={{ width: "40%", height: 8, marginTop: 5 }} />
                </div>
              </div>
            ))}
          </div>
        )}
        {failed && (
          <div className="peek__empty">
            Couldn't load this list.{" "}
            <button className="peek__retry" onClick={retry}>
              Retry
            </button>
          </div>
        )}
        {restricted && (
          <div className="peek__empty">
            Spotify doesn't let this app list another owner's playlist. Open it in the Library to
            Play or Shuffle it.
          </div>
        )}
        {!restricted && tracks?.length === 0 && (
          <div className="peek__empty">Nothing here yet.</div>
        )}
        {/* Windowed rows: only what's on screen (±overscan) exists in the
            DOM — Liked Songs at depth 2000 used to keep ~10k nodes alive. */}
        {tracks && tracks.length > 0 && (
          <>
            <div style={{ height: win.padTop }} />
            {tracks.slice(win.start, win.end).map((t, wi) => {
              const i = win.start + wi;
              const current = p.track?.uri === t.uri;
              return (
                <div
                  key={`${t.uri}-${i}`}
                  className={`peek__row ${menu?.index === i ? "peek__row--menu" : ""} ${
                    current ? "peek__row--current" : ""
                  }`}
                  role="button"
                  tabIndex={open ? 0 : -1}
                  onDoubleClick={() => playRow(i)}
                  onKeyDown={rowKeyHandler(
                    () => playRow(i),
                    // Rows sit directly in the (position: relative) body, so
                    // offsetTop is already a content coordinate.
                    (row) => openMenu(i, row, row.offsetTop + row.offsetHeight),
                  )}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const body = bodyRef.current!;
                    // clientY and the rect are window px; scrollTop (and the
                    // menu's `top`) are in the drawer's zoomed px (peek.css).
                    openMenu(
                      i,
                      e.currentTarget,
                      (e.clientY - body.getBoundingClientRect().top) / body.currentCSSZoom +
                        body.scrollTop,
                    );
                  }}
                >
                  <Cover images={t.album?.images} name={t.album?.name ?? t.name} size={30} radius={5} />
                  <div className="peek__row-main">
                    <div className={`peek__row-title ${current ? "peek__row-title--current" : ""}`}>
                      {t.name}
                    </div>
                    <div className="peek__row-artist">{artistNames(t.artists)}</div>
                  </div>
                  <span className="peek__row-dur">{formatMs(t.duration_ms)}</span>
                </div>
              );
            })}
            <div style={{ height: win.padBottom }} />
          </>
        )}

        {menu && tracks && tracks[menu.index] && (
          <RowMenu
            track={tracks[menu.index]}
            y={menu.y}
            bodyRef={bodyRef}
            trigger={menu.trigger}
            onPlayNow={() => playRow(menu.index)}
            onDone={() => setMenu(null)}
          />
        )}
      </div>
      </aside>
    </>
  );
}
