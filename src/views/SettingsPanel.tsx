// Settings — the app's one control surface, a centred glass panel: a section
// rail on the left and the chosen section on the right. Playback (the
// Connect target), Lyrics (show/hide, timing style, the online-fetch
// opt-out, timing fixes), Appearance (backdrop), Library (Liked Songs
// depth), Account (logout) and About (version + shortcuts).

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { version } from "../../package.json";
import { api } from "../lib/api";
import { playerView } from "../lib/player";
import type { Device, SpotifyWindow } from "../lib/types";
import { DeviceIcon } from "../components/icons";
import { currentUser, logout as endSession, setAccount } from "../ui/account";
import { ensureSpotify } from "../ui/actions";
import { useDialogFocus } from "../ui/focusTrap";
import { clearLyricOffsets } from "../ui/lyricOffset";
import { usePalette } from "../ui/palette";
import { useUi, type BackdropMode, type LikedDepth, type SettingsSection } from "../ui/store";
import "./devices.css";
import "./settings.css";

const SECTIONS: { id: SettingsSection; name: string }[] = [
  { id: "playback", name: "Playback" },
  { id: "lyrics", name: "Lyrics" },
  { id: "appearance", name: "Appearance" },
  { id: "library", name: "Library" },
  { id: "account", name: "Account" },
  { id: "about", name: "About" },
];

/** Settings reopens on the section it was left on (for this run). */
let lastSection: SettingsSection = "playback";

const MODES: { id: BackdropMode; name: string; sub: string }[] = [
  { id: "ink", name: "Ink blobs", sub: "album colors dissolving in misted glass" },
  { id: "mesh", name: "Living gradient", sub: "album colors melting slowly into one another" },
  { id: "aurora", name: "Aurora", sub: "ribbons of album color drifting across a night sky" },
];

const LYRIC_MODES: { id: boolean; name: string; sub: string }[] = [
  { id: true, name: "Word by word", sub: "each word fills as it's sung" },
  { id: false, name: "Line by line", sub: "whole lines light up" },
];

const DEPTHS: LikedDepth[] = [500, 1000, 2000];

/** `opening`: the section to open on (the device list for "choose a
 *  device"); otherwise the one it was left on. */
export function SettingsPanel({ section: opening }: { section?: SettingsSection }) {
  const close = useUi((s) => s.closeOverlay);
  const [section, select] = useState<SettingsSection>(opening ?? lastSection);
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);
  useEffect(() => {
    lastSection = section;
  }, [section]);

  // Up/Down (Home/End) move between sections, like any vertical tab list.
  const railKeys = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = SECTIONS.findIndex((s) => tabId(s.id) === (e.target as HTMLElement).id);
    if (i < 0) return;
    const n = SECTIONS.length;
    const next =
      e.key === "ArrowDown" ? (i + 1) % n
      : e.key === "ArrowUp" ? (i - 1 + n) % n
      : e.key === "Home" ? 0
      : e.key === "End" ? n - 1
      : -1;
    if (next < 0) return;
    e.preventDefault();
    select(SECTIONS[next].id);
    document.getElementById(tabId(SECTIONS[next].id))?.focus();
  };

  const current = SECTIONS.find((s) => s.id === section)!;

  return (
    <div
      className="set-panel"
      role="dialog"
      aria-label="Settings"
      tabIndex={-1}
      ref={ref}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="set-panel__rail">
        <div className="set-panel__eyebrow">SETTINGS</div>
        <div role="tablist" aria-orientation="vertical" aria-label="Settings sections" onKeyDown={railKeys}>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              id={tabId(s.id)}
              aria-selected={s.id === section}
              aria-controls="set-section"
              className={`set-tab ${s.id === section ? "set-tab--active" : ""}`}
              onClick={() => select(s.id)}
            >
              {s.name}
            </button>
          ))}
        </div>
      </div>
      <div className="set-panel__main">
        <div className="set-panel__head">
          <div className="set-panel__heading">{current.name}</div>
          <button className="set-panel__close" aria-label="Close settings" onClick={close}>
            ✕
          </button>
        </div>
        <div
          className="set-panel__body slim-scroll"
          role="tabpanel"
          id="set-section"
          aria-labelledby={tabId(section)}
        >
          {section === "playback" && (
            <PlaybackSection onStartSpotify={() => { ensureSpotify(); close(); }} />
          )}
          {section === "lyrics" && <LyricsSection />}
          {section === "appearance" && <AppearanceSection />}
          {section === "library" && <LibrarySection />}
          {section === "account" && <AccountSection />}
          {section === "about" && <AboutSection />}
        </div>
      </div>
    </div>
  );
}

const tabId = (id: SettingsSection) => `set-tab-${id}`;

/* ---- Sections ------------------------------------------------------------ */

function PlaybackSection({ onStartSpotify }: { onStartSpotify: () => void }) {
  return (
    <>
      <div className="set-label">DEVICES</div>
      <div className="set-group">
        <DevicesSection onStartSpotify={onStartSpotify} />
      </div>
      <div className="set-hint">
        Strata controls the device Spotify is playing on. Transfer moves the session as it is —
        paused stays paused.
      </div>

      <div className="set-label">SPOTIFY APP</div>
      <div className="set-group">
        <SpotifyAppRow onStartSpotify={onStartSpotify} />
      </div>
      <div className="set-hint">
        Audio quality, volume normalization, crossfade and Spotify's other playback settings live
        in the Spotify desktop app, under its Settings.
      </div>
    </>
  );
}

/** Show / hide the real Spotify desktop client (its own settings live only
 *  there). Strata's own hidden client can be shown and hidden again; one the
 *  user started is only brought to the front. */
function SpotifyAppRow({ onStartSpotify }: { onStartSpotify: () => void }) {
  const [w, setW] = useState<SpotifyWindow | null>(null);
  const [busy, setBusy] = useState(false);

  // While this section is open: the user may close, minimize or reopen the
  // window from Spotify's side, so the toggle keeps up (local calls only).
  useEffect(() => {
    const load = () => api.getSpotifyWindow().then(setW, () => setW(null));
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, []);

  async function run(action: () => Promise<SpotifyWindow>) {
    setBusy(true);
    try {
      setW(await action());
    } catch (e) {
      console.error("[strata]", e);
    } finally {
      setBusy(false);
    }
  }

  const [sub, button]: [string, [string, () => void] | null] =
    w === null
      ? ["Looking for Spotify…", null]
      : !w.running
        ? ["Not running. Strata starts it hidden when there's something to play.", ["Start Spotify", onStartSpotify]]
        : !w.managed
          ? ["You opened this Spotify yourself, so its window stays yours.", ["Bring to front", () => void run(api.showSpotifyWindow)]]
          : w.shown
            ? [
                "On screen. In Spotify, press Ctrl and comma for its Settings. Hide it here when you're done — closing its window quits Spotify.",
                ["Hide", () => void run(api.hideSpotifyWindow)],
              ]
            : ["Running hidden behind Strata, which started it.", ["Show", () => void run(api.showSpotifyWindow)]];

  return (
    <div className="set-row set-row--static">
      <div className="set-row__main">
        <div className="set-row__name">Spotify desktop app</div>
        <div className="set-row__sub set-row__sub--prose">{sub}</div>
      </div>
      {button && (
        <button type="button" className="set-btn" disabled={busy} onClick={button[1]}>
          {button[0]}
        </button>
      )}
    </div>
  );
}

function LyricsSection() {
  const lyricsOn = useUi((s) => s.lyricsOn);
  const toggleLyrics = useUi((s) => s.toggleLyrics);
  const wordSync = useUi((s) => s.wordSync);
  const setWordSync = useUi((s) => s.setWordSync);
  const lyricsNetwork = useUi((s) => s.lyricsNetwork);
  const setLyricsNetwork = useUi((s) => s.setLyricsNetwork);
  const [cleared, setCleared] = useState(false);

  return (
    <>
      <div className="set-label">DISPLAY</div>
      <div className="set-group">
        {/* Hiding lyrics is a layout choice; with online fetching off there
            are no lyrics to show, so the switch is out. */}
        <SwitchRow
          name="Show lyrics"
          sub={
            lyricsNetwork
              ? "the lyrics column beside the cover; off, the cover and song rest on their own"
              : "unavailable while online lyrics are off — turn on Fetch lyrics online below"
          }
          on={lyricsOn && lyricsNetwork}
          disabled={!lyricsNetwork}
          onToggle={toggleLyrics}
        />
      </div>

      <div className="set-label">TIMING STYLE</div>
      <div className="set-group">
        {LYRIC_MODES.map((m) => (
          <SettingRow key={String(m.id)} active={wordSync === m.id} onSelect={() => setWordSync(m.id)}>
            <RowText name={m.name} sub={m.sub} active={wordSync === m.id} />
          </SettingRow>
        ))}
      </div>
      <div className="set-hint">
        Word timing depends on the track — lines without it always sync line by line.
      </div>

      <div className="set-label">ONLINE LYRICS</div>
      <div className="set-group">
        <SwitchRow
          name="Fetch lyrics online"
          sub="song title, artist, album and length are sent to Musixmatch and LRCLIB"
          on={lyricsNetwork}
          onToggle={() => setLyricsNetwork(!lyricsNetwork)}
        />
      </div>
      {!lyricsNetwork && <div className="set-hint">Off — lyrics disabled, nothing is sent.</div>}

      <div className="set-label">FIX TIMING</div>
      <div className="set-group">
        <div className="set-row set-row--static">
          <div className="set-row__main">
            <div className="set-row__name">Lyrics running early or late?</div>
            <div className="set-row__sub set-row__sub--prose">
              While the track plays, Ctrl+scroll over the lyrics to nudge them 0.1 s at a time, or
              Ctrl+click the line you're hearing to sync to it. Fixes are kept per track.
            </div>
          </div>
          <button
            type="button"
            className="set-btn"
            disabled={cleared}
            onClick={() => {
              clearLyricOffsets();
              setCleared(true);
            }}
          >
            {cleared ? "Cleared" : "Reset timing adjustments"}
          </button>
        </div>
      </div>
    </>
  );
}

function AppearanceSection() {
  const mode = useUi((s) => s.backdropMode);
  const setMode = useUi((s) => s.setBackdropMode);
  const swatches = usePalette((s) => s.swatches);
  // The previews paint with the playing album's colors, like the backdrop.
  const colors = Object.fromEntries(
    [0, 1, 2, 3].map((i) => [`--sw-${i}`, swatches[i % swatches.length]]),
  ) as CSSProperties;
  return (
    <>
      <div className="set-label">BACKDROP</div>
      <div className="set-group" style={colors}>
        {MODES.map((m) => (
          <SettingRow key={m.id} active={mode === m.id} onSelect={() => setMode(m.id)}>
            <span className={`set-row__swatch set-row__swatch--${m.id}`} />
            <RowText name={m.name} sub={m.sub} active={mode === m.id} />
          </SettingRow>
        ))}
      </div>
    </>
  );
}

function LibrarySection() {
  const depth = useUi((s) => s.likedDepth);
  const setDepth = useUi((s) => s.setLikedDepth);
  return (
    <>
      <div className="set-label">LIKED SONGS</div>
      <div className="set-depth">
        {DEPTHS.map((d) => (
          <button
            key={d}
            className={`set-depth__opt ${depth === d ? "set-depth__opt--active" : ""}`}
            aria-pressed={depth === d}
            onClick={() => setDepth(d)}
          >
            {d}
          </button>
        ))}
      </div>
      <div className="set-hint">
        How many saved tracks the drawer loads. Deeper takes longer on first open.
      </div>
    </>
  );
}

function AccountSection() {
  const [user, setUser] = useState(currentUser);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (user) return;
    api.getSession().then(
      (s) => {
        if (s.user) {
          setAccount(s.user);
          setUser(s.user);
        }
      },
      () => {},
    );
  }, [user]);

  async function logout() {
    setLoggingOut(true);
    try {
      // Nothing of this account survives: caches, remembered playback,
      // calibrations, the optimistic gate. Then back through the auth gate.
      await endSession();
      window.location.reload();
    } catch (e) {
      console.error("[strata]", e);
      setLoggingOut(false);
    }
  }

  return (
    <>
      <div className="set-label">SPOTIFY ACCOUNT</div>
      <div className="set-group">
        <div className="set-row set-row--static">
          <div className="set-row__main">
            <div className="set-row__name">{user?.display_name ?? user?.id ?? "Signed in"}</div>
            <div className="set-row__sub">
              {user?.product === "premium" ? "Spotify Premium" : "Spotify"}
            </div>
          </div>
          <button className="set-btn set-btn--danger" onClick={logout} disabled={loggingOut}>
            {loggingOut ? "…" : "Log out"}
          </button>
        </div>
      </div>
      <div className="set-hint">
        Logging out forgets this account's library cache, remembered playback and timing fixes.
        Preferences on this computer stay.
      </div>
    </>
  );
}

const KEYS: { what: string; keys: string[][] }[] = [
  { what: "Play / pause", keys: [["Space"]] },
  { what: "Back / forward 10 seconds", keys: [["←"], ["→"]] },
  { what: "Previous / next track", keys: [["Ctrl", "←"], ["Ctrl", "→"]] },
  { what: "Search", keys: [["Ctrl", "K"]] },
  { what: "Close the menu, panel or drawer on top", keys: [["Esc"]] },
];

const MOUSE: { what: string; how: string }[] = [
  { what: "Step back / forward through panels", how: "Mouse back / forward buttons" },
  { what: "Jump to a lyric line", how: "Click the line" },
  { what: "Nudge this track's lyric timing by 0.1 s", how: "Ctrl + scroll over the lyrics" },
  { what: "Sync this track's lyrics to a line", how: "Ctrl + click the line" },
  { what: "Browse the lyrics (scroll back to follow again)", how: "Scroll over the lyrics" },
];

function AboutSection() {
  return (
    <>
      <div className="set-label">STRATA</div>
      <div className="set-group">
        <div className="set-row set-row--static">
          <div className="set-row__main">
            <div className="set-row__name">Version {version}</div>
            <div className="set-row__sub">A glass now-playing layer over the Spotify app.</div>
          </div>
        </div>
      </div>

      <div className="set-label">KEYBOARD</div>
      <div className="set-group">
        {KEYS.map((k) => (
          <div key={k.what} className="set-key">
            <span className="set-key__what">{k.what}</span>
            <span className="set-key__how">
              {k.keys.map((combo, i) => (
                <span key={i} className="set-key__combo">
                  {i > 0 && <span className="set-key__or">/</span>}
                  {combo.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>

      <div className="set-label">MOUSE</div>
      <div className="set-group">
        {MOUSE.map((m) => (
          <div key={m.what} className="set-key">
            <span className="set-key__what">{m.what}</span>
            <span className="set-key__how set-key__how--text">{m.how}</span>
          </div>
        ))}
      </div>
    </>
  );
}

/* ---- Rows ---------------------------------------------------------------- */

/** One choice in a settings group: a real button (keyboard + screen reader),
 *  pressed when it's the active choice. */
function SettingRow({
  active,
  onSelect,
  children,
}: {
  active: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`set-row ${active ? "set-row--active" : ""}`}
      aria-pressed={active}
      onClick={onSelect}
    >
      {children}
      {active && <span className="set-row__badge">Active</span>}
    </button>
  );
}

/** An on/off setting: the whole row is the switch. */
function SwitchRow({
  name,
  sub,
  on,
  disabled = false,
  onToggle,
}: {
  name: string;
  sub: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      className="set-row set-row--switch"
      onClick={onToggle}
    >
      <RowText name={name} sub={sub} active={false} />
      <span className={`set-switch ${on ? "set-switch--on" : ""}`} aria-hidden="true" />
    </button>
  );
}

function RowText({ name, sub, active }: { name: string; sub: string; active: boolean }) {
  return (
    <div className="set-row__main">
      <div className={`set-row__name ${active ? "set-row__name--active" : ""}`}>{name}</div>
      <div className="set-row__sub">{sub}</div>
    </div>
  );
}

/* ---- Devices (Connect target) ----------------------------------------- */

function DevicesSection({ onStartSpotify }: { onStartSpotify: () => void }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const load = () => api.getDevices().then(setDevices, () => setDevices([]));
    load();
    const t = setInterval(load, 8000); // only while this section is shown; rate-budget diet
    return () => clearInterval(t);
  }, []);

  async function transfer(d: Device) {
    if (!d.id) return;
    setBusyId(d.id);
    try {
      // Move the session as it is: paused stays paused, playing keeps playing.
      await api.transferPlayback(d.id, playerView().isPlaying);
      setDevices(await api.getDevices().catch(() => devices ?? []));
    } catch (e) {
      console.error("[strata]", e);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      {devices === null && <div className="dev-pop__note">Looking for devices…</div>}
      {devices?.length === 0 && (
        <div className="dev-pop__note">
          No devices found —{" "}
          <button className="dev-pop__start" onClick={onStartSpotify}>
            start the Spotify app
          </button>{" "}
          and it will appear here.
        </div>
      )}
      {devices?.map((d, i) => {
        const body = (
          <>
            <DeviceIcon
              type={d.device_type ?? ""}
              color={d.is_active ? "var(--acc-chip)" : "rgba(255,255,255,.6)"}
            />
            <div className="dev-row__main">
              <div className={`dev-row__name ${d.is_active ? "dev-row__name--active" : ""}`}>
                {d.name}
              </div>
              <div className="dev-row__type">
                {d.device_type}
                {d.is_active ? " · this is the Connect target" : ""}
              </div>
            </div>
          </>
        );
        if (d.is_active) {
          return (
            <div key={d.id ?? i} className="dev-row dev-row--active">
              {body}
              <span className="dev-row__badge">
                <span className="dot" style={{ background: "var(--ok)", width: 5, height: 5 }} />
                Active
              </span>
            </div>
          );
        }
        if (d.is_restricted || !d.id) {
          // Spotify refuses Web API commands (transfer included) for
          // restricted devices — not a target, and said so.
          return (
            <div
              key={d.id ?? i}
              className="dev-row dev-row--inert"
              title="Spotify doesn't allow apps to control this device"
            >
              {body}
              <span className="dev-row__type">Not controllable</span>
            </div>
          );
        }
        return (
          <button
            key={d.id}
            type="button"
            className="dev-row"
            aria-label={`Transfer playback to ${d.name}`}
            onClick={() => transfer(d)}
          >
            {body}
            <span className="dev-row__transfer">{busyId === d.id ? "…" : "Transfer"}</span>
          </button>
        );
      })}
    </>
  );
}
