// The peek drawer and the library views must use the same cache keys and
// the same fetch: key collisions with different limits would race.

import { api } from "../lib/api";
import type { Page, PlaylistTracks } from "../lib/types";
import { readCache, writeCache } from "./queryCache";

/** The backend clamps at 2000. */
const PLAYLIST_FETCH = 1000;
export const LIST_PAGE = 200;

export const LIBRARY_TTL = 15_000;
export const TRACKS_TTL = 60_000;
export const LIKED_TTL = 5 * 60_000;

/** The suffix versions the persisted entry's shape. */
export const PLAYLISTS_KEY = "my-playlists:2";
export const ALBUMS_KEY = "saved-albums:2";

type Listing<T> = (limit: number, offset: number) => Promise<Page<T>>;

async function refetchListing<T>(key: string, get: Listing<T>): Promise<Page<T>> {
  const loaded = readCache<Page<T>>(key, true)?.items.length ?? 0;
  const fresh = await get(Math.max(LIST_PAGE, loaded), 0);
  // "Show more" may have grown the list while this fetched.
  const now = readCache<Page<T>>(key, true);
  return now && now.items.length > Math.max(loaded, fresh.items.length) ? now : fresh;
}

async function extendListing<T>(key: string, get: Listing<T>): Promise<void> {
  const cur = readCache<Page<T>>(key, true);
  if (!cur || cur.next_offset == null) return;
  const next = await get(LIST_PAGE, cur.next_offset);
  // A refresh or an account switch may have replaced the entry meanwhile.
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
