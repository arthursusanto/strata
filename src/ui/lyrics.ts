import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { Lyrics, LyricsVersion, RememberedLyrics, Track } from "../lib/types";
import { noteLyricsShown, pickVersion, rememberedVersion } from "./lyricOffset";
import { clearLyricsCache, lyricsCacheGeneration, readLyricsCache, writeLyricsCache } from "./lyricsCache";
import { granularityOf, type LyricsGranularity } from "./lyricsMath";
import { useUi } from "./store";

export { activeLineIndex, granularityOf, type LyricsGranularity } from "./lyricsMath";
export { clearLyricsCache };

export type PickOutcome = "shown" | "failed" | "superseded";

export type LyricsState = {
  status: "idle" | "loading" | "ready";
  lyrics: Lyrics | null;
  granularity: LyricsGranularity;
  failed: boolean;
  retry: () => void;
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
  // Only the newest request's answer may be shown or cached.
  const latest = useRef(0);

  useEffect(() => {
    const id = ++latest.current;
    if (!track || !key) {
      setState(IDLE);
      return;
    }
    if (!online || track.uri.startsWith("spotify:episode:")) {
      // Opted out: no request, and no cached text either.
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
      // Gone, edited, or a stand-in for the picked timings: not the pick.
      if (!ly || ly.version?.fingerprint !== version.fingerprint) return "failed";
      pickVersion(key, ly.version);
      writeLyricsCache(key, ly);
      noteLyricsShown(key, ly);
      setState(ready(ly));
      return "shown";
    },
  };
}
