// Liked Songs is Spotify's collection context, `spotify:user:<id>:collection`
// (the desktop client doesn't play `uris` starts). The client reports it back
// as a playlist ("Liked Songs", a spotify:playlist URI), not as the URI it
// was started with, so `isLikedContext` knows both.
//
// Turning shuffle off and on again after the start deals a fresh order:
// switching on a shuffle that is already on keeps its old order.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import type { Track } from "../lib/types";
import { cacheAccount } from "./queryCache";
import { onDevice } from "./startDevice";

let startSeq = 0;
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
  }
}

export function cancelLikedStart(): void {
  startSeq++;
}

export function likedStartToken(): number {
  return startSeq;
}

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
      }
    }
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

export function playLikedTrack(track: string): Promise<void> {
  return start(track, false);
}

export function playLiked(tracks: Track[], startIndex: number): Promise<void> {
  return start(tracks[startIndex].uri, false);
}

export function shuffleLiked(tracks: Track[]): Promise<void> {
  if (tracks.length === 0) return Promise.resolve();
  const pick = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
  return start(tracks[Math.floor(pick * tracks.length)].uri, true);
}
