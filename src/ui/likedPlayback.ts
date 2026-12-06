// Liked Songs playback: Spotify's own collection context,
// `spotify:user:<id>:collection`, started at a track. It plays on through
// the whole library by itself. (Strata used to play the loaded list as a
// `uris` window and keep it flowing with queue appends; the desktop client
// no longer plays `uris` starts at all.) The client reports the collection
// back as a playlist ("Liked Songs", a spotify:playlist URI), not as the URI
// it was started with, so `isLikedContext` knows both.
//
// Shuffle is Spotify's own, over the whole library rather than just the
// loaded list: the first track is a uniform pick from the loaded list, and
// turning shuffle off and on again after the start deals a fresh order
// (switching on a shuffle that is already on keeps its old order).

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import type { Track } from "../lib/types";
import { cacheAccount } from "./queryCache";
import { onDevice } from "./startDevice";

let startSeq = 0;
/** What the client reported as the context of the last Liked Songs start,
 *  and for whom. Kept across restarts: a Liked Songs session the client
 *  restores after one must still read as Liked Songs (its page's Play then
 *  resumes it instead of starting over). Private to the account
 *  (account.ts clears it). */
const REPORTED_KEY = "strata.likedContext";
let reported: { account: string; uri: string } | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(REPORTED_KEY) ?? "null");
  } catch {
    return null;
  }
})();

export function clearLikedContext(): void {
  reported = null;
  try {
    localStorage.removeItem(REPORTED_KEY);
  } catch {
    /* best-effort */
  }
}

/** Abandon a Liked Songs start still waiting for its list, because something
 *  else is taking over playback (every other start path calls this). */
export function cancelLikedStart(): void {
  startSeq++;
}

/** Moves whenever a start takes over playback. A caller that awaits before
 *  starting compares it across the wait: if it moved, a newer start owns
 *  playback and the late one must not land. */
export function likedStartToken(): number {
  return startSeq;
}

/** Is `uri` the Liked Songs context, as Spotify reports it? */
export function isLikedContext(uri: string): boolean {
  return (
    (reported != null && reported.account === cacheAccount() && uri === reported.uri) ||
    /^spotify:user:[^:]+:collection$/.test(uri)
  );
}

async function start(track: string, shuffle: boolean): Promise<void> {
  cancelLikedStart();
  const seq = startSeq;
  const user = cacheAccount();
  if (!user) {
    console.error("[strata] liked songs: no signed-in account");
    return;
  }
  try {
    const uri = await onDevice((d) =>
      api.playContextTrack(`spotify:user:${user}:collection`, track, d),
    );
    if (uri && uri !== reported?.uri) {
      reported = { account: user, uri };
      try {
        localStorage.setItem(REPORTED_KEY, JSON.stringify(reported));
      } catch {
        /* best-effort */
      }
    }
    // A newer start owns playback now: leave its shuffle alone.
    if (seq !== startSeq) return;
    if (shuffle) await api.setShuffle(false);
    await api.setShuffle(shuffle);
  } catch (e) {
    console.error("[strata]", e);
    return;
  }
  usePlayerStore.setState({ overrides: null });
  usePlayerStore.getState().preview({ shuffle_state: shuffle });
}

/** Play Liked Songs in order from `track`, loaded or not. */
export function playLikedTrack(track: string): Promise<void> {
  return start(track, false);
}

/** Play Liked Songs in order from the loaded list's `startIndex`. */
export function playLiked(tracks: Track[], startIndex: number): Promise<void> {
  return start(tracks[startIndex].uri, false);
}

/** Play all of Liked Songs shuffled, starting at a random loaded track. */
export function shuffleLiked(tracks: Track[]): Promise<void> {
  if (tracks.length === 0) return Promise.resolve();
  const pick = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
  return start(tracks[Math.floor(pick * tracks.length)].uri, true);
}
