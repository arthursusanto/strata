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

export function initEnergy(): () => void {
  const un = listen<{ level: number }>("audio://energy", (e) => {
    const lvl = e.payload.level;
    // Silence is a pause blip or exclusive-mode playback, which bypasses the
    // shared engine: the proxy chain takes over via staleness.
    if (!(lvl > ENERGY.SILENCE)) return;
    const now = performance.now();
    const dt = Number.isFinite(audioAt) ? Math.min(now - audioAt, 2000) : ENERGY.PACKET_MS;
    audioAt = now;
    audioTarget = feedLevel(dynamics, lvl, dt);
  });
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

export function currentEnergy(dtMs: number): number {
  const s = usePlayerStore.getState();
  const o = s.overrides && s.overrides.expiresAt > performance.now() ? s.overrides : null;
  const playing = o?.is_playing ?? s.server?.is_playing ?? false;

  let target = 0.3;
  if (playing) {
    if (performance.now() - audioAt < AUDIO_FRESH_MS) {
      target = audioTarget;
    } else {
      target = lyricCadence() ?? 0.55;
    }
  }
  drive = followDrive(drive, target, dtMs);
  return drive;
}
