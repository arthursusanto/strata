// The connection (spool-up) page: everything from a fresh machine to a
// playing device, as one card with one stepper. A first run walks the
// Spotify developer app (Client ID) and the browser sign-in before the live
// steps; a returning user only ever sees the live ones — Spotify account,
// Spotify desktop app, playback device. Each step says in plain words what
// is happening, a problem comes with the one action that fixes it, and once
// signed in there is always a quiet way on to the canvas. While a problem
// shows, connect.ts keeps watching and this page moves on by itself the
// moment Spotify turns up.

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Cover } from "../components/Cover";
import { ArrowRightIcon } from "../components/icons";
import { Spinner } from "../components/Spinner";
import { artistNames, formatMs, imageUrl } from "../lib/format";
import { currentUser } from "../ui/account";
import {
  connect,
  continueToStrata,
  getPremium,
  getSpotify,
  openDashboard,
  raiseSpotify,
  showSpotify,
  useConnect,
  type ConnectProblem,
} from "../ui/connect";
import {
  cleanClientId,
  isClientId,
  stepsOf,
  type Phase,
  type SignInNotice,
  type SignInProblem,
  type StepStatus,
} from "../ui/connectMath";
import { loadLastPlayed } from "../ui/lastPlayed";
import { applyPaletteFromCover } from "../ui/palette";
import { useUi } from "../ui/store";
import "./connect.css";

/** The card only appears for a connection that takes a moment: an instant
 *  connect goes straight to the canvas without flashing it. */
const APPEAR_MS = 300;
const FADE_MS = 220;
/** A step this slow gets a word of explanation. */
const SLOW_MS = 10_000;

/** Must match the backend's loopback redirect (auth/mod.rs) exactly. */
export const REDIRECT_URI = "http://127.0.0.1:8888/callback";

const TITLE: Record<ConnectProblem, string> = {
  "not-installed": "Spotify isn't installed",
  "signed-out": "Sign in to Spotify",
  "timed-out": "Spotify hasn't come online",
  "no-usable-device": "No device to play on",
  premium: "Spotify Premium needed",
  offline: "Can't reach Spotify",
  error: "Spotify didn't start",
};

function problemHelp(problem: ConnectProblem, handoff: boolean): string {
  switch (problem) {
    case "not-installed":
      return "Strata plays through the Spotify desktop app. Install it and sign in, and Strata picks it up by itself.";
    case "signed-out":
      return handoff
        ? "Sign in in the Spotify window. Strata carries on as soon as Spotify comes online."
        : "Spotify started but hasn't come online, which usually means it isn't signed in. Show its window and sign in, and Strata carries on by itself.";
    case "timed-out":
      return "Your Spotify is open but hasn't connected yet. Make sure it's signed in; Strata carries on as soon as it comes online.";
    case "no-usable-device":
      return "Strata couldn't make a device the active player. Choose one, or press play in Spotify on any device.";
    case "premium":
      return "Spotify lets apps control playback only on Premium accounts, so Strata can't play through this one. Upgrade, then retry — or sign in to Strata with a Premium account.";
    case "offline":
      return "Strata can't reach Spotify right now. It keeps trying and carries on once the connection is back.";
    case "error":
      return "Something went wrong getting Spotify ready. Retry, or continue to Strata and start it from there.";
  }
}

const SIGN_IN_TITLE: Record<SignInProblem, string> = {
  denied: "Spotify access was declined",
  not_allowed: "This account isn't allowed in",
  invalid_client: "Spotify doesn't know this Client ID",
  port_busy: "Port 8888 is busy",
  timeout: "The browser didn't come back",
  network: "Can't reach Spotify",
  browser: "Couldn't open your browser",
  no_client_id: "Sign-in didn't finish",
  other: "Sign-in didn't finish",
  expired: "Sign in again",
};

/** The account step's one-line state for a failed sign-in. */
const SIGN_IN_SHORT: Record<SignInProblem, string> = {
  denied: "Declined in the browser",
  not_allowed: "Not allowed by this developer app",
  invalid_client: "Client ID not recognised",
  port_busy: "Port 8888 is in use",
  timeout: "No answer from the browser",
  network: "No connection to Spotify",
  browser: "The browser didn't open",
  no_client_id: "Didn't finish",
  other: "Didn't finish",
  expired: "Your sign-in expired",
};

export type ConnectScreenProps = {
  phase: Phase;
  /** This run started without a Client ID: the setup steps show. */
  firstRun: boolean;
  /** Saving the Client ID, or the browser sign-in is in flight. */
  busy: boolean;
  /** What the setup / sign-in step has to explain. */
  notice: SignInNotice | null;
  /** Setup reached from the sign-in step: a Client ID is already saved. */
  canGoBack: boolean;
  onSaveClientId: (id: string) => void;
  onSignIn: () => void;
  onCancelSignIn: () => void;
  onChangeClientId: () => void;
  onBack: () => void;
};

export function ConnectScreen(p: ConnectScreenProps) {
  const s = useConnect();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShown(true), APPEAR_MS);
    return () => clearTimeout(t);
  }, []);
  const card = useRef<HTMLDivElement>(null);
  useFadeIn(card, shown);
  useSecondTick(shown && s.attempting);

  // The track the canvas will open on: previewed here, and its colours tint
  // the room already. Read again per phase: a session check that ends at
  // the sign-in step has cleared the old account's track by then, and its
  // colours go with it (no cover = the default palette).
  const lp = useMemo(() => loadLastPlayed(), [p.phase]);
  const cover = imageUrl(lp?.track.album?.images, 640);
  useEffect(() => {
    applyPaletteFromCover(cover);
  }, [cover]);

  if (!shown) return null;

  const onboarding = p.phase === "setup" || p.phase === "login";
  const canContinue = p.phase === "connect";
  const signInFailure =
    p.phase === "login" && p.notice && p.notice.problem !== "expired" ? p.notice : null;
  const expired = p.notice?.problem === "expired";
  const f = s.failure;
  const stage = s.progress?.stage ?? null;
  const elapsed = Math.max(0, Date.now() - s.stageAt);
  const steps = stepsOf({
    phase: p.phase,
    firstRun: p.firstRun,
    signingIn: p.phase === "login" && p.busy,
    signInFailed: !!signInFailure,
    sessionChecked: s.session !== "checking",
    attempting: s.attempting,
    progress: s.progress,
    failure: f,
    ready: s.ready,
  });

  const user = currentUser();
  const notPremium = !!user?.product && user.product !== "premium";
  const accountDetail = {
    // Later steps say nothing while setup is on: the card stays short.
    pending: onboarding ? "" : "Waiting",
    current: expired ? "Sign-in expired" : "Sign in through your browser",
    active: p.phase === "login" ? "Waiting for your browser…" : "Checking your sign-in…",
    done:
      s.session === "unverified"
        ? "Using your saved sign-in"
        : (user?.display_name ? `Signed in as ${user.display_name}` : "Signed in") +
          (notPremium ? " · needs Premium to play" : ""),
    problem: signInFailure ? SIGN_IN_SHORT[signInFailure.problem] : "",
  }[steps.account];

  const launching = stage === "launching" || stage === "waiting";
  const startingWhat =
    s.launch === "user_running"
      ? "Waiting for your Spotify to come online"
      : s.launch === "protocol"
        ? "Opening Spotify"
        : "Starting Spotify in the background";
  const appDetail = {
    pending: onboarding ? "" : "Waiting",
    current: "",
    active: launching
      ? elapsed >= 3000
        ? `${startingWhat} · ${formatMs(elapsed)}`
        : `${startingWhat}…`
      : "Looking for Spotify…",
    done: s.launch === "spawned" ? "Started in the background" : "Running",
    problem:
      f?.problem === "not-installed"
        ? "Not found on this PC"
        : f?.problem === "signed-out"
          ? s.handoff
            ? "Waiting for you to sign in"
            : "Started, but probably not signed in"
          : f?.problem === "timed-out"
            ? "Open, but it hasn't come online"
            : f?.problem === "offline"
              ? "Can't reach Spotify right now"
              : (f?.message ?? ""),
  }[steps.app];
  const deviceDetail = {
    pending: onboarding ? "" : "Waiting",
    current: "",
    active: s.progress?.stage === "activating" ? `Switching playback to ${s.progress.device}…` : "",
    done: s.deviceName ? `Ready on ${s.deviceName}` : "Ready",
    problem: f?.problem === "premium" ? "Needs Spotify Premium" : (f?.message ?? ""),
  }[steps.device];

  let eyebrow: string;
  let title: string;
  let waiting = false;
  if (p.phase === "setup") {
    eyebrow = p.firstRun ? "FIRST-TIME SETUP" : "SPOTIFY DEVELOPER APP";
    title = p.firstRun ? "Create a Spotify developer app" : "Use a different Client ID";
  } else if (p.phase === "login") {
    waiting = !!signInFailure;
    eyebrow = signInFailure ? "SIGN-IN DIDN'T FINISH" : p.firstRun ? "FIRST-TIME SETUP" : "SIGN IN";
    title = signInFailure
      ? SIGN_IN_TITLE[signInFailure.problem]
      : expired
        ? SIGN_IN_TITLE.expired
        : "Connect your Spotify account";
  } else {
    waiting = !!f;
    eyebrow = f ? "WAITING ON SPOTIFY" : "CONNECTING";
    title = f ? TITLE[f.problem] : "Getting Spotify ready";
  }

  return (
    <div className="cx">
      {/* Nothing tints the room yet (a fresh machine, or a cleared account):
          the ambient wash the cover would otherwise give. */}
      {!cover && <div className="cx-bg" />}
      <div className="cx-card" ref={card} role="region" aria-label="Connecting to Spotify">
        <div className={`cx-eyebrow ${waiting ? "cx-eyebrow--wait" : ""}`}>{eyebrow}</div>
        <div className="cx-title" aria-live="polite">
          {title}
        </div>
        <ol className={`cx-steps ${onboarding ? "cx-steps--tight" : ""}`}>
          {steps.dev && (
            <Step
              label="Spotify developer app"
              status={steps.dev}
              detail={
                steps.dev === "done"
                  ? "Client ID saved"
                  : p.firstRun
                    ? "One-time setup, about three minutes"
                    : "Paste the Client ID to use"
              }
            />
          )}
          <Step label="Spotify account" status={steps.account} detail={accountDetail} />
          <Step label="Spotify desktop app" status={steps.app} detail={appDetail} />
          <Step label="Playback device" status={steps.device} detail={deviceDetail} />
        </ol>

        {p.phase === "setup" && (
          <SetupGuide
            firstRun={p.firstRun}
            busy={p.busy}
            error={p.notice?.message ?? null}
            canGoBack={p.canGoBack}
            onSave={p.onSaveClientId}
            onBack={p.onBack}
          />
        )}
        {p.phase === "login" && (
          <SignInStep
            firstRun={p.firstRun}
            busy={p.busy}
            expired={expired}
            failure={signInFailure}
            onSignIn={p.onSignIn}
            onCancel={p.onCancelSignIn}
            onChangeClientId={p.onChangeClientId}
          />
        )}
        {!onboarding && <ConnectHelp elapsed={elapsed} launching={launching} />}

        {(lp || canContinue) && (
          <div className="cx-foot">
            {lp ? (
              <div className="cx-resume">
                <Cover images={lp.track.album?.images} name={lp.track.album?.name ?? lp.track.name} size={34} radius={6} />
                <div className="cx-resume__text">
                  <div className="cx-resume__eyebrow">PICKS UP WHERE YOU LEFT OFF</div>
                  <div className="cx-resume__track">
                    {lp.track.name}
                    {lp.track.artists.length > 0 && ` · ${artistNames(lp.track.artists)}`}
                  </div>
                </div>
              </div>
            ) : (
              <span />
            )}
            {canContinue && (
              <button className="cx-continue" onClick={continueToStrata}>
                Continue to Strata
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

type Action = [label: string, run: () => void];

function Actions({ primary, secondary }: { primary: Action | null; secondary: Action | null }) {
  if (!primary && !secondary) return null;
  return (
    <div className="cx-actions">
      {primary && (
        <button className="grad-btn cx-primary" onClick={primary[1]}>
          {primary[0]}
        </button>
      )}
      {secondary && (
        <button className="cx-link" onClick={secondary[1]}>
          {secondary[0]}
        </button>
      )}
    </div>
  );
}

/** The live steps' help and the action that fixes a problem. */
function ConnectHelp({ elapsed, launching }: { elapsed: number; launching: boolean }) {
  const s = useConnect();
  const f = s.failure;
  const stage = s.progress?.stage ?? null;
  const help = f
    ? problemHelp(f.problem, s.handoff)
    : !s.attempting
      ? null
      : s.launch === "protocol"
        ? "Spotify isn't installed where it usually lives, so Strata asked your system to open it. If you don't have Spotify yet, get it from spotify.com."
        : launching && elapsed > SLOW_MS
          ? "Spotify can take a minute on first launch or while it updates. Strata carries on the moment it's up."
          : !launching && stage !== "activating" && elapsed > SLOW_MS
            ? "Spotify is slow to answer. Strata keeps trying; check your connection if this lasts."
            : null;

  const retry: Action = ["Retry", () => void connect()];
  const chooseDevice: Action = [
    "Choose a device",
    () => {
      continueToStrata();
      useUi.getState().openOverlay({ kind: "settings", section: "playback" });
    },
  ];
  const [primary, secondary]: [Action | null, Action | null] = !f
    ? [null, s.launch === "protocol" ? ["Get Spotify", getSpotify] : null]
    : f.problem === "not-installed"
      ? [["Get Spotify", getSpotify], retry]
      : f.problem === "signed-out"
        ? s.handoff
          ? [retry, ["Show Spotify", () => void showSpotify()]]
          : [["Show Spotify", () => void showSpotify()], retry]
        : f.problem === "timed-out"
          ? [retry, ["Show Spotify", raiseSpotify]]
          : f.problem === "no-usable-device"
            ? [chooseDevice, retry]
            : f.problem === "premium"
              ? [["Get Premium", getPremium], retry]
              : [retry, null];
  return (
    <>
      {help && <div className="cx-help">{help}</div>}
      <Actions primary={primary} secondary={secondary} />
    </>
  );
}

/* ---- Setup: the Spotify developer app ------------------------------------ */

function SetupGuide(props: {
  firstRun: boolean;
  busy: boolean;
  error: string | null;
  canGoBack: boolean;
  onSave: (id: string) => void;
  onBack: () => void;
}) {
  const [value, setValue] = useState("");
  const id = cleanClientId(value);
  const valid = isClientId(id);
  const save = () => {
    if (valid && !props.busy) props.onSave(id);
  };
  return (
    <>
      <p className="cx-lead">
        {props.firstRun
          ? "Spotify lets apps like Strata in only through a developer app of your own. It's free and takes about three minutes. You'll need the Spotify Premium account you listen with."
          : "Paste the Client ID of the Spotify developer app Strata should use — or make a new app with the same steps."}
      </p>
      <ol className="cx-howto">
        <li>
          Open the developer dashboard and log in with the Spotify account you listen with. First
          time there? Accept the terms and verify your email when it asks.{" "}
          <button type="button" className="cx-inline" onClick={openDashboard}>
            Open the dashboard
          </button>
        </li>
        <li>
          Click <b>Create app</b>. Any name and description will do — “Strata” is fine. Leave
          Website empty.
        </li>
        <li>
          Under <b>Redirect URIs</b>, paste this address exactly and click <b>Add</b>:
          <CopyRow text={REDIRECT_URI} />
        </li>
        <li>
          Under <b>Which API/SDKs are you planning to use?</b> tick <b>Web API</b>, tick the terms
          box, and click <b>Save</b>.
        </li>
        <li>
          Open the app's <b>Settings</b> and copy its <b>Client ID</b> (not the Client secret):
          <div className="cx-field">
            <input
              className="cx-input"
              aria-label="Client ID"
              placeholder="Paste the Client ID"
              value={value}
              onChange={(e) => setValue(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") save();
              }}
              spellCheck={false}
              autoComplete="off"
              autoFocus
            />
            <button className="grad-btn cx-save" disabled={!valid || props.busy} onClick={save}>
              {props.busy ? "Saving…" : "Continue"}
            </button>
          </div>
        </li>
      </ol>
      {value.trim() !== "" && !valid && (
        <div className="cx-note cx-note--warn">
          A Client ID is 32 characters, 0–9 and a–f. Copy it again from the app's Settings.
        </div>
      )}
      {props.error && (
        <div className="cx-error" role="alert">
          {props.error}
        </div>
      )}
      {props.canGoBack && <Actions primary={null} secondary={["Back to sign-in", props.onBack]} />}
    </>
  );
}

/** A value to copy exactly, with a Copy button. The text stays selectable
 *  for a manual copy if the clipboard is unavailable. */
function CopyRow({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="cx-copy">
      <code className="cx-copy__text">{text}</code>
      <button
        type="button"
        className="cx-copy__btn"
        aria-label={`Copy ${text}`}
        onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true), () => {})}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/* ---- Sign-in: the browser login ------------------------------------------ */

function SignInStep(props: {
  firstRun: boolean;
  busy: boolean;
  expired: boolean;
  failure: SignInNotice | null;
  onSignIn: () => void;
  onCancel: () => void;
  onChangeClientId: () => void;
}) {
  const { busy, failure } = props;
  // A Client ID Spotify doesn't know is fixed in setup, not by retrying.
  const wrongId = failure?.problem === "invalid_client";
  const changeId: Action = ["Use a different Client ID", props.onChangeClientId];
  const secondary: Action = busy
    ? ["Cancel", props.onCancel]
    : wrongId
      ? ["Try again", props.onSignIn]
      : changeId;
  return (
    <>
      {failure ? (
        <div className="cx-help cx-help--warn" role="alert">
          {signInHelp(failure, props.onChangeClientId)}
        </div>
      ) : (
        <p className="cx-lead">
          {props.expired && "Your Spotify sign-in has expired or was turned off. "}
          Strata opens Spotify's sign-in page in your browser. Log in with the account you listen
          with, press <b>Agree</b>, and come back here — Strata carries on by itself.
        </p>
      )}
      {(busy || failure?.problem === "timeout") && (
        <BrowserTips onChangeClientId={props.onChangeClientId} />
      )}
      {props.firstRun && !busy && !failure && (
        <p className="cx-note">
          Later, the first album or search page you open inside Strata asks you to log in to
          Spotify once more. That's Spotify's own page; it remembers you after that.
        </p>
      )}
      <div className="cx-actions">
        <button
          className="grad-btn cx-primary"
          disabled={busy}
          onClick={wrongId ? props.onChangeClientId : props.onSignIn}
        >
          {busy ? (
            "Waiting for your browser…"
          ) : wrongId ? (
            changeId[0]
          ) : failure ? (
            "Try again"
          ) : (
            <>
              Connect Spotify
              <ArrowRightIcon size={13} color="var(--acc-ink)" strokeWidth={2.4} />
            </>
          )}
        </button>
        <button className="cx-link" onClick={secondary[1]}>
          {secondary[0]}
        </button>
      </div>
    </>
  );
}

function signInHelp(failure: SignInNotice, changeClientId: () => void): ReactNode {
  switch (failure.problem) {
    case "denied":
      return "Spotify's page was left with Cancel instead of Agree. Strata needs that permission to see and control what's playing — try again and press Agree.";
    case "not_allowed":
      return (
        <>
          Spotify keeps new developer apps in development mode: at most five accounts the app's
          owner allows can sign in, and the owner needs Premium.
          <span className="cx-help__para">
            If you made the app, connect with the same Spotify account you used on the dashboard.
            If the Client ID came from someone else, ask them to add your name and Spotify email
            under <b>User Management</b> in their app's settings — or make your own app with{" "}
            <button type="button" className="cx-inline" onClick={changeClientId}>
              Use a different Client ID
            </button>
            .{" "}
            <button type="button" className="cx-inline" onClick={openDashboard}>
              Open the dashboard
            </button>
          </span>
        </>
      );
    case "invalid_client":
      return "Spotify rejected the Client ID Strata has saved. Copy it again from your app's Settings on the developer dashboard.";
    case "port_busy":
      return "Strata hears back from the browser on this computer's port 8888, and another program is using it. Close that program — or an earlier sign-in still waiting — and try again.";
    case "timeout":
      return "Strata waited five minutes and the browser never came back. If it showed an error page, the fixes are below; otherwise try again and press Agree.";
    case "network":
      return "Strata couldn't reach Spotify to finish signing in. Check your internet connection and try again.";
    case "browser":
      return "Strata couldn't open your web browser. Make sure Windows has a default browser set, then try again.";
    default:
      return (
        <>
          Spotify or Strata reported:
          <span className="cx-help__raw">{failure.message}</span>
        </>
      );
  }
}

/** What to do when the browser shows Spotify's error page instead of the
 *  Agree page — the two setup mistakes that end there, never back here. */
function BrowserTips({ onChangeClientId }: { onChangeClientId: () => void }) {
  return (
    <div className="cx-tips">
      <div className="cx-tips__head">Browser showing an error instead of Agree?</div>
      <div className="cx-tips__code">INVALID_CLIENT: Invalid redirect URI</div>
      <div className="cx-tips__fix">
        The app is missing the redirect address. On the dashboard, open the app's Settings, add it
        under Redirect URIs, and Save.{" "}
        <button type="button" className="cx-inline" onClick={openDashboard}>
          Open the dashboard
        </button>
        <CopyRow text={REDIRECT_URI} />
      </div>
      <div className="cx-tips__code">INVALID_CLIENT: Invalid client</div>
      <div className="cx-tips__fix">
        The Client ID is wrong.{" "}
        <button type="button" className="cx-inline" onClick={onChangeClientId}>
          Use a different Client ID
        </button>
      </div>
    </div>
  );
}

function Step({ label, status, detail }: { label: string; status: StepStatus; detail: string }) {
  return (
    <li className={`cx-step cx-step--${status}`} aria-current={status === "current" ? "step" : undefined}>
      <span className="cx-step__icon">
        {status === "active" ? (
          <Spinner small />
        ) : status === "done" ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--ok)" strokeWidth={3}>
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        ) : (
          <span className="cx-step__dot" />
        )}
      </span>
      <span className="cx-step__text">
        <span className="cx-step__label">{label}</span>
        {detail && <span className="cx-step__detail">{detail}</span>}
      </span>
    </li>
  );
}

/** Re-render every second while `ticking`: elapsed times and the slow-step
 *  help read the wall clock as they render. */
function useSecondTick(ticking: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [ticking]);
}

/** Entrance fade driven per frame (CSS animations never run on the owner's
 *  machine). A stalled frame loop can't leave the card invisible: a timer
 *  finishes the fade regardless. */
function useFadeIn(ref: RefObject<HTMLElement | null>, on: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(Math.max((t - t0) / FADE_MS, 0), 1);
      el.style.opacity = String(k);
      el.style.translate = `0 ${(1 - k) * 8}px`;
      return k;
    };
    step(t0);
    let raf = requestAnimationFrame(function tick(t) {
      if (step(t) < 1) raf = requestAnimationFrame(tick);
    });
    const done = setTimeout(() => {
      cancelAnimationFrame(raf);
      step(t0 + FADE_MS);
    }, FADE_MS + 200);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(done);
      el.style.opacity = "";
      el.style.translate = "";
    };
  }, [on, ref]);
}
