// Lyrics fetching. One fetch per track (cached — see lyricsCache.ts for the
// found / not-found / failed semantics), gated by the "fetch lyrics online"
// preference: when that is off no provider is contacted at all. Each lookup
// passes back the version remembered for the track (lyricOffset.ts), so the
// timings a calibration was made for come back on the next listen.

import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { Lyrics, LyricsVersion, RememberedLyrics, Track } from "../lib/types";
import { noteLyricsShown, pickVersion, rememberedVersion } from "./lyricOffset";
import { clearLyricsCache, lyricsCacheGeneration, readLyricsCache, writeLyricsCache } from "./lyricsCache";
import { granularityOf, type LyricsGranularity } from "./lyricsMath";
import { useUi } from "./store";

export { activeLineIndex, granularityOf, wordProgress, type LyricsGranularity } from "./lyricsMath";
export { clearLyricsCache };

/** How a hand pick ended: shown; failed (the lyrics on screen stay); or
 *  superseded by a newer pick, another track or a cleared account. */
export type PickOutcome = "shown" | "failed" | "superseded";

export type LyricsState = {
  status: "idle" | "loading" | "ready";
  lyrics: Lyrics | null;
  granularity: LyricsGranularity;
  /** The providers couldn't be reached — distinct from "no lyrics exist".
   *  Nothing is cached, so `retry` (or the next visit) fetches again. */
  failed: boolean;
  retry: () => void;
  /** Show this version from now on (the version picker): fetched by id while
   *  the lyrics on screen stay, then remembered as a hand pick. */
  choose: (version: LyricsVersion) => Promise<PickOutcome>;
};

type Result = Omit<LyricsState, "retry" | "choose">;

const IDLE: Result = { status: "idle", lyrics: null, granularity: "none", failed: false };
const LOADING: Result = { status: "loading", lyrics: null, granularity: "none", failed: false };
const FAILED: Result = { status: "ready", lyrics: null, granularity: "none", failed: true };
const ready = (ly: Lyrics | null): Result => ({
  status: "ready",
  lyrics: ly,
  granularity: granularityOf(ly),
  failed: false,
});

/** Peek at already-fetched lyrics (energy proxy) — no fetch, no subscription. */
export function getCachedLyrics(key: string): Lyrics | null | undefined {
  return readLyricsCache(key);
}

// Primary artist only: lyric databases index by main artist, and the full
// "A, B, C" join made multi-artist tracks miss word-synced matches.
const lookup = (track: Track, remembered: RememberedLyrics | undefined) =>
  api.getLyrics(
    track.name,
    track.artists?.[0]?.name ?? "",
    track.album?.name ?? "",
    track.duration_ms,
    track.explicit ?? false,
    remembered,
  );

export function useLyrics(track: Track | null): LyricsState {
  const key = track ? (track.id ?? track.uri) : null;
  const online = useUi((s) => s.lyricsNetwork);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Result>(IDLE);
  // The newest request (a lookup or a pick): only its answer may be shown
  // or cached. An older one landing late (a slow first pick after a second
  // one) would otherwise put its version in the cache, and the next visit
  // would show it in place of the hand pick.
  const latest = useRef(0);

  useEffect(() => {
    const id = ++latest.current;
    if (!track || !key) {
      setState(IDLE);
      return;
    }
    if (!online || track.uri.startsWith("spotify:episode:")) {
      // Privacy opt-out: no request, and no cached text either — the pane
      // is unavailable, not merely empty. A podcast episode has no lyrics
      // to look up.
      noteLyricsShown(key, null);
      setState(ready(null));
      return;
    }
    const cached = readLyricsCache(key);
    if (cached !== undefined) {
      noteLyricsShown(key, cached);
      setState(ready(cached));
      return;
    }
    const gen = lyricsCacheGeneration();
    setState(LOADING);
    lookup(track, rememberedVersion(key)).then(
      (ly) => {
        // Superseded, or the account was cleared mid-fetch (the result
        // belongs to it).
        if (id !== latest.current || gen !== lyricsCacheGeneration()) return;
        writeLyricsCache(key, ly);
        noteLyricsShown(key, ly);
        setState(ready(ly));
      },
      () => {
        if (id === latest.current && gen === lyricsCacheGeneration()) setState(FAILED);
      },
    );
    return () => {
      latest.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, online, attempt]);

  return {
    ...state,
    retry: () => setAttempt((n) => n + 1),
    choose: async (version) => {
      if (!track || !key) return "superseded";
      const id = ++latest.current;
      const gen = lyricsCacheGeneration();
      let ly: Lyrics | null;
      try {
        ly = await lookup(track, { version, pinned: true });
      } catch {
        return id === latest.current ? "failed" : "superseded";
      }
      if (id !== latest.current || gen !== lyricsCacheGeneration()) return "superseded";
      // Anything but those timings (gone, edited, or a stand-in for them)
      // is not the pick: nothing changes.
      if (!ly || ly.version?.fingerprint !== version.fingerprint) return "failed";
      pickVersion(key, ly.version);
      writeLyricsCache(key, ly);
      noteLyricsShown(key, ly);
      setState(ready(ly));
      return "shown";
    },
  };
}
