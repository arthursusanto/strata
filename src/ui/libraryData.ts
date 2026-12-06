// Shared library fetches: the peek drawer and the library views must use the
// SAME cache keys AND the same fetch (key collisions with different limits
// would race), so all of them import from here.
//
// Listings page: the first fetch covers LIST_PAGE / PLAYLIST_FETCH rows, and
// "Show more" appends the next page into the same cache entry. A later
// revalidation re-fetches everything already loaded (never fewer rows), so
// a list the user paged deeper into doesn't snap back to page one.
//
// TTLs: library lists revalidate quickly (stale-while-revalidate) so edits
// made in Spotify show up on the next open; Liked Songs is the expensive one
// (up to 40 pages) and keeps a longer window.

import { api } from "../lib/api";
import type { Page, PlaylistTracks } from "../lib/types";
import { readCache, writeCache } from "./queryCache";

/** Page depth for playlist track listings (backend clamps at 2000). */
const PLAYLIST_FETCH = 1000;
/** Page depth for the playlists / saved-albums listings. */
export const LIST_PAGE = 200;

/** Quick revalidation for library browse lists — "live" library feel. */
export const LIBRARY_TTL = 15_000;
/** Playlist track listings. */
export const TRACKS_TTL = 60_000;
/** Liked Songs (heaviest fetch — up to 40 pages). */
export const LIKED_TTL = 5 * 60_000;

/** Persisted listing keys; the suffix versions the entry shape (v1 stored a
 *  bare array, which a Page reader would choke on). */
export const PLAYLISTS_KEY = "my-playlists:2";
export const ALBUMS_KEY = "saved-albums:2";

type Listing<T> = (limit: number, offset: number) => Promise<Page<T>>;

async function refetchListing<T>(key: string, get: Listing<T>): Promise<Page<T>> {
  const loaded = readCache<Page<T>>(key, true)?.items.length ?? 0;
  const fresh = await get(Math.max(LIST_PAGE, loaded), 0);
  // "Show more" grew the list while this fetched: keep the longer list (the
  // next revalidation refreshes all of it) instead of snapping it back.
  const now = readCache<Page<T>>(key, true);
  return now && now.items.length > Math.max(loaded, fresh.items.length) ? now : fresh;
}

async function extendListing<T>(key: string, get: Listing<T>): Promise<void> {
  const cur = readCache<Page<T>>(key, true);
  if (!cur || cur.next_offset == null) return;
  const next = await get(LIST_PAGE, cur.next_offset);
  // Append onto the entry as it is now, and only if it still ends where this
  // page begins: a refresh (or an account switch) may have replaced it.
  const now = readCache<Page<T>>(key, true);
  if (!now || now.next_offset !== cur.next_offset) return;
  writeCache<Page<T>>(
    key,
    {
      items: now.items.concat(next.items),
      total: next.total ?? now.total,
      next_offset: next.next_offset,
    },
    true,
  );
}

export const fetchPlaylists = () => refetchListing(PLAYLISTS_KEY, api.getMyPlaylists);
export const loadMorePlaylists = () => extendListing(PLAYLISTS_KEY, api.getMyPlaylists);
export const fetchSavedAlbums = () => refetchListing(ALBUMS_KEY, api.getSavedAlbums);
export const loadMoreSavedAlbums = () => extendListing(ALBUMS_KEY, api.getSavedAlbums);

export function playlistTracksKey(id: string): string {
  return `pl-tracks:${id}`;
}

export function fetchPlaylistTracks(id: string): Promise<PlaylistTracks> {
  const loaded = readCache<PlaylistTracks>(playlistTracksKey(id))?.tracks.length ?? 0;
  return api.getPlaylistTracks(id, Math.max(PLAYLIST_FETCH, loaded), 0);
}
