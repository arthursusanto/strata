// Pure decisions behind the connection page (ConnectScreen) and its state
// machine (connect.ts): what a finished attempt means, what a device poll is
// reason to retry on, what a failed sign-in means, and how the steps read at
// any moment — from first-time setup to a playing device.

import type {
  ConnectProgress,
  Device,
  LoginError,
  SessionState,
  SpotifyLaunch,
  SpotifyReady,
} from "../lib/types";

export type ConnectProblem =
  | "not-installed"
  | "signed-out"
  | "timed-out"
  | "no-usable-device"
  | "premium"
  | "offline"
  | "error";

export type ConnectFailure = { problem: ConnectProblem; message: string };

/** pending: later on. current: waiting on the user. active: working on it.
 *  done. problem: stuck, with an explanation. */
export type StepStatus = "pending" | "current" | "active" | "done" | "problem";

/** Where the page is: the auth gate's phases (session check, Client ID,
 *  sign-in), then connecting Spotify. */
export type Phase = "loading" | "setup" | "login" | "connect";

/** A device `ensure_spotify_ready` could make the active target (its
 *  `pick_device` finds something): not restricted, and active or
 *  transferable. */
export function usableDevice(d: Device): boolean {
  return !d.is_restricted && (d.is_active || d.id != null);
}

/** A device Spotify is playing through right now that Strata can control. */
export function liveDevice(d: Device | null | undefined): boolean {
  return !!d && d.is_active && !d.is_restricted;
}

/** Why an attempt that answered `ready: false` didn't get there. `launch` and
 *  `lastStage` are what its progress events said: a launch that never got as
 *  far as activating a device timed out waiting for the app to register. */
export function problemOf(
  res: SpotifyReady,
  launch: SpotifyLaunch | null,
  lastStage: ConnectProgress["stage"] | null,
): ConnectProblem {
  if (res.premium_required) return "premium";
  if (res.needs_login) return "signed-out";
  if (launch === "protocol") return "not-installed";
  if (launch && lastStage !== "activating") return "timed-out";
  return "no-usable-device";
}

/** A thrown attempt: Spotify out of reach (network), or anything else. */
export function errorProblem(message: string, online: boolean): ConnectProblem {
  return !online || /^network error/i.test(message) ? "offline" : "error";
}

/** How long a failed activation waits before retrying by itself, by how
 *  many attempts in a row have failed it (the last value repeats). */
export const ACTIVATION_BACKOFF_MS = [10_000, 30_000, 60_000];

/** While a problem stands, whether a device poll's answer is reason to try
 *  again by itself. Offline: Spotify answered at all. A failed activation: a
 *  device that is live now, at once; a usable one still listed, after a
 *  backoff (`waitedMs` since the failure, `fails` in a row) — a just-registered
 *  client can refuse its first transfer, but the same transfer must not be
 *  hammered every few seconds. Premium: never — no device changes that.
 *  Otherwise the attempt saw nothing usable, so anything usable now is new. */
export function retryOn(
  problem: ConnectProblem,
  devices: Device[],
  waitedMs: number,
  fails: number,
): boolean {
  if (problem === "offline") return true;
  if (problem === "premium") return false;
  if (problem === "no-usable-device") {
    if (devices.some(liveDevice)) return true;
    const step = Math.min(Math.max(fails, 1), ACTIVATION_BACKOFF_MS.length) - 1;
    return devices.some(usableDevice) && waitedMs >= ACTIVATION_BACKOFF_MS[step];
  }
  return devices.some(usableDevice);
}

export type Steps = {
  /** The developer-app (Client ID) step: on a first run, and while the
   *  Client ID is being changed; returning users never see it. */
  dev: StepStatus | null;
  account: StepStatus;
  app: StepStatus;
  device: StepStatus;
};

/** The steps of the connection page. */
export function stepsOf(s: {
  phase: Phase;
  /** This run started without a Client ID. */
  firstRun: boolean;
  /** The browser sign-in is in flight. */
  signingIn: boolean;
  /** The last sign-in failed (not merely an expired session). */
  signInFailed: boolean;
  sessionChecked: boolean;
  attempting: boolean;
  progress: ConnectProgress | null;
  failure: ConnectFailure | null;
  ready: boolean;
}): Steps {
  const dev: StepStatus | null = s.phase === "setup" ? "current" : s.firstRun ? "done" : null;
  if (s.phase === "setup") return { dev, account: "pending", app: "pending", device: "pending" };
  if (s.phase === "login") {
    const account = s.signingIn ? "active" : s.signInFailed ? "problem" : "current";
    return { dev, account, app: "pending", device: "pending" };
  }
  const account: StepStatus = s.phase === "connect" && s.sessionChecked ? "done" : "active";
  if (s.phase === "loading") return { dev, account, app: "pending", device: "pending" };
  const activating = s.progress?.stage === "activating";
  if (s.attempting) {
    return activating
      ? { dev, account, app: "done", device: "active" }
      : { dev, account, app: "active", device: "pending" };
  }
  if (s.failure) {
    const onDevice =
      s.failure.problem === "no-usable-device" ||
      s.failure.problem === "premium" ||
      (s.failure.problem === "error" && activating);
    return onDevice
      ? { dev, account, app: "done", device: "problem" }
      : { dev, account, app: "problem", device: "pending" };
  }
  if (s.ready) return { dev, account, app: "done", device: "done" };
  return { dev, account, app: "pending", device: "pending" };
}

/* ---- Sign-in ------------------------------------------------------------ */

/** What the sign-in step has to explain: a failed `start_login` (its kinds),
 *  or a session that ended on its own ("expired"). */
export type SignInProblem = Exclude<LoginError["kind"], "cancelled"> | "expired";

export type SignInNotice = { problem: SignInProblem; message: string };

const LOGIN_KINDS: ReadonlySet<string> = new Set<LoginError["kind"]>([
  "no_client_id",
  "denied",
  "not_allowed",
  "invalid_client",
  "port_busy",
  "timeout",
  "network",
  "browser",
  "other",
]);

/** What a failed sign-in (or session check) means. `null`: the user
 *  cancelled — nothing to explain. `start_login` rejects with a
 *  `LoginError`; anything else (a string, an Error) is read as best it can. */
export function signInNotice(e: unknown): SignInNotice | null {
  if (e && typeof e === "object" && "kind" in e) {
    const { kind, message } = e as { kind: unknown; message?: unknown };
    if (kind === "cancelled") return null;
    const text = typeof message === "string" ? message : String(kind);
    const problem = typeof kind === "string" && LOGIN_KINDS.has(kind) ? (kind as SignInProblem) : "other";
    return { problem, message: text };
  }
  const message = e instanceof Error ? e.message : String(e);
  if (/login cancelled/i.test(message)) return null;
  return { problem: /^network error/i.test(message) ? "network" : "other", message };
}

/** What a session check that came back signed out has to explain. */
export function sessionNotice(reason: SessionState["reason"] | undefined): SignInNotice | null {
  if (reason === "auth") return { problem: "expired", message: "Your Spotify session expired." };
  if (reason === "forbidden") return { problem: "not_allowed", message: "Spotify refused this account (403)." };
  return null;
}

/* ---- Client ID ---------------------------------------------------------- */

/** A pasted Client ID, tidied: surrounding whitespace and quotes dropped,
 *  lowercased (the dashboard shows it in lowercase hex). */
export function cleanClientId(raw: string): string {
  return raw
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim()
    .toLowerCase();
}

/** A Spotify Client ID: 32 hex characters. */
export function isClientId(id: string): boolean {
  return /^[0-9a-f]{32}$/.test(id);
}
