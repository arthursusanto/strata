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

export function currentUser(): UserProfile | null {
  return user;
}

export function setAccount(u: UserProfile): void {
  user = u;
  setCacheAccount(u.id);
}

/** The backend's logout clears the whole WebView2 profile (the only way to
 *  end the embedded Spotify web session), which also empties this origin's
 *  localStorage, so these are carried across the wipe by hand. */
const PREFERENCE_KEYS = [
  "strata.backdrop",
  "strata.wordSync",
  "strata.likedDepth",
  "strata.lyricsOn",
  "strata.lyricsNetwork",
  "strata.lyricAutoOffset",
  "strata.deviceVolumes",
];

export async function logout(): Promise<void> {
  const kept = PREFERENCE_KEYS.map((k) => [k, localStorage.getItem(k)] as const);
  await api.logout();
  try {
    for (const [k, v] of kept) if (v != null) localStorage.setItem(k, v);
  } catch {
  }
  clearPrivateState();
}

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
