import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { api, onPlaybackEvent } from "./api";
import { imageUrl } from "./format";
import {
  liveDisallows,
  liveOverrides as liveAt,
  liveState,
  nextHintFresh,
  playStateOverride,
  positionAt,
  previousIntent,
  stepLyricClock,
  type Overrides,
} from "./playerMath";
import { onFrames } from "../ui/frameClock";
import { INK_FRAME_MS } from "../ui/inkPool";
import { currentLyricOffset, noteStaleness, onOffsetChange } from "../ui/lyricOffset";
import { SWEEP_MODE, VISUAL_TICK_MS } from "../ui/visualCadence";
import { sceneShown, subscribeWindowShown } from "../ui/windowShown";
import type {
  PlaybackDisallows,
  PlaybackEvent,
  PlaybackState,
  Queue,
  RepeatMode,
  Track,
} from "./types";

// Long enough that a slow poll round-trip can't expire an override before the
// confirming snapshot lands (1600ms flicked controls back on bad Wi-Fi).
const OVERRIDE_MS = 2500;
// A track swap's confirming snapshot can take a full nudge+settle+poll cycle.
const TRACK_OVERRIDE_MS = 4000;
// A play/pause Spotify hasn't reported yet is held this long at most:
// expiring on the usual clock hands the screen back to the old state, and a
// paused song's lyrics run on until the next poll.
const PLAY_CONFIRM_MS = 10_000;

export type SessionHealth = "ok" | "unreachable" | "revoked";

type PlayerState = {
  server: PlaybackState | null;
  authorized: boolean;
  session: SessionHealth;
  serverAt: number; // performance.now() when `server` arrived
  overrides: Overrides | null;
  nextTrack: Track | null;
  nextTrackAt: number;

  applySnapshot: (ev: PlaybackEvent) => void;
  preview: (p: Partial<Overrides>) => void;

  togglePlay: () => Promise<void>;
  next: () => Promise<void>;
  previous: () => Promise<void>;
  seek: (ms: number) => Promise<void>;
  setVolume: (percent: number) => Promise<void>;
  toggleShuffle: () => Promise<void>;
  cycleRepeat: () => Promise<void>;
};

const REPEAT_CYCLE: RepeatMode[] = ["off", "context", "track"];

const skipHooks = new Set<() => void>();
export function onSkip(fn: () => void): () => void {
  skipHooks.add(fn);
  return () => {
    skipHooks.delete(fn);
  };
}

export const usePlayerStore = create<PlayerState>((set, get) => {
  const RENEW_LEAD_MS = 100;
  let playPress = { playing: false, at: -Infinity };
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  const armExpiry = (expiresAt: number, renewable = true) => {
    if (expiryTimer) clearTimeout(expiryTimer);
    const now = performance.now();
    if (renewable && expiresAt - now > RENEW_LEAD_MS) {
      expiryTimer = setTimeout(() => {
        const { overrides: o, server } = get();
        const limit = playPress.at + PLAY_CONFIRM_MS;
        const unconfirmed =
          o?.is_playing === playPress.playing &&
          o.expiresAt === expiresAt &&
          server?.is_playing !== o.is_playing &&
          limit > expiresAt;
        if (!unconfirmed) return armExpiry(expiresAt, false);
        const renewed = Math.min(performance.now() + OVERRIDE_MS, limit);
        set({ overrides: { ...o, expiresAt: renewed } });
        armExpiry(renewed);
      }, expiresAt - now - RENEW_LEAD_MS);
      return;
    }
    expiryTimer = setTimeout(
      () => {
        expiryTimer = null;
        set((s) =>
          s.overrides && s.overrides.expiresAt <= performance.now() ? { overrides: null } : s,
        );
      },
      Math.max(expiresAt - now, 0) + 1,
    );
  };
  const patch = (p: Partial<Overrides>, ttl = OVERRIDE_MS) => {
    const expiresAt = performance.now() + ttl;
    set((s) => ({ overrides: { ...(liveAt(s, performance.now()) ?? {}), ...p, expiresAt } }));
    armExpiry(expiresAt);
  };
  const drop = (...keys: (keyof Overrides)[]) =>
    set((s) => {
      if (!s.overrides) return s;
      const rest = { ...s.overrides };
      for (const k of keys) delete rest[k];
      return { overrides: Object.keys(rest).length > 1 ? rest : null };
    });
  const rollback =
    (...keys: (keyof Overrides)[]) =>
    (e: unknown) => {
      drop(...keys);
      reportError(e);
    };

  return {
    server: null,
    authorized: false,
    session: "ok",
    serverAt: 0,
    overrides: null,
    nextTrack: null,
    nextTrackAt: 0,

    applySnapshot: (ev) => {
      if (ev.staleness_ms != null) noteStaleness(ev.staleness_ms);
      set((s) => {
        const server = shareStablePlaybackRefs(s.server, liveState(ev.state));
        let overrides = liveAt(s, performance.now());
        if (
          overrides &&
          (overrides.progress_ms != null || overrides.item != null) &&
          ev.state?.item?.uri !== s.server?.item?.uri
        ) {
          const { progress_ms: _p, progressAt: _a, item: _i, ...rest } = overrides;
          overrides = Object.keys(rest).length > 1 ? (rest as Overrides) : null;
        }
        return {
          server,
          authorized: ev.authorized,
          session: ev.session ?? (ev.authorized ? "ok" : "unreachable"),
          serverAt: performance.now(),
          overrides,
        };
      });
    },

    preview: (p) => {
      if (p.progress_ms != null) snapLyricClock();
      patch(p);
    },

    togglePlay: async () => {
      // Play never starts other content: a start would replace the session
      // and its queue.
      const playing = effective(get()).isPlaying;
      playPress = { playing: !playing, at: performance.now() };
      patch(playStateOverride(get(), !playing, performance.now()));
      await (playing ? api.pause() : api.resume()).catch(
        rollback("is_playing", "progress_ms", "progressAt"),
      );
    },

    next: async () => {
      skipHooks.forEach((fn) => fn());
      const { nextTrack: hint, nextTrackAt } = get();
      const swap = hint != null && nextHintFresh(performance.now() - nextTrackAt);
      if (swap) {
        patch(
          { item: hint, progress_ms: 0, progressAt: performance.now(), is_playing: true },
          TRACK_OVERRIDE_MS,
        );
        set({ nextTrack: null });
      } else {
        // A swap still showing from a Next just before stays until the
        // snapshot lands: clearing it flashes back to the song skipped from.
        set((s) => {
          const o = liveAt(s, performance.now());
          return { overrides: o?.item ? o : null };
        });
      }
      await api.next().catch((e) => {
        drop("item", "progress_ms", "progressAt", "is_playing");
        if (swap) refreshNextTrack();
        reportError(e);
      });
    },

    previous: async () => {
      skipHooks.forEach((fn) => fn());
      const now = performance.now();
      if (previousIntent(positionAt(get(), now)) === "restart") {
        snapLyricClock();
        patch({ progress_ms: 0, progressAt: now });
        await api.seek(0).catch(rollback("progress_ms", "progressAt"));
        return;
      }
      set({ overrides: null });
      await api.previous().catch(reportError);
    },

    seek: async (ms) => {
      snapLyricClock();
      patch({ progress_ms: ms, progressAt: performance.now() });
      await api.seek(Math.round(ms)).catch(rollback("progress_ms", "progressAt"));
    },

    setVolume: async (percent) => {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      patch({ volume: clamped });
      await api.setVolume(clamped).catch(rollback("volume"));
    },

    toggleShuffle: async () => {
      const next = !effective(get()).shuffle;
      patch({ shuffle_state: next });
      set({ nextTrack: null });
      await api.setShuffle(next).catch(rollback("shuffle_state"));
    },

    cycleRepeat: async () => {
      const cur = effective(get()).repeat;
      const next = REPEAT_CYCLE[(REPEAT_CYCLE.indexOf(cur) + 1) % REPEAT_CYCLE.length];
      patch({ repeat_state: next });
      set({ nextTrack: null });
      await api.setRepeat(next).catch(rollback("repeat_state"));
    },
  };
});

/** Heartbeats carry unchanged track/device/context payloads as new objects:
 *  reusing the old references keeps `usePlayer()` consumers from
 *  re-rendering. */
function shareStablePlaybackRefs(
  previous: PlaybackState | null,
  incoming: PlaybackState | null,
): PlaybackState | null {
  if (!previous || !incoming) return incoming;
  const sameDevice =
    previous.device?.id === incoming.device?.id &&
    previous.device?.name === incoming.device?.name &&
    previous.device?.device_type === incoming.device?.device_type &&
    previous.device?.is_active === incoming.device?.is_active &&
    previous.device?.volume_percent === incoming.device?.volume_percent &&
    previous.device?.is_restricted === incoming.device?.is_restricted &&
    previous.device?.supports_volume === incoming.device?.supports_volume;
  const sameContext =
    previous.context?.uri === incoming.context?.uri &&
    previous.context?.context_type === incoming.context?.context_type;
  return {
    ...incoming,
    item: sameItem(previous.item, incoming.item) ? previous.item : incoming.item,
    device: sameDevice ? previous.device : incoming.device,
    context: sameContext ? previous.context : incoming.context,
    disallows: sameDisallows(previous.disallows, incoming.disallows)
      ? previous.disallows
      : incoming.disallows,
  };
}

/** A first snapshot that came back degraded (no album, no duration) must not
 *  outlive the full one. */
function sameItem(a: Track | null, b: Track | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.uri === b.uri &&
    a.duration_ms === b.duration_ms &&
    a.album?.id === b.album?.id &&
    (a.album?.images?.length ?? 0) === (b.album?.images?.length ?? 0)
  );
}

function sameDisallows(a: PlaybackDisallows | null, b: PlaybackDisallows | null): boolean {
  if (!a || !b) return a === b;
  const keys = Object.keys(a) as (keyof PlaybackDisallows)[];
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

function reportError(e: unknown) {
  console.error("[player]", e);
}

export type EffectiveView = {
  authorized: boolean;
  session: SessionHealth;
  hasPlayback: boolean;
  track: PlaybackState["item"];
  device: PlaybackState["device"];
  disallows: PlaybackDisallows | null;
  contextUri: string | null;
  isPlaying: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  volume: number;
  durationMs: number;
};

function liveOverrides(s: PlayerState): Overrides | null {
  return liveAt(s, performance.now());
}

function effective(s: PlayerState): EffectiveView {
  const o = liveOverrides(s);
  const track = o?.item ?? s.server?.item ?? null;
  const isPlaying = o?.is_playing ?? s.server?.is_playing ?? false;
  return {
    authorized: s.authorized,
    session: s.session,
    hasPlayback: !!s.server,
    track,
    device: s.server?.device ?? null,
    disallows: liveDisallows(s.server?.disallows ?? null, s.server?.is_playing, isPlaying),
    contextUri: s.server?.context?.uri ?? null,
    isPlaying,
    shuffle: o?.shuffle_state ?? s.server?.shuffle_state ?? false,
    repeat: o?.repeat_state ?? s.server?.repeat_state ?? "off",
    volume: o?.volume ?? s.server?.device?.volume_percent ?? 0,
    durationMs: track?.duration_ms ?? 0,
  };
}

/** `useShallow` keeps the derived object stable between renders, which
 *  React's useSyncExternalStore requires. */
export function usePlayer(): EffectiveView {
  return usePlayerStore(useShallow(effective));
}

export function playerView(): EffectiveView {
  return effective(usePlayerStore.getState());
}

function computePosition(s: PlayerState): number {
  return positionAt(s, performance.now());
}

export function useProgress(stepMs = 0): number {
  const [pos, setPos] = useState(0);
  useEffect(() => {
    let stopFrames: (() => void) | null = null;
    let shown = -Infinity;
    const isPlaying = () => {
      const s = usePlayerStore.getState();
      return liveOverrides(s)?.is_playing ?? s.server?.is_playing ?? false;
    };
    // On a clock frame the render is flushed at once: a scheduled render
    // would land on a frame of its own.
    const publish = (onFrame: boolean) => {
      const p = computePosition(usePlayerStore.getState());
      const moved = onFrame || stepMs <= 0 ? p !== shown : Math.abs(p - shown) >= stepMs;
      if (!moved) return;
      shown = p;
      if (onFrame) flushSync(() => setPos(p));
      else setPos(p);
    };
    const stop = () => {
      stopFrames?.();
      stopFrames = null;
    };
    const ensureTicking = () => {
      publish(false);
      if (!sceneShown() || !isPlaying()) stop();
      else stopFrames ??= onFrames(stepMs > 0 ? stepMs : INK_FRAME_MS, () => publish(true));
    };
    const unsub = usePlayerStore.subscribe(ensureTicking);
    const unsubShown = subscribeWindowShown(ensureTicking);
    ensureTicking();
    return () => {
      stop();
      unsub();
      unsubShown();
    };
  }, [stepMs]);
  return pos;
}

/**
 * One shared loop for every lyric consumer, stepped on the frame clock so a
 * word-fill update never costs a compositor frame of its own. The gradient
 * word fill steps at ~10Hz instead: it re-rasterizes the glowing line every
 * publish, and at 165Hz that pinned a whole core in the GPU process
 * (measured 2026-07-23).
 */
type LyricsSub = (t: number) => void;
const LYRIC_TICK_MS = SWEEP_MODE === "gradient" ? VISUAL_TICK_MS : INK_FRAME_MS;
const lyricsSubs = new Set<LyricsSub>();
let lyricsStop: (() => void) | null = null;
let lyricsShown: number | null = null;
let lyricsPublished = -Infinity;
let lyricsLast = 0;
let lyricsStoreUnsub: (() => void) | null = null;
let lyricsOffsetUnsub: (() => void) | null = null;
let lyricsShownUnsub: (() => void) | null = null;
let lyricsTarget = 0;
let lyricsPlaying = false;

function readLyricsTarget(): void {
  const s = usePlayerStore.getState();
  const o = liveOverrides(s);
  const item = o?.item ?? s.server?.item;
  lyricsTarget = computePosition(s) + currentLyricOffset(item ? (item.id ?? item.uri) : null);
  lyricsPlaying = o?.is_playing ?? s.server?.is_playing ?? false;
}

function ensureLyricsTick() {
  if (lyricsStop != null || lyricsSubs.size === 0 || !sceneShown()) return;
  readLyricsTarget();
  if (!lyricsPlaying && lyricsShown != null && Math.abs(lyricsTarget - lyricsShown) < 1) return;
  lyricsLast = performance.now();
  lyricsStop = onFrames(LYRIC_TICK_MS, lyricsTick);
}

function stopLyricsTick() {
  lyricsStop?.();
  lyricsStop = null;
}

const publishLyrics = (fn: LyricsSub) => fn(lyricsPublished);

/** Call before the seek's override lands, so the store change that wakes the
 *  clock finds it unset. */
function snapLyricClock(): void {
  lyricsShown = null;
}

function lyricsTick() {
  if (!sceneShown()) return stopLyricsTick();
  readLyricsTarget();
  const now = performance.now();
  lyricsShown = stepLyricClock(lyricsShown, lyricsTarget, now - lyricsLast, lyricsPlaying);
  lyricsLast = now;
  // Half a tick: the rate warp can slow the clock to 0.55x.
  const settled = !lyricsPlaying && Math.abs(lyricsTarget - lyricsShown) < 1;
  const moved = Math.abs(lyricsShown - lyricsPublished);
  if (moved >= LYRIC_TICK_MS / 2 || (settled && moved > 0)) {
    lyricsPublished = lyricsShown;
    lyricsSubs.forEach(publishLyrics);
  }
  if (settled) stopLyricsTick();
}

export function subscribeLyricsProgress(fn: LyricsSub): () => void {
  lyricsSubs.add(fn);
  if (lyricsSubs.size === 1) {
    lyricsShown = null;
    lyricsPublished = -Infinity;
    lyricsLast = performance.now();
    lyricsStoreUnsub = usePlayerStore.subscribe(ensureLyricsTick);
    lyricsShownUnsub = subscribeWindowShown(ensureLyricsTick);
    // A glide would light the calibrated line late, or never.
    lyricsOffsetUnsub = onOffsetChange(() => {
      snapLyricClock();
      ensureLyricsTick();
    });
    readLyricsTarget();
    fn(lyricsTarget);
    ensureLyricsTick();
  }
  return () => {
    lyricsSubs.delete(fn);
    if (lyricsSubs.size === 0) {
      stopLyricsTick();
      lyricsStoreUnsub?.();
      lyricsStoreUnsub = null;
      lyricsShownUnsub?.();
      lyricsShownUnsub = null;
      lyricsOffsetUnsub?.();
      lyricsOffsetUnsub = null;
    }
  };
}

/** Never the raw play position: that misses the lyric offset. */
export function lyricsPositionNow(): number {
  if (lyricsSubs.size > 0 && Number.isFinite(lyricsPublished)) return lyricsPublished;
  const s = usePlayerStore.getState();
  const item = liveOverrides(s)?.item ?? s.server?.item;
  return computePosition(s) + currentLyricOffset(item ? (item.id ?? item.uri) : null);
}

export function fetchQueue(): Promise<Queue> {
  const uri = usePlayerStore.getState().server?.item?.uri ?? null;
  return api.getQueue().then((q) => {
    if (uri && usePlayerStore.getState().server?.item?.uri === uri) {
      const next = q.queue[0] ?? null;
      usePlayerStore.setState({ nextTrack: next, nextTrackAt: performance.now() });
      // Preload the cover so an optimistic next() paints instantly.
      const url = imageUrl(next?.album?.images, 640);
      if (url) new Image().src = url;
    }
    return q;
  });
}

export function refreshNextTrack(): void {
  if (!usePlayerStore.getState().server?.item) {
    usePlayerStore.setState({ nextTrack: null });
    return;
  }
  fetchQueue().catch(() => {});
}

export function primePlayback(): void {
  api.getPlayback().then(
    (state) => usePlayerStore.getState().applySnapshot({ state, authorized: true }),
    () => {},
  );
}

export function initPlayerSync(): () => void {
  const unlistenPromise = onPlaybackEvent((ev) => usePlayerStore.getState().applySnapshot(ev));
  primePlayback();
  let lastUri: string | null = null;
  const unsub = usePlayerStore.subscribe((s) => {
    const uri = s.server?.item?.uri ?? null;
    if (uri === lastUri) return;
    lastUri = uri;
    refreshNextTrack();
  });
  return () => {
    unsub();
    unlistenPromise.then((fn) => fn()).catch(() => {});
  };
}
