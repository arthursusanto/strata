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

export type StepStatus = "pending" | "current" | "active" | "done" | "problem";

export type Phase = "loading" | "setup" | "login" | "connect";

function usableDevice(d: Device): boolean {
  return !d.is_restricted && (d.is_active || d.id != null);
}

export function liveDevice(d: Device | null | undefined): boolean {
  return !!d && d.is_active && !d.is_restricted;
}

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

export function errorProblem(message: string, online: boolean): ConnectProblem {
  return !online || /^network error/i.test(message) ? "offline" : "error";
}

export const ACTIVATION_BACKOFF_MS = [10_000, 30_000, 60_000];

/** A just-registered client can refuse its first transfer, but the same
 *  transfer must not be hammered every few seconds. */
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
  dev: StepStatus | null;
  account: StepStatus;
  app: StepStatus;
  device: StepStatus;
};

export function stepsOf(s: {
  phase: Phase;
  firstRun: boolean;
  signingIn: boolean;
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

export function sessionNotice(reason: SessionState["reason"] | undefined): SignInNotice | null {
  if (reason === "auth") return { problem: "expired", message: "Your Spotify session expired." };
  if (reason === "forbidden") return { problem: "not_allowed", message: "Spotify refused this account (403)." };
  return null;
}

/** The dashboard shows it in lowercase hex. */
export function cleanClientId(raw: string): string {
  return raw
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim()
    .toLowerCase();
}

export function isClientId(id: string): boolean {
  return /^[0-9a-f]{32}$/.test(id);
}
