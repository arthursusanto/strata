// Strata shell: auth gating → the single-canvas app. One initPlayerSync()
// call lives here. Everything visual sits inside the glass frame over the
// album-art-derived wash.

import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./lib/api";
import { initPlayerSync, playerView, primePlayback, usePlayerStore } from "./lib/player";
import { controlBlocked } from "./lib/playerMath";
import { useUi } from "./ui/store";
import { clearPrivateState, setAccount } from "./ui/account";
import { ensureSpotify } from "./ui/actions";
import { initConnect, setGateReady, setSessionChecked, useConnect } from "./ui/connect";
import { initVolumeMemory } from "./ui/volumeMemory";
import { setSceneCovered } from "./ui/windowShown";
import { positionMsNow, durationMsNow } from "./ui/position";
import { cancelScheduledSeek, scheduleSeek } from "./ui/seek";
import { initEnergy } from "./ui/energy";
import { initLastPlayedCache, loadLastPlayed, playLastPlayed } from "./ui/lastPlayed";
import { clearHadSession, hadSession, markHadSession } from "./ui/sessionHint";
import { sessionNotice, signInNotice, type SignInNotice } from "./ui/connectMath";
import { Clock, DragStrip, TopRightBar, WindowControls } from "./components/chrome";
import { Backdrop } from "./components/Backdrop";
import { ConnectScreen } from "./views/ConnectScreen";
import { Canvas } from "./views/Canvas";
import { LibraryOverlay } from "./views/LibraryOverlay";
import { SettingsPanel } from "./views/SettingsPanel";
import { QueuePanel } from "./views/QueuePanel";
import { SpotifyView, pageKey } from "./views/SpotifyView";
import "./views/onboarding.css";

type Gate = "loading" | "setup" | "login" | "ready";

/** Elements that use Space themselves (it activates them): the global
 *  play/pause shortcut must not fire on top of that. */
const OWNS_SPACE =
  'button, a[href], select, [contenteditable], [role="button"], [role="menuitem"], [role="option"], [role="textbox"]';
/** Elements that use the arrow keys themselves (sliders, lists, text). */
const OWNS_ARROWS =
  'select, [contenteditable], [role="slider"], [role="menuitem"], [role="option"], [role="textbox"]';

/** Last-resort guard: a crash shows a recover card, never a black window. */
class CrashGuard extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  componentDidCatch(error: unknown) {
    console.error("[strata] UI crash", error);
  }
  render() {
    if (this.state.error == null) return this.props.children;
    // The guarded tree held the window controls (the window is frameless):
    // the card keeps them.
    return (
      <>
        <div className="ob-center">
          <div className="ob-card" style={{ textAlign: "center" }}>
            <div className="ob-title">Something glitched</div>
            <div className="ob-explainer">
              The interface hit an error. Playback in Spotify is unaffected.
            </div>
            <button
              className="grad-btn ob-continue"
              onClick={() => {
                // An overlay that crashed would crash again: recover onto the canvas.
                useUi.getState().closeOverlay();
                this.setState({ error: null });
              }}
            >
              Recover
            </button>
            <button className="ob-link" onClick={() => window.location.reload()}>
              Full reload
            </button>
          </div>
        </div>
        <div className="top-right-bar">
          <WindowControls />
        </div>
      </>
    );
  }
}

function App() {
  const [gate, setGate] = useState<Gate>("loading");
  const [busy, setBusy] = useState(false);
  /** What the setup / sign-in step has to explain. */
  const [notice, setNotice] = useState<SignInNotice | null>(null);
  /** This run started without a Client ID: the connection page walks the
   *  setup steps. A returning user never sees them. */
  const [firstRun, setFirstRun] = useState(false);
  /** A Client ID is saved (setup reached from sign-in can go back). */
  const [hasClientId, setHasClientId] = useState(false);
  const overlay = useUi((s) => s.overlay);
  // From boot until Spotify is usable (or the user continues past it), the
  // connection page stands in for the canvas: the session check, first-time
  // setup and sign-in show on it too. After that, the canvas and its pill.
  const bootDone = useConnect((s) => s.bootDone);
  const connecting = gate !== "ready" || !bootDone;
  const canvas = gate === "ready" && bootDone;

  // Subscribe to the playback event stream once, for the app's lifetime.
  useEffect(() => initPlayerSync(), []);
  useEffect(() => initLastPlayedCache(), []);
  useEffect(() => initEnergy(), []);
  useEffect(() => initVolumeMemory(), []);
  useEffect(() => initConnect(), []);
  // The connection machine works only past the auth gate; leaving it (a
  // session revoked mid-run) starts the boot over for the next sign-in.
  useEffect(() => setGateReady(gate === "ready"), [gate]);

  // Boot gate. The ref guards StrictMode's dev double-invocation from firing
  // duplicate session checks / ensureSpotify calls (harmless but noisy).
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    (async () => {
      try {
        const setup = await api.getSetupState();
        if (!setup.has_client_id) {
          setFirstRun(true);
          return setGate("setup");
        }
        setHasClientId(true);

        // Optimistic gate: if this machine had a working login, start
        // connecting Spotify at once and validate the session alongside it
        // instead of first holding a spinner through the keychain read +
        // possible token refresh + GET /me round-trip.
        if (hadSession()) {
          setGate("ready");
          ensureSpotify();
          try {
            const session = await api.getSession();
            if (session.logged_in && session.user) {
              // Scopes the caches to the validated account — switching (and
              // clearing) them if it isn't the one that was persisted.
              setAccount(session.user);
              setSessionChecked("ok");
            } else {
              // The backend says the session is gone: revoked/denied
              // ("auth"), refused by the developer app ("forbidden"), or
              // simply absent. Either way, the sign-in step, saying why,
              // with nothing of the old account left behind.
              clearPrivateState();
              setNotice(sessionNotice(session.reason));
              setGate("login");
            }
          } catch {
            // Transient (network down, Spotify 5xx): not a logout — carry
            // on with the saved sign-in and let the sync loop coast.
            setSessionChecked("unverified");
          }
          return;
        }

        const session = await api.getSession();
        if (session.logged_in && session.user) {
          setAccount(session.user);
          markHadSession();
          setSessionChecked("ok");
          setGate("ready");
          ensureSpotify();
        } else {
          clearPrivateState();
          setNotice(sessionNotice(session.reason));
          setGate("login");
        }
      } catch (e) {
        setNotice(signInNotice(e));
        setGate("login");
      }
    })();
  }, []);

  // A session revoked while running (token invalidated, access removed) is
  // terminal: polling can't recover it. Back to the login gate, with the
  // account's private state cleared — not the generic reconnecting pill.
  useEffect(() => {
    if (gate !== "ready") return;
    return usePlayerStore.subscribe((s, prev) => {
      if (s.session !== "revoked" || prev.session === "revoked") return;
      clearPrivateState();
      setNotice(sessionNotice("auth"));
      setFirstRun(false); // setup is long done: this is a returning user now
      setGate("login");
    });
  }, [gate]);

  // Global keyboard: ⌘K search, Space play/pause, arrows seek/skip, ESC.
  useEffect(() => {
    if (!canvas) return;
    // The control the pointer last pressed. It keeps focus, but Space there
    // is play/pause, not that click again. (`:focus-visible` can't tell: the
    // keypress itself turns it on.)
    let clicked: Element | null = null;
    const onPointerDown = (e: PointerEvent) => {
      clicked = e.target instanceof Element ? e.target.closest(OWNS_SPACE) : null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") clicked = null;
      // Something closer to the key already handled it (a menu, a slider).
      if (e.defaultPrevented) return;
      const ui = useUi.getState();
      const store = usePlayerStore.getState();
      const target = e.target instanceof Element ? e.target : null;
      const tag = target?.tagName;
      const typing = tag === "INPUT" || tag === "TEXTAREA";

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (ui.overlay?.kind === "spotify" && ui.overlay.page.kind === "search") {
          ui.closeOverlay();
        } else {
          ui.setSearchQuery(""); // fresh open starts blank; history-back keeps it
          ui.openOverlay({ kind: "spotify", page: { kind: "search" } });
        }
        return;
      }
      if (e.key === "Escape") {
        ui.dismissTop();
        return;
      }
      if (typing) return;
      if (e.key === " ") {
        // A focused button/link owns Space (it activates it); auto-repeat
        // would otherwise machine-gun play/pause.
        const owner = target?.closest(OWNS_SPACE);
        if (owner && owner !== clicked) return;
        e.preventDefault();
        if (e.repeat) return;
        // Dead session: Space must revive it exactly like the play button
        // (togglePlay would 404 silently against no active device).
        if (!store.server) {
          const lp = loadLastPlayed();
          if (lp) {
            playLastPlayed(lp);
            return;
          }
        }
        const v = playerView();
        if (!controlBlocked(v, v.isPlaying ? "pause" : "play")) store.togglePlay();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (target?.closest(OWNS_ARROWS)) return;
        e.preventDefault();
        const v = playerView();
        const forward = e.key === "ArrowRight";
        if (e.ctrlKey || e.metaKey) {
          // One skip per press: auto-repeat would skip ~30 tracks a second.
          if (e.repeat || controlBlocked(v, forward ? "next" : "previous")) return;
          if (forward) store.next();
          else store.previous();
        } else if (durationMsNow() > 0 && !controlBlocked(v, "seek")) {
          const step = forward ? 10_000 : -10_000;
          scheduleSeek(Math.max(0, Math.min(positionMsNow() + step, durationMsNow())));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
      cancelScheduledSeek();
    };
  }, [canvas]);

  // Mouse back/forward buttons navigate the overlay history like a browser.
  useEffect(() => {
    if (!canvas) return;
    const onPointerUp = (e: PointerEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        useUi.getState().navBack();
      } else if (e.button === 4) {
        e.preventDefault();
        useUi.getState().navForward();
      }
    };
    window.addEventListener("pointerup", onPointerUp);
    return () => window.removeEventListener("pointerup", onPointerUp);
  }, [canvas]);

  async function saveClientId(clientId: string) {
    setBusy(true);
    setNotice(null);
    try {
      await api.setClientId(clientId);
      // A changed Client ID ended the session (backend): the next boot must
      // not assume a sign-in either.
      clearHadSession();
      setHasClientId(true);
      setGate("login");
    } catch (e) {
      setNotice({ problem: "other", message: String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function connect() {
    setBusy(true);
    setNotice(null);
    try {
      const user = await api.startLogin();
      setAccount(user);
      markHadSession();
      setSessionChecked("ok");
      setGate("ready");
      primePlayback(); // a reconnected session shows live state at once
      ensureSpotify();
    } catch (e) {
      // A cancel isn't worth explaining (null); a missing Client ID is fixed
      // in setup, everything else on the sign-in step.
      const n = signInNotice(e);
      if (n?.problem === "no_client_id") {
        setHasClientId(false);
        setGate("setup");
      } else {
        setNotice(n);
      }
    } finally {
      setBusy(false);
    }
  }

  function changeClientId() {
    // From the browser tips mid-sign-in: that sign-in is abandoned.
    if (busy) api.cancelLogin().catch(() => {});
    setNotice(null);
    setGate("setup");
  }

  const dimmed = overlay && (overlay.kind === "settings" || overlay.kind === "library");
  // A Spotify page floats over the whole window: what it covers is hidden
  // (and stops painting under its glass bezel), and there is nothing left
  // around it to dim or click away on — its ✕, ESC or mouse back close it.
  // The lyric and progress clocks stop under it too (`sceneShown`).
  const pageOpen = overlay?.kind === "spotify";
  useEffect(() => setSceneCovered(pageOpen), [pageOpen]);

  return (
    <div className="app-frame">
      <Backdrop />
      <div className="app-glass" />
      <DragStrip />

      {/* One slot for the whole connection phase — setup, sign-in, the
          session check and the Spotify steps — so one handing over to the
          next never remounts the page. */}
      {connecting && (
        <CrashGuard>
          <ConnectScreen
            phase={gate === "ready" ? "connect" : gate}
            firstRun={firstRun}
            busy={busy}
            notice={notice}
            canGoBack={hasClientId}
            onSaveClientId={saveClientId}
            onSignIn={connect}
            onCancelSignIn={() => api.cancelLogin().catch(() => {})}
            onChangeClientId={changeClientId}
            onBack={() => {
              setNotice(null); // a setup error isn't a sign-in failure
              setGate("login");
            }}
          />
          <TopRightBar showApps={false} />
        </CrashGuard>
      )}

      {canvas && (
        <CrashGuard>
          <div className={pageOpen ? "scene scene--covered" : "scene"}>
            <Canvas />
            <Clock />
          </div>
          <TopRightBar showApps />
          {dimmed && <div className="dim" onClick={() => useUi.getState().closeOverlay()} />}
          {/* Popovers: the whole background becomes one big close button —
              the click is swallowed, never passed to what's underneath. */}
          {overlay?.kind === "queue" && (
            <div className="pop-catch" onClick={() => useUi.getState().closeOverlay()} />
          )}
          {overlay?.kind === "library" && <LibraryOverlay />}
          {overlay?.kind === "settings" && <SettingsPanel section={overlay.section} />}
          {overlay?.kind === "queue" && <QueuePanel />}
          {overlay?.kind === "spotify" && (
            <SpotifyView key={pageKey(overlay.page)} page={overlay.page} />
          )}
        </CrashGuard>
      )}
    </div>
  );
}

export default App;
