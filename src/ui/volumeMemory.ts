// Per-device volume memory. The desktop client saves its volume only on a
// clean shutdown, and Strata ends the hidden client it launched with a hard
// kill (platform/windows/process.rs), so every Strata-launched Spotify came
// back at whatever it last saved — often days stale. Strata remembers the
// volume Spotify last REPORTED for each device (server truth, never an
// optimistic override) and, when it launched the client itself, puts that
// volume back once that client is the active device. Only the client Strata
// launched is touched: never a Spotify the user started, never another
// device, and never over a volume the user has set since.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import type { Device } from "../lib/types";

/** Carried across logout (account.ts PREFERENCE_KEYS): a machine setting. */
export const VOLUME_KEY = "strata.deviceVolumes";
const MAX_DEVICES = 8;
/** Spotify maps percent onto 0..65535 and back, so a set reads back ±1. */
const TOLERANCE = 1;
/** The client can apply its own saved volume after ours: look again once. */
const RECHECK_MS = 1500;
/** How long after the launch the client may still turn up for its restore:
 *  room for a sign-in in its shown window, not a standing arm for the run. */
const ARM_MS = 5 * 60_000;

/** `at`: when the device was last seen playing at this volume. */
type Entry = { v: number; at: number };

function load(): Record<string, Entry> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(VOLUME_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, Entry>).filter(
        ([, e]) => typeof e?.v === "number" && typeof e?.at === "number",
      ),
    );
  } catch {
    return {};
  }
}

/** The volume Spotify last reported for `deviceId` — with no id, for the
 *  device most recently seen playing. Null when nothing is known. */
export function rememberedVolume(deviceId?: string | null): number | null {
  const map = load();
  if (deviceId) return map[deviceId]?.v ?? null;
  let latest: Entry | null = null;
  for (const e of Object.values(map)) if (!latest || e.at > latest.at) latest = e;
  return latest?.v ?? null;
}

let written: { id: string; v: number } | null = null;

function record(id: string, v: number) {
  if (written?.id === id && written.v === v) return;
  written = { id, v };
  const map = load();
  map[id] = { v, at: Date.now() };
  const kept = Object.entries(map)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_DEVICES);
  try {
    localStorage.setItem(VOLUME_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* best-effort */
  }
}

/** Strata started this machine's desktop client, whose volume is stale until
 *  restored. `name`: the device name that client registers under (lower
 *  case), `until`: when the arm lapses. */
let pending: { name: string; until: number } | null = null;
/** The restore in flight. Its device's reports (the stale level, or our own
 *  set settling) are not worth remembering; `userMoved`: the user set a
 *  volume since it began, which the re-check must leave alone. */
let restoring: { id: string; want: number; userMoved: boolean } | null = null;

/** Strata just started the desktop client itself (a "launching: spawned"
 *  progress event). `thisComputer` is the name Spotify gives this machine's
 *  client (models.rs `this_computer`); without it the client can't be
 *  told apart from any other computer, so nothing is restored. */
export function expectLaunchedClient(thisComputer: string | null): void {
  pending = thisComputer
    ? { name: thisComputer.toLowerCase(), until: Date.now() + ARM_MS }
    : null;
}

/** A connect attempt ended ready on `deviceName`. Anything but the launched
 *  client means Spotify plays elsewhere: Strata's client is left as it is. */
export function connectedTo(deviceName: string | null): void {
  if (pending && deviceName?.toLowerCase() !== pending.name) pending = null;
}

/** The client Strata launched, now active: a Computer device carrying this
 *  machine's name exactly (`COMPUTERNAME`, lower case), while
 *  the arm stands. Another PC, a web player, a phone or a speaker that
 *  happens to be the active device is the user's and stays untouched. */
function launchedClient(d: Device): boolean {
  if (pending && Date.now() >= pending.until) pending = null;
  return (
    !!pending &&
    d.is_active &&
    !d.is_restricted &&
    d.supports_volume &&
    d.device_type.toLowerCase() === "computer" &&
    d.name.toLowerCase() === pending.name
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function restore(id: string, reported: number) {
  const want = rememberedVolume(id);
  if (want == null || Math.abs(want - reported) <= TOLERANCE) {
    record(id, reported);
    return;
  }
  const r = { id, want, userMoved: false };
  restoring = r;
  try {
    await usePlayerStore.getState().setVolume(want);
    await sleep(RECHECK_MS);
    if (r.userMoved) return;
    const now = await api.getPlayback().catch(() => null);
    const v = now?.device?.id === id ? now.device.volume_percent : null;
    // Only the client falling back to its own stale level is put right: any
    // other value is someone's choice (Strata's slider, or Spotify's own
    // controls on another device).
    if (!r.userMoved && v != null && Math.abs(v - reported) <= TOLERANCE) {
      await usePlayerStore.getState().setVolume(want);
    }
  } finally {
    restoring = null;
  }
}

/** Subscribe once at app start. Returns the unsubscribe. */
export function initVolumeMemory(): () => void {
  return usePlayerStore.subscribe((s, prev) => {
    // The user setting a volume (every set goes through the store's
    // optimistic override) while a restore is in flight: theirs stands.
    const set = s.overrides?.volume;
    if (restoring && set != null && set !== prev.overrides?.volume && set !== restoring.want) {
      restoring.userMoved = true;
    }
    // New snapshots only: an override expiring re-runs this with the old
    // snapshot, which may predate a restore.
    if (s.server === prev.server) return;
    const d = s.server?.device;
    if (!d?.id || d.volume_percent == null || restoring?.id === d.id) return;
    if (launchedClient(d)) {
      pending = null;
      void restore(d.id, d.volume_percent);
      return;
    }
    record(d.id, d.volume_percent);
  });
}
