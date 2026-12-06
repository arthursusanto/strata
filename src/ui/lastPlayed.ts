// Last-played cache: Strata should feel like a standalone player, so when
// Spotify drops the session (long pause, app restart) the canvas keeps the
// last track on screen and the play button brings it back — resume if
// Spotify still has the session, restart the track if not.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import { DJ_CONTEXT } from "../lib/playerMath";
import type { Device, Track } from "../lib/types";
import { ensureSpotify } from "./actions";
import { lastClientLaunch } from "./connect";
import {
  cachedProgressMs,
  reviveContext,
  reviveOutcome,
  revivePositionMs,
  shouldPersistLastPlayed,
} from "./lastPlayedMath";
import { cancelLikedStart, likedStartToken } from "./likedPlayback";
import { cacheAccount } from "./queryCache";
import { isWebPlayer, pickReviveDevice } from "./startDeviceMath";

export type LastPlayed = {
  track: Track;
  contextUri: string | null;
  progressMs: number;
  at: number;
  /** The device that was playing — preferred target when reviving. */
  deviceId?: string | null;
  /** Whose listening this is: never shown to a different signed-in account. */
  account: string | null;
};

const KEY = "strata.lastPlayed";

export function loadLastPlayed(): LastPlayed | null {
  try {
    const raw = localStorage.getItem(KEY);
    const lp = raw ? (JSON.parse(raw) as LastPlayed) : null;
    return lp && lp.account === cacheAccount() ? lp : null;
  } catch {
    return null;
  }
}

export function clearLastPlayed(): void {
  lastWrittenUri = null;
  lastWrittenPlaying = null;
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* best-effort */
  }
}

let lastWrittenUri: string | null = null;
let lastWrittenAt = 0;
let lastWrittenPlaying: boolean | null = null;

/** Subscribe once at app start; snapshots keep the cache fresh.
 *  Returns the unsubscribe so the mounting effect can clean up. */
export function initLastPlayedCache(): () => void {
  return usePlayerStore.subscribe((s, previous) => {
    // When Spotify retires an inactive session, preserve the last good state
    // instead of letting the cached lyric position collapse to zero.
    const sessionEnded = !s.server && !!previous.server;
    const server = s.server ?? (sessionEnded ? previous.server : null);
    const item = server?.item;
    if (!item) return;
    // Private state is only ever stored under a known account (a cold boot's
    // first snapshot can land before the session check does): the next
    // snapshot writes it once the account is known.
    const account = cacheAccount();
    if (!account) return;
    const now = Date.now();
    // Track and play/pause transitions are correctness boundaries: always
    // persist them. During steady playback, refresh progress every five seconds.
    if (!shouldPersistLastPlayed({
      uri: item.uri,
      lastUri: lastWrittenUri,
      playing: server.is_playing,
      lastPlaying: lastWrittenPlaying,
      sessionEnded,
      elapsedSinceWriteMs: now - lastWrittenAt,
    })) {
      return;
    }
    lastWrittenUri = item.uri;
    lastWrittenAt = now;
    lastWrittenPlaying = s.server?.is_playing ?? false;
    const elapsed =
      sessionEnded && server.is_playing
        ? Math.max(0, performance.now() - previous.serverAt)
        : 0;
    const lp: LastPlayed = {
      track: item,
      contextUri: server.context?.uri ?? null,
      progressMs: cachedProgressMs({
        progressMs: server.progress_ms,
        durationMs: item.duration_ms,
        playing: server.is_playing,
        sessionEnded,
        elapsedSinceSnapshotMs: elapsed,
      }),
      at: now,
      deviceId: server.device?.id ?? null,
      account,
    };
    try {
      localStorage.setItem(KEY, JSON.stringify(lp));
    } catch {
      /* storage full/blocked — cache is best-effort */
    }
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a woken device gets to resume its own session before the revive
 *  starts the remembered track itself: a running client resumes within a
 *  second or so (unmeasured); one Strata just launched restores its session
 *  5–9 s after starting (measured 2026-10-26), so a client that new gets
 *  until 9 s after its launch. */
const RESUME_WAIT_MS = 3000;
const RELAUNCH_RESUME_WAIT_MS = 9000;

let reviving: Promise<void> | null = null;

/** The cached play button: revive the session. Play is a resume, so the
 *  revive gets Spotify to resume its own session (what was paused, with its
 *  queue: a DJ session stays the DJ) and only when that session is gone
 *  starts the remembered track itself. Play commands fail against an
 *  inactive device (404s — and Spotify's infamous bogus PREMIUM_REQUIRED
 *  403s), so: resume a session Spotify still holds; else wake a device
 *  (launching Spotify if needed) with transfer(play: true), which resumes the
 *  account's last session on it, and check that what plays is what was
 *  remembered; else start the remembered track in its context. One revive
 *  at a time: a second press while one runs joins it.
 *  `atMs`: revive at this position (a clicked lyric line) instead of where
 *  the session left off. */
export function playLastPlayed(lp: LastPlayed, atMs?: number): Promise<void> {
  reviving ??= revive(lp, atMs).finally(() => {
    reviving = null;
  });
  return reviving;
}

async function revive(lp: LastPlayed, atMs?: number): Promise<void> {
  // The revive takes over playback (a Liked Songs start still waiting for
  // its list must not land over it); any start after this one takes over
  // from it in turn, and it stands down (`overtaken`).
  cancelLikedStart();
  const token = likedStartToken();
  const overtaken = () => likedStartToken() !== token;
  // Every successful path ends here: the position the caller asked for (an
  // explicit start already began there) — only into the remembered track: a
  // resumed session may be elsewhere in its context, or the DJ talking —
  // then server truth resumes.
  const done = async (seek = true) => {
    if (seek && atMs != null) {
      const now = await api.getPlayback().catch(() => null);
      if (now?.item?.uri === lp.track.uri) await api.seek(Math.round(atMs)).catch(() => {});
    }
    usePlayerStore.setState({ overrides: null });
  };

  // Fast path: Spotify still holds a session with something loaded (the DJ
  // talking between songs loads its context but no track): resume it.
  const live = await api.getPlayback().catch(() => null);
  if (live?.item || live?.context) {
    try {
      await api.resumeConfirmed();
      await done();
      return;
    } catch {
      /* fall through to waking a device */
    }
  }

  try {
    // Find a device, launching the Spotify app if none exists yet (a web
    // player alone doesn't count: isWebPlayer). Poll at 500ms (was 1s) so the
    // revive lands about half a second sooner.
    const none = (ds: Device[]) => ds.every(isWebPlayer);
    let devices = await api.getDevices().catch(() => []);
    const launched = none(devices);
    if (launched) {
      await ensureSpotify();
      for (let i = 0; i < 16 && none(devices); i++) {
        await sleep(500);
        devices = await api.getDevices().catch(() => []);
      }
    }
    const device = pickReviveDevice(devices, lp.deviceId);
    if (!device) throw new Error("No Spotify device appeared");

    // Wake it, resuming the account's last session on it. That counts only
    // once the remembered session plays: the session may be gone, or
    // Spotify may pick something else to play.
    const read = async () =>
      reviveOutcome(await api.getPlayback().catch(() => null), lp.track.uri, lp.contextUri);
    const woke =
      !!device.id && (await api.transferPlayback(device.id, true).then(() => true, () => false));
    if (woke) {
      const sinceLaunch = launched ? 0 : Date.now() - lastClientLaunch();
      const until =
        performance.now() + Math.max(RESUME_WAIT_MS, RELAUNCH_RESUME_WAIT_MS - sinceLaunch);
      let outcome: ReturnType<typeof reviveOutcome> = "none";
      while (outcome === "none" && performance.now() < until && !overtaken()) {
        await sleep(300);
        outcome = await read();
      }
      if (overtaken()) return;
      if (outcome === "resumed") return await done();
      if (outcome === "loaded") {
        try {
          await api.resumeConfirmed();
          return await done();
        } catch {
          /* fall through to an explicit start */
        }
      }
    }
    // One last look: a restore landing just now still beats a start.
    if (overtaken()) return;
    if ((await read()) === "resumed") return await done();

    // The session is gone: start the remembered track on the device itself
    // (when Spotify has dropped the session, the transfer above can be
    // accepted and still leave no device active), where it left off (or
    // exactly where they asked).
    const on = device.id ?? undefined;
    const at = atMs != null ? Math.round(atMs) : revivePositionMs(lp.progressMs, lp.track.duration_ms);
    const context = reviveContext(lp.contextUri, DJ_CONTEXT);
    if (context) {
      try {
        await api.playContextTrack(context, lp.track.uri, on, at);
      } catch {
        await api.playTrack(lp.track.uri, on, at);
      }
    } else {
      // No context to return to (an artist's takes no offset; a lost DJ
      // session isn't restarted, see reviveContext): the track in its own
      // album.
      await api.playTrack(lp.track.uri, on, at);
    }
    await done(false);
  } catch (e) {
    console.error("[strata]", e);
  }
}
