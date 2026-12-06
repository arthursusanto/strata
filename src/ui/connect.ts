// The connection state machine behind the boot screen (ConnectScreen) and
// the canvas status pill: session check → Spotify app → playback device →
// ready, or a problem worth explaining (not installed, signed out, timed out,
// no usable device, offline, error).
//
// One `ensure_spotify_ready` call runs at a time; its progress streams in on
// "spotify://connect". A problem never stands on its own word: live truth
// clears it — a playback snapshot with an active device, or a device poll
// (every few seconds while the problem stands) that finds Spotify, which
// retries by itself. A message can't outlive the Spotify that proved it wrong.
// All of it runs only past the auth gate (`setGateReady`).

import { create } from "zustand";
import { api, onConnectProgress } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import type { ConnectProgress, SpotifyLaunch, SpotifyReady } from "../lib/types";
import {
  errorProblem,
  liveDevice,
  problemOf,
  retryOn,
  type ConnectFailure,
} from "./connectMath";
import { connectedTo, expectLaunchedClient } from "./volumeMemory";

export type { ConnectFailure, ConnectProblem } from "./connectMath";

/** The session check behind the boot: running, validated, or skipped over a
 *  transient failure (the saved sign-in is used as-is). */
export type SessionCheck = "checking" | "ok" | "unverified";

type ConnectState = {
  session: SessionCheck;
  /** An `ensure_spotify_ready` call is in flight. */
  attempting: boolean;
  /** Latest progress of the current (or last) attempt. */
  progress: ConnectProgress | null;
  /** Date.now() when the current stage began — re-anchored to the backend's
   *  own clock while waiting for the launched app. */
  stageAt: number;
  /** How the current (or last) attempt got the app running, if it had to. */
  launch: SpotifyLaunch | null;
  failure: ConnectFailure | null;
  /** The user was shown Spotify's window to sign in. */
  handoff: boolean;
  /** Where Spotify was last found ready. */
  deviceName: string | null;
  /** Spotify is usable, as far as the latest word goes. */
  ready: boolean;
  /** The boot screen is finished: Spotify became ready with the session
   *  known, or the user continued to the canvas. From here on the pill
   *  carries the connection state. */
  bootDone: boolean;
};

export const useConnect = create<ConnectState>(() => ({
  session: "checking",
  attempting: false,
  progress: null,
  stageAt: Date.now(),
  launch: null,
  failure: null,
  handoff: false,
  deviceName: null,
  ready: false,
  bootDone: false,
}));

const set = useConnect.setState;
const get = useConnect.getState;

/** How often a standing problem looks for Spotify again: every 3 s for the
 *  first minute, then every 12 s (a problem that stands for long isn't worth
 *  a request every few seconds). */
const WATCH_MS = 3000;
const WATCH_FAST_TICKS = 20;
const WATCH_SLOW_EVERY = 4;

let inflight: Promise<void> | null = null;
let listening: Promise<unknown> = Promise.resolve();
/** The app is past its auth gate. Only then does a standing problem poll. */
let gateReady = false;
/** When the standing failure was recorded, and how many attempts in a row
 *  failed to activate a device: the backoff for retrying that by itself. */
let failedAt = 0;
let activationFails = 0;

function liveNow(): boolean {
  return liveDevice(usePlayerStore.getState().server?.device);
}

function markReady(deviceName: string | null) {
  activationFails = 0;
  set((s) => ({
    ready: true,
    failure: null,
    handoff: false,
    deviceName: deviceName ?? s.deviceName,
    bootDone: s.bootDone || s.session !== "checking",
  }));
}

/** App's session check finished (or the login flow produced a session). */
export function setSessionChecked(session: SessionCheck): void {
  set((s) => ({ session, bootDone: s.bootDone || (s.ready && session !== "checking") }));
}

/** "Continue to Strata": the canvas takes over, the pill carries the state. */
export function continueToStrata(): void {
  set({ bootDone: true });
}

/** The auth gate opened or closed. Leaving it (a session revoked mid-run)
 *  starts the boot over, so the next sign-in goes through the connection
 *  page exactly as a fresh one does; an attempt still in flight keeps its
 *  own fields and finishes as usual. */
export function setGateReady(on: boolean): void {
  if (gateReady === on) return;
  gateReady = on;
  if (!on) {
    activationFails = 0;
    set({
      session: "checking",
      failure: null,
      handoff: false,
      deviceName: null,
      ready: false,
      bootDone: false,
    });
  }
  const s = get();
  watch(on && !!s.failure && !s.attempting);
}

/** Make sure Spotify runs with a usable active device. Concurrent callers
 *  share the attempt in flight. */
export function connect(): Promise<void> {
  inflight ??= attempt().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function attempt() {
  set({ attempting: true, failure: null, progress: null, launch: null, stageAt: Date.now() });
  // The progress listener first, so none of this attempt's events is missed.
  await listening;
  let res: SpotifyReady | null = null;
  let failure: ConnectFailure | null = null;
  try {
    res = await api.ensureSpotifyReady();
    if (res.ready) {
      // A volume restore armed by this attempt's "launching: spawned" event
      // (`listening` guarantees it was heard) is withdrawn if Spotify
      // settled on another device.
      connectedTo(res.device_name);
    } else {
      const { launch, progress } = get();
      failure = { problem: problemOf(res, launch, progress?.stage ?? null), message: res.message };
    }
  } catch (e) {
    failure = { problem: errorProblem(String(e), navigator.onLine), message: String(e) };
  }
  // A device that went live meanwhile outranks whatever the attempt said.
  const f = failure;
  if (f && !liveNow()) {
    failedAt = Date.now();
    activationFails = f.problem === "no-usable-device" ? activationFails + 1 : 0;
    set((s) => ({
      attempting: false,
      ready: false,
      failure: f,
      handoff: f.problem === "signed-out" && s.handoff,
    }));
  } else {
    set({ attempting: false });
    markReady(res?.device_name ?? usePlayerStore.getState().server?.device?.name ?? null);
  }
}

/** Un-hide Strata's signed-out Spotify for the sign-in. The watch keeps
 *  running: the moment it registers, the connection carries on. */
export async function showSpotify(): Promise<void> {
  try {
    await api.showSpotifyForLogin();
    set({ handoff: true });
  } catch (e) {
    set({ failure: { problem: "error", message: String(e) } });
  }
}

/** Bring the running Spotify's window up (the user's own included), so they
 *  can see what it is doing: signed in, updating, asking something. */
export function raiseSpotify(): void {
  api.showSpotifyWindow().catch((e) => console.error("[strata]", e));
}

export function getSpotify(): void {
  api.openLink("download").catch((e) => console.error("[strata]", e));
}

export function getPremium(): void {
  api.openLink("premium").catch((e) => console.error("[strata]", e));
}

export function openDashboard(): void {
  api.openLink("dashboard").catch((e) => console.error("[strata]", e));
}

let launchedAt = -Infinity;

/** When Strata last started the desktop client itself (Date.now() ms; never:
 *  -Infinity). A client that new is still restoring its session. */
export function lastClientLaunch(): number {
  return launchedAt;
}

function onProgress(p: ConnectProgress) {
  // Strata starting the client itself is a fact worth keeping whatever else
  // happens: its volume is stale until restored (volumeMemory.ts), and so
  // is its session (lastPlayed.ts).
  if (p.stage === "launching" && p.launch === "spawned") {
    launchedAt = Date.now();
    expectLaunchedClient(p.this_computer);
  }
  if (!get().attempting) return;
  const now = Date.now();
  if (p.stage === "launching") set({ progress: p, launch: p.launch, stageAt: now });
  else if (p.stage === "waiting") set({ progress: p, stageAt: now - p.elapsed_ms });
  else set({ progress: p, stageAt: now });
}

let watchTimer: ReturnType<typeof setInterval> | null = null;
let watchTicks = 0;

function watch(on: boolean) {
  if (on && !watchTimer) {
    watchTicks = 0;
    watchTimer = setInterval(lookAgain, WATCH_MS);
  }
  if (!on && watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
}

async function lookAgain() {
  if (++watchTicks > WATCH_FAST_TICKS && watchTicks % WATCH_SLOW_EVERY !== 0) return;
  const devices = await api.getDevices().catch(() => null);
  const { failure, attempting } = get();
  if (
    gateReady &&
    devices &&
    failure &&
    !attempting &&
    retryOn(failure.problem, devices, Date.now() - failedAt, activationFails)
  ) {
    void connect();
  }
}

/** Wire the machine to its live inputs. Call once at app start. */
export function initConnect(): () => void {
  const unlisten = onConnectProgress(onProgress);
  listening = unlisten.catch(() => {});
  const unsubs = [
    // An active, controllable device means Spotify is up, whatever an
    // attempt said — within one snapshot.
    usePlayerStore.subscribe((s) => {
      const d = s.server?.device;
      if (liveDevice(d) && (!get().ready || get().failure)) markReady(d!.name);
    }),
    useConnect.subscribe((s) => watch(gateReady && !!s.failure && !s.attempting)),
  ];
  return () => {
    unsubs.forEach((u) => u());
    watch(false);
    unlisten.then((fn) => fn()).catch(() => {});
  };
}
