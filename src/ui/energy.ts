// Perceived track energy (the "drive", 0..1) for the reactive backdrop.
//
// Source chain, best first:
//   1. WASAPI loopback RMS from the backend (`audio://energy`) — real audio,
//      placed within the track's own recent dynamics (energyMath.ts; the
//      window starts over with each track), so a song's quiet and loud parts
//      span the range whatever its master.
//      NOTE: exclusive-mode (bit-perfect) playback bypasses the shared
//      engine, so loopback hears silence there — which is why the chain
//      continues:
//   2. Lyric-cadence proxy — words/sec around the playhead from the word
//      timings we already cache. Decent stand-in for vocal intensity.
//   3. Baselines: steady mid-energy while playing, calm while paused.
//
// `currentEnergy(dt)` is called once per backdrop frame (up to 60Hz) and
// steps the drive's attack/release follower dt-exactly, so consumers just
// map what it returns (motionSpeed and friends).

import { listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../lib/player";
import { ENERGY, createDynamics, feedLevel, followDrive, resetDynamics } from "./energyMath";
import { getCachedLyrics } from "./lyrics";
import { positionMsNow } from "./position";

const AUDIO_FRESH_MS = 1500;

const dynamics = createDynamics();
let audioTarget = 0.5;
let audioAt = -Infinity;

let drive = 0.35;

/** The ink's motion as last stepped (Backdrop.tsx writes it): its speed and
 *  the phase it has travelled in speed-1 seconds, never wrapped. Read by
 *  the smoke tests; costs two stores a frame. */
export const inkMotion = { speed: 0, travel: 0 };

/** Subscribe to backend energy events. Call once at app start. */
export function initEnergy(): () => void {
  const un = listen<{ level: number }>("audio://energy", (e) => {
    const lvl = e.payload.level;
    // Ignore silence packets: either a pause blip or exclusive-mode playback
    // (engine bypassed) — the proxy chain takes over via staleness.
    if (!(lvl > ENERGY.SILENCE)) return;
    const now = performance.now();
    const dt = Number.isFinite(audioAt) ? Math.min(now - audioAt, 2000) : ENERGY.PACKET_MS;
    audioAt = now;
    audioTarget = feedLevel(dynamics, lvl, dt);
  });
  // A new track starts its own window: a quiet master after a loud one would
  // otherwise crawl at the bottom of the range until the loud one left it.
  // (Snapshots with nothing loaded, like the DJ talking, aren't a new track.)
  let track = usePlayerStore.getState().server?.item?.uri;
  const unsub = usePlayerStore.subscribe((s) => {
    const uri = s.server?.item?.uri;
    if (uri && uri !== track) {
      track = uri;
      resetDynamics(dynamics);
    }
  });
  return () => {
    unsub();
    un.then((f) => f()).catch(() => {});
  };
}

/** Words/sec around the playhead → 0..1. Null when no word timings. */
function lyricCadence(): number | null {
  const s = usePlayerStore.getState();
  const o = s.overrides && s.overrides.expiresAt > performance.now() ? s.overrides : null;
  const track = o?.item ?? s.server?.item;
  if (!track) return null;
  const ly = getCachedLyrics(track.id ?? track.uri);
  if (!ly || !ly.word_synced) return null;
  const pos = positionMsNow();
  const from = pos - 2500;
  const to = pos + 500;
  let count = 0;
  // Lines are time-sorted; a bounded scan is plenty even at 60Hz.
  for (const line of ly.lines) {
    if (line.time_ms != null && line.time_ms > to) break;
    if (!line.words) continue;
    for (const w of line.words) {
      if (w.time_ms >= from && w.time_ms <= to) count++;
    }
  }
  const wps = count / 3; // window is 3s
  return Math.min(0.25 + (wps / 5) * 0.75, 1);
}

/** The drive, 0..1; `dtMs` = time since the caller's last tick. */
export function currentEnergy(dtMs: number): number {
  const s = usePlayerStore.getState();
  const o = s.overrides && s.overrides.expiresAt > performance.now() ? s.overrides : null;
  const playing = o?.is_playing ?? s.server?.is_playing ?? false;

  let target = 0.3; // paused/idle: calm drift
  if (playing) {
    if (performance.now() - audioAt < AUDIO_FRESH_MS) {
      target = audioTarget;
    } else {
      target = lyricCadence() ?? 0.55; // playing, no capture: modest life
    }
  }
  drive = followDrive(drive, target, dtMs);
  return drive;
}
