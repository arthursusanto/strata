// The desktop client saves its volume only on a clean shutdown, and Strata
// ends the hidden client it launched with a hard kill, so that client comes
// back at whatever it last saved. Only the client Strata launched is
// restored: never a Spotify the user started, never another device, and
// never over a volume the user has set since.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import type { Device } from "../lib/types";

export const VOLUME_KEY = "strata.deviceVolumes";
const MAX_DEVICES = 8;
/** Spotify maps percent onto 0..65535 and back, so a set reads back ±1. */
const TOLERANCE = 1;
/** The client can apply its own saved volume after ours: look again once. */
const RECHECK_MS = 1500;
/** Room for a sign-in in the client's shown window. */
const ARM_MS = 5 * 60_000;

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
  }
}

let pending: { name: string; until: number } | null = null;
let restoring: { id: string; want: number; userMoved: boolean } | null = null;

export function expectLaunchedClient(thisComputer: string | null): void {
  pending = thisComputer
    ? { name: thisComputer.toLowerCase(), until: Date.now() + ARM_MS }
    : null;
}

export function connectedTo(deviceName: string | null): void {
  if (pending && deviceName?.toLowerCase() !== pending.name) pending = null;
}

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
    // other value is someone's choice.
    if (!r.userMoved && v != null && Math.abs(v - reported) <= TOLERANCE) {
      await usePlayerStore.getState().setVolume(want);
    }
  } finally {
    restoring = null;
  }
}

export function initVolumeMemory(): () => void {
  return usePlayerStore.subscribe((s, prev) => {
    // Every user set goes through the store's optimistic override.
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
