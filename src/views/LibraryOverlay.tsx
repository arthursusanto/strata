// Library overlay (880×620 glass panel): DJ tile + Liked Songs hero row,
// playlists + saved-albums grids. Each tile but the DJ opens its Spotify
// page (SpotifyView), with a back button to this grid.

import { useRef, useState } from "react";
import { artistNames } from "../lib/format";
import type { AlbumFull, Page, PlaylistSummary } from "../lib/types";
import { Cover } from "../components/Cover";
import { PlayIcon } from "../components/icons";
import { startContent } from "../ui/actions";
import { useDialogFocus } from "../ui/a11y";
import {
  ALBUMS_KEY,
  PLAYLISTS_KEY,
  fetchPlaylists,
  fetchSavedAlbums,
  loadMorePlaylists,
  loadMoreSavedAlbums,
  LIBRARY_TTL,
} from "../ui/libraryData";
import { useCachedList } from "../ui/queryCache";
import { useUi } from "../ui/store";
import { warmOn } from "./SpotifyView";
import "./library.css";

/** Shared error row with retry — a failed fetch must not read as "empty". */
function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div className="lib-empty">
      Couldn't load this from Spotify.{" "}
      <button className="lib-retry" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

/** "Show more" for a paged listing: appends the next page into the shared
 *  cache entry, so every view of the list grows together. */
function LoadMore({ label, load }: { label: string; load: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      className="lib-retry"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        setFailed(false);
        try {
          await load();
        } catch {
          setFailed(true);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "Loading…" : failed ? "Couldn't load more — retry" : label}
    </button>
  );
}

/** "N of M" while a listing is only partly loaded; nothing once complete. */
function partialCount(page: Page<unknown> | null): string | null {
  return page && page.next_offset != null && page.total != null
    ? `${page.items.length} of ${page.total}`
    : null;
}

/** The library grids' loading placeholder. */
function TileShimmer({ count }: { count: number }) {
  return (
    <div className="lib-grid">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="lib-tile">
          <div className="shimmer" style={{ width: "100%", aspectRatio: "1", borderRadius: 8 }} />
          <div className="shimmer" style={{ width: "70%", height: 11, marginTop: 9 }} />
        </div>
      ))}
    </div>
  );
}

export function LibraryOverlay() {
  const close = useUi((s) => s.closeOverlay);
  const openOverlay = useUi((s) => s.openOverlay);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef);
  // Short TTL: reopening the library revalidates in the background, so
  // playlists/albums saved in Spotify show up without a restart.
  const playlists = useCachedList<Page<PlaylistSummary>>(PLAYLISTS_KEY, fetchPlaylists, {
    ttlMs: LIBRARY_TTL,
    persist: true,
  });
  const albums = useCachedList<Page<AlbumFull>>(ALBUMS_KEY, fetchSavedAlbums, {
    ttlMs: LIBRARY_TTL,
    persist: true,
  });
  const playlistCount = partialCount(playlists.data);
  const albumCount = partialCount(albums.data);

  return (
    <div
      className="lib-panel"
      role="dialog"
      aria-label="Library"
      tabIndex={-1}
      ref={panelRef}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="lib-panel__head">
        <div className="lib-panel__title">Library</div>
        <button className="lib-panel__close" aria-label="Close" onClick={close}>
          ✕
        </button>
      </div>
      <div className="lib-panel__body">
        <div className="lib-hero">
          <button className="lib-dj" onClick={() => { startContent.dj(); close(); }}>
            <div className="lib-dj__art" />
            <div className="lib-dj__glow" />
            <div className="lib-dj__text">
              <div className="lib-dj__name">DJ</div>
              <div className="lib-dj__sub">Made for you · just press play</div>
            </div>
            <div className="lib-dj__play">
              <PlayIcon size={15} color="var(--acc-ink)" />
            </div>
          </button>
          <button
            className="lib-liked"
            onClick={() => openOverlay({ kind: "spotify", page: { kind: "liked" } })}
            {...warmOn({ kind: "liked" })}
          >
            <div className="lib-liked__bg" />
            <div className="lib-liked__diamond" />
            <div className="lib-dj__text">
              <div className="lib-liked__name">Liked Songs</div>
              <div className="lib-dj__sub">Your saved tracks</div>
            </div>
          </button>
        </div>

        <div className="lib-section">
          PLAYLISTS
          {playlistCount && <span className="lib-section__count">{playlistCount}</span>}
        </div>
        {playlists.data === null && !playlists.failed && <TileShimmer count={8} />}
        {playlists.failed && <LoadFailed retry={playlists.retry} />}
        {playlists.data?.items.length === 0 && (
          <div className="lib-empty">No playlists yet — everything you save in Spotify shows up here.</div>
        )}
        {playlists.data && playlists.data.items.length > 0 && (
          <div className="lib-grid">
            {playlists.data.items.map((p) => (
              <button
                key={p.id}
                className="lib-tile"
                onClick={() =>
                  openOverlay({ kind: "spotify", page: { kind: "playlist", id: p.id, name: p.name } })
                }
                {...warmOn({ kind: "playlist", id: p.id })}
              >
                <Cover images={p.images} name={p.name} radius={8} style={{ aspectRatio: "1", height: "auto" }} />
                <div className="lib-tile__name">{p.name}</div>
                <div className="lib-tile__count">
                  {p.tracks ? `${p.tracks.total} tracks` : "Playlist"}
                </div>
              </button>
            ))}
          </div>
        )}
        {playlists.data?.next_offset != null && (
          <div className="lib-more">
            <LoadMore label="Show more" load={loadMorePlaylists} />
          </div>
        )}

        <div className="lib-section">
          ALBUMS
          {albumCount && <span className="lib-section__count">{albumCount}</span>}
        </div>
        {albums.data === null && !albums.failed && <TileShimmer count={4} />}
        {albums.failed && <LoadFailed retry={albums.retry} />}
        {albums.data?.items.length === 0 && (
          <div className="lib-empty">No saved albums yet — hit the heart on an album in search.</div>
        )}
        {albums.data && albums.data.items.length > 0 && (
          <div className="lib-grid">
            {albums.data.items.map((a) => (
              <button
                key={a.id}
                className="lib-tile"
                onClick={() =>
                  openOverlay({ kind: "spotify", page: { kind: "album", id: a.id, name: a.name } })
                }
                {...warmOn({ kind: "album", id: a.id })}
              >
                <Cover images={a.images} name={a.name} radius={8} style={{ aspectRatio: "1", height: "auto" }} />
                <div className="lib-tile__name">{a.name}</div>
                <div className="lib-tile__count">{artistNames(a.artists) || "Album"}</div>
              </button>
            ))}
          </div>
        )}
        {albums.data?.next_offset != null && (
          <div className="lib-more">
            <LoadMore label="Show more" load={loadMoreSavedAlbums} />
          </div>
        )}
      </div>
    </div>
  );
}
