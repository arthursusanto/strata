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

export type SessionCheck = "checking" | "ok" | "unverified";

type ConnectState = {
  session: SessionCheck;
  attempting: boolean;
  progress: ConnectProgress | null;
  stageAt: number;
  launch: SpotifyLaunch | null;
  failure: ConnectFailure | null;
  handoff: boolean;
  deviceName: string | null;
  ready: boolean;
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

const WATCH_MS = 3000;
const WATCH_FAST_TICKS = 20;
const WATCH_SLOW_EVERY = 4;

let inflight: Promise<void> | null = null;
let listening: Promise<unknown> = Promise.resolve();
let gateReady = false;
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

export function setSessionChecked(session: SessionCheck): void {
  set((s) => ({ session, bootDone: s.bootDone || (s.ready && session !== "checking") }));
}

export function continueToStrata(): void {
  set({ bootDone: true });
}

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

export async function showSpotify(): Promise<void> {
  try {
    await api.showSpotifyForLogin();
    set({ handoff: true });
  } catch (e) {
    set({ failure: { problem: "error", message: String(e) } });
  }
}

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

export function lastClientLaunch(): number {
  return launchedAt;
}

function onProgress(p: ConnectProgress) {
  // Kept whatever else happens: the launched client's volume and session are
  // stale until restored.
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

export function initConnect(): () => void {
  const unlisten = onConnectProgress(onProgress);
  listening = unlisten.catch(() => {});
  const unsubs = [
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
