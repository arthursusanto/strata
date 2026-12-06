// The player store: the client-side half of the sync engine.
//
// The Rust loop pushes authoritative snapshots; this store makes them *feel*
// instant by (a) applying optimistic overrides the moment the user acts, and
// (b) interpolating the play position locally between snapshots. Overrides
// win only briefly (OVERRIDE_MS) — long enough for a nudged re-poll to confirm
// the change, after which server truth takes back over. A rejected command
// drops its override at once, and one timer clears expired overrides so the
// controls re-render exactly when server truth takes over (no polling).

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
// confirming snapshot lands (1600ms used to flick controls back on bad Wi-Fi).
const OVERRIDE_MS = 2500;
// Track-swap overrides live longer: next() shows the queued track instantly,
// and the confirming snapshot can take a full nudge+settle+poll cycle.
const TRACK_OVERRIDE_MS = 4000;
// A play/pause Spotify hasn't reported yet (a slow command, a snapshot that
// lags it) is held this long after the press at most: expiring on the usual
// clock hands the screen back to the old state, and a paused song's lyrics
// run on until the next poll.
const PLAY_CONFIRM_MS = 10_000;

/** Health of the Spotify session as reported by the sync loop. "revoked"
 *  is terminal: polling can't fix it, the app must return to the login gate. */
export type SessionHealth = "ok" | "unreachable" | "revoked";

type PlayerState = {
  server: PlaybackState | null;
  authorized: boolean;
  session: SessionHealth;
  serverAt: number; // performance.now() when `server` arrived
  overrides: Overrides | null;
  /** Head of the queue — powers optimistic next(). Trusted only while fresh
   *  (see `nextTrackAt`): the queue can change in Spotify without any event. */
  nextTrack: Track | null;
  nextTrackAt: number;

  applySnapshot: (ev: PlaybackEvent) => void;
  /** Apply an optimistic override WITHOUT issuing a command (keyboard seek
   *  accumulation, shuffle-on-play). Server truth reclaims it on expiry. */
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

/** Called when the user skips (next/previous) — before the command goes out —
 *  so pending work aimed at the outgoing track (a keyboard seek) can drop. */
const skipHooks = new Set<() => void>();
export function onSkip(fn: () => void): () => void {
  skipHooks.add(fn);
  return () => {
    skipHooks.delete(fn);
  };
}

export const usePlayerStore = create<PlayerState>((set, get) => {
  // One timer for override expiry: fires at the latest expiresAt and clears
  // the overrides if they really have lapsed, so subscribed controls
  // re-render at the TTL instead of whenever the next snapshot happens by.
  // Just before that it looks once: a play/pause the server doesn't show
  // yet is renewed instead (PLAY_CONFIRM_MS).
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
  // Merge an optimistic patch, preserving any still-live override fields.
  const patch = (p: Partial<Overrides>, ttl = OVERRIDE_MS) => {
    const expiresAt = performance.now() + ttl;
    set((s) => ({ overrides: { ...(liveAt(s, performance.now()) ?? {}), ...p, expiresAt } }));
    armExpiry(expiresAt);
  };
  // A rejected command: forget just its override so server truth shows
  // again immediately (the quiet-error UX stays — console only, no toast).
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
        // A server-side track change invalidates any optimistic seek from the
        // old track AND any optimistic track swap (the swap is now either
        // confirmed by the real item or wrong — server wins either way).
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
      // Play/pause of whatever Spotify holds, the DJ included: Play never
      // starts other content (a start would replace the session, and its
      // queue, with something new).
      const playing = effective(get()).isPlaying;
      playPress = { playing: !playing, at: performance.now() };
      patch(playStateOverride(get(), !playing, performance.now()));
      await (playing ? api.pause() : api.resume()).catch(
        rollback("is_playing", "progress_ms", "progressAt"),
      );
    },

    next: async () => {
      // A keyboard seek still pending was aimed at the outgoing track.
      skipHooks.forEach((fn) => fn());
      // Optimistic swap: show the queued track immediately (cover, title,
      // lyrics all follow the effective track). The nudged snapshot confirms
      // or corrects within ~1s. Only while the hint is fresh — a stale head
      // would show a track that is no longer next until the snapshot lands.
      const { nextTrack: hint, nextTrackAt } = get();
      const swap = hint != null && nextHintFresh(performance.now() - nextTrackAt);
      if (swap) {
        patch(
          { item: hint, progress_ms: 0, progressAt: performance.now(), is_playing: true },
          TRACK_OVERRIDE_MS,
        );
        set({ nextTrack: null });
      } else {
        // No hint to show. A swap still showing from a Next just before
        // stays until the snapshot lands (clearing it flashed back to the
        // song skipped from); anything else (a seek on the outgoing track)
        // goes.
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
      // The queue reorders: its old head is no longer next.
      set({ nextTrack: null });
      await api.setShuffle(next).catch(rollback("shuffle_state"));
    },

    cycleRepeat: async () => {
      const cur = effective(get()).repeat;
      const next = REPEAT_CYCLE[(REPEAT_CYCLE.indexOf(cur) + 1) % REPEAT_CYCLE.length];
      patch({ repeat_state: next });
      // Repeat changes what comes next too.
      set({ nextTrack: null });
      await api.setRepeat(next).catch(rollback("repeat_state"));
    },
  };
});

/** Heartbeats need a fresh progress anchor, but their track/device/context
 * payloads are normally unchanged. Reuse those references so every
 * `usePlayer()` consumer does not re-render merely because serde allocated
 * equivalent nested objects. */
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

/** The same track, as completely described: a first snapshot that came back
 *  degraded (no album, no duration) must not outlive the full one. */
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
  // Console-only by owner call: the persistent connect pill covers the
  // actionable no-device case; a per-click toast was noise.
  console.error("[player]", e);
}

// --- Derived (effective) view ----------------------------------------------

export type EffectiveView = {
  authorized: boolean;
  session: SessionHealth;
  hasPlayback: boolean;
  track: PlaybackState["item"];
  device: PlaybackState["device"];
  /** Spotify's per-action refusals for what's playing (null = none known). */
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

/** React hook: the effective player view. `useShallow` caches the derived
 * object so the store snapshot stays stable between renders (required by
 * React's useSyncExternalStore) and re-renders only when a field changes. */
export function usePlayer(): EffectiveView {
  return usePlayerStore(useShallow(effective));
}

/** Imperative (non-hook) read of the effective view — keyboard handlers. */
export function playerView(): EffectiveView {
  return effective(usePlayerStore.getState());
}

/** Current interpolated play position in ms. */
function computePosition(s: PlayerState): number {
  return positionAt(s, performance.now());
}

/**
 * Smoothly-ticking play position for the progress bar, on the frame clock
 * (so its renders share the backdrop field's frames), with local state so
 * only the component calling it re-renders, not the tree.
 *
 * `stepMs` is the update cadence: a scrub bar (whose fill moves fractions of
 * a pixel per frame) drops from 60 renders/s to ~1000/stepMs without any
 * visible difference — and to ZERO renders while paused, hidden, or under a
 * Spotify page. 0 (default) updates on every clock frame (~60Hz).
 */
export function useProgress(stepMs = 0): number {
  const [pos, setPos] = useState(0);
  useEffect(() => {
    let stopFrames: (() => void) | null = null;
    let shown = -Infinity;
    const isPlaying = () => {
      const s = usePlayerStore.getState();
      return liveOverrides(s)?.is_playing ?? s.server?.is_playing ?? false;
    };
    // On a clock frame any movement renders, and renders at once: a
    // scheduled render would land on a frame of its own. Between frames
    // (store changes) only a jump of a step or more does (a seek).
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
 * The lyrics clock: like useProgress, but server corrections GLIDE instead of
 * jump. Every poll snaps the interpolated position slightly forward or back;
 * raw useProgress passes that snap through, which made the word fill flash
 * and hop a word on every resync. Here, while playing, the clock never moves
 * backward — small corrections warp the rate (0.55x–1.45x) until converged.
 * Only a real seek/track change (>1.5s delta) snaps instantly.
 *
 * ONE shared loop serves every consumer (ProgressWatcher + the active
 * WordFillLine used to each run their own smoothing, which could disagree by
 * a frame). It steps and publishes on every frame of the frame clock
 * (LYRIC_TICK_MS), the backdrop field's ~60Hz frames, so a word-fill update
 * never costs a compositor frame of its own: the word fill only slides
 * composited layers, nothing is re-rasterized (WordFillLine). (With the old
 * gradient word fill selected for comparison it steps at ~10Hz: that
 * re-rasterizes the glowing line every publish, and at 165Hz it pinned a
 * whole core in the GPU process, measured 2026-07-23.) Stops while the
 * window is hidden or minimized, a Spotify page covers the canvas
 * (`sceneShown`), or playback is paused and the clock has settled. Per step
 * it allocates nothing.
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
// What readLyricsTarget last read.
let lyricsTarget = 0;
let lyricsPlaying = false;

/** Read the calibrated play position the lyric clock steers to (auto
 *  poll-latency EMA + the user's per-track offset), and whether it plays,
 *  into `lyricsTarget` and `lyricsPlaying`. */
function readLyricsTarget(): void {
  const s = usePlayerStore.getState();
  const o = liveOverrides(s);
  const item = o?.item ?? s.server?.item;
  lyricsTarget = computePosition(s) + currentLyricOffset(item ? (item.id ?? item.uri) : null);
  lyricsPlaying = o?.is_playing ?? s.server?.is_playing ?? false;
}

function ensureLyricsTick() {
  if (lyricsStop != null || lyricsSubs.size === 0 || !sceneShown()) return;
  // Paused and settled (a heartbeat, an unrelated store change): nothing
  // would move, so the frame clock isn't woken for it.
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

/** A user seek moves the lyric clock at once: the glide that smooths poll
 *  corrections slowed through a short one (clicking the line being sung
 *  kept its sweep going instead of restarting it). Call before the seek's
 *  override lands, so the store change that wakes the clock finds it unset. */
function snapLyricClock(): void {
  lyricsShown = null;
}

function lyricsTick() {
  if (!sceneShown()) return stopLyricsTick();
  readLyricsTarget();
  const now = performance.now();
  lyricsShown = stepLyricClock(lyricsShown, lyricsTarget, now - lyricsLast, lyricsPlaying);
  lyricsLast = now;
  // Every tick while it moves (half a tick: the rate warp can slow it to
  // 0.55x); paused, in steps until it settles, then where it settled.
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
    // A new offset (a calibration, a reset) moves the clock at once, like a
    // seek: a glide would light the calibrated line late, or never.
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

/** The lyric clock's current value, for a consumer mounting between ticks:
 *  what the running clock last published (paused, it publishes nothing
 *  more), else the calibrated position it would start from. Never the raw
 *  play position — that misses the lyric offset, so a word-fill line
 *  remounted on it (word/line toggle) drew its edge elsewhere. */
export function lyricsPositionNow(): number {
  if (lyricsSubs.size > 0 && Number.isFinite(lyricsPublished)) return lyricsPublished;
  const s = usePlayerStore.getState();
  const item = liveOverrides(s)?.item ?? s.server?.item;
  return computePosition(s) + currentLyricOffset(item ? (item.id ?? item.uri) : null);
}

/** Fetch the queue once. Its head becomes the next-track hint (unless the
 *  track changed while fetching), so every reader of the queue — the queue
 *  panel included — keeps the optimistic next() honest. */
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

/** Refresh the next-track hint from the queue (used by optimistic next()). */
export function refreshNextTrack(): void {
  if (!usePlayerStore.getState().server?.item) {
    usePlayerStore.setState({ nextTrack: null });
    return;
  }
  fetchQueue().catch(() => {});
}

/** One authoritative playback read applied as a snapshot — at app start and
 *  right after a login, so the canvas doesn't wait a full poll cycle. */
export function primePlayback(): void {
  api.getPlayback().then(
    (state) => usePlayerStore.getState().applySnapshot({ state, authorized: true }),
    () => {},
  );
}

/** Wire the store to the backend event stream. Call once at app start. */
export function initPlayerSync(): () => void {
  const unlistenPromise = onPlaybackEvent((ev) => usePlayerStore.getState().applySnapshot(ev));
  primePlayback();
  // Keep the next-track hint fresh: one /queue read per track change.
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
