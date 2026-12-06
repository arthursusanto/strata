// The signed-in account boundary. Everything private to an account — the
// library cache, remembered playback (and what Liked Songs reports itself
// as), lyric calibrations and the remembered lyrics versions, the lyrics
// cache, the drawer's playlist choice, the optimistic session hint — is
// scoped to it here, and forgotten together on logout or when the session
// is revoked, so the next account can never see the previous one's data.

import { api } from "../lib/api";
import type { UserProfile } from "../lib/types";
import { clearLastPlayed } from "./lastPlayed";
import { clearLikedContext } from "./likedPlayback";
import { clearLyricChoices } from "./lyricOffset";
import { clearLyricsCache } from "./lyrics";
import { resetCache, setCacheAccount } from "./queryCache";
import { clearHadSession } from "./sessionHint";
import { useUi } from "./store";

let user: UserProfile | null = null;

/** The validated profile of this session (null until the session check
 *  behind the optimistic gate completes). */
export function currentUser(): UserProfile | null {
  return user;
}

/** A session was validated: scope private state to this account. If it is a
 *  different account from the one persisted, the caches switch (and clear)
 *  before any library list can render. */
export function setAccount(u: UserProfile): void {
  user = u;
  setCacheAccount(u.id);
}

/** Settings that belong to this machine, not to an account. The backend's
 *  logout clears the whole WebView2 profile (the only way to end the embedded
 *  Spotify web session), which also empties this origin's localStorage, so
 *  they are carried across the wipe by hand. */
const PREFERENCE_KEYS = [
  "strata.backdrop",
  "strata.wordSync",
  "strata.likedDepth",
  "strata.lyricsOn",
  "strata.lyricsNetwork",
  "strata.lyricAutoOffset",
  "strata.deviceVolumes",
];

/** Log out: end the API session and the embedded web session (backend), then
 *  forget everything private to the account. Machine preferences survive. */
export async function logout(): Promise<void> {
  const kept = PREFERENCE_KEYS.map((k) => [k, localStorage.getItem(k)] as const);
  await api.logout();
  try {
    for (const [k, v] of kept) if (v != null) localStorage.setItem(k, v);
  } catch {
    /* best-effort */
  }
  clearPrivateState();
}

/** Logout / revoked session: forget everything private to the account.
 *  In-flight fetches are discarded by their generation checks. */
export function clearPrivateState(): void {
  user = null;
  resetCache();
  setCacheAccount(null);
  clearHadSession();
  clearLastPlayed();
  clearLikedContext();
  clearLyricChoices();
  clearLyricsCache();
  useUi.getState().setPeekPlaylist(null);
  useUi.getState().resetForAccountChange();
}
