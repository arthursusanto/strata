//! The Spotify page view: open.spotify.com's own pages (artist, album,
//! playlist, Liked Songs, search) embedded *inside* the main window as one
//! child webview, cropped to its centre panel by an injected script
//! (`spotify_view.js`) that also routes the page's play controls to Strata.
//!
//! Why a child webview and not an iframe or a second window:
//! - An iframe is impossible — Spotify sends frame-blocking headers, and even
//!   past those the session cookie wouldn't ride along in a third-party frame,
//!   which kills the logged-in view (the only one with play counts and the
//!   user's own library).
//! - A second window is what this replaced: it reads as a separate app (title
//!   bar, taskbar entry, its own z-order). `Window::add_child` (Tauri's
//!   `unstable` feature) puts the webview in our own window instead, and the
//!   React panel drives its bounds.
//!
//! The webview is a native layer *above* the DOM: nothing React draws can
//! overlap it, and it can't have rounded corners of its own. It is created
//! transparent (`SURFACE`), the script clips the page to the frame's corner
//! radius, and the panel draws a matching card behind it — so past the
//! page's curve the frame's glass shows through, not a painted corner.
//!
//! Two Windows constraints carried over from the popout implementation:
//! window/webview work goes through the main thread (`add_child` does that
//! itself), and every webview sharing the WebView2 user-data folder must be
//! created with IDENTICAL browser arguments — a mismatch fails environment
//! creation and leaves a zombie webview (verified live 2026-07-23).
//!
//! It therefore shares the app's WebView2 user-data folder, which is also
//! where the Spotify web session lives: one login there persists across
//! restarts and across dev/installed builds (both resolve to
//! `%LOCALAPPDATA%\com.strata.app\EBWebView`). Giving this view its own
//! profile was tried and reverted — a second WebView2 environment can't share
//! the `--remote-debugging-port`, which costs the CDP probe workflow, and it
//! buys nothing the shared profile doesn't already give. Logging out of
//! Strata wipes that profile (`clear_web_session`), so the web session never
//! outlives the API account it was signed in beside.
//!
//! Moving between pages: once open.spotify.com is live in the view, a new
//! page is reached through Spotify's own router (`window.__strataNavigate`,
//! injected by the script) rather than a reload — the app shell stays up, so
//! opening a page is a data fetch, not a cold start. Anything else in the
//! view (parked, the login flow, first creation, an error page, a dead
//! renderer) gets a full navigation: the page is asked whether its hooks are
//! alive, and where it is, before anything is routed through it
//! (`probe_page`).
//!
//! Preloading: while the panel is closed, the frontend asks for the playing
//! track's artist and album once its lyrics are in (`preload_spotify_view`).
//! The view, created hidden if need be, visits them in place and rests on
//! the album, so the album opens already on screen and the artist comes from
//! Spotify's own cache. Then it is suspended (WebView2 `TrySuspend`): its
//! script and timers stop, so a page kept behind a closed panel can't poll
//! Spotify or retry against it (see `hide_spotify_view`). The view lives
//! while the window is on screen; minimized or hidden, it is closed after
//! `PARK_GRACE` (`release_spotify_view`). Keeping it costs about 50 MB of GPU
//! memory plus the renderer's RAM while Strata is visible: the owner's call
//! (2026-11-01), for pages that open at once.
//!
//! Back is bounded to the panel's own browsing: the view's history spans
//! every page it ever showed, so the script counts the steps the user took
//! since Strata last opened a page (`__strataDepth`), and its back (the
//! mouse's back button, Alt+←) walks only those — past them, back is
//! Strata's own overlay history.
//!
//! The panel has no header: the page carries its own close button and, on
//! the search page, its own search box (both injected by the script), and
//! the view takes the keyboard whenever it is shown.
//!
//! The page talks back over one channel: navigations to the reserved host
//! `strata.invalid`, which `allow_navigation` always denies and reads as a
//! message (`parse_signal`). Close, back/forward, Ctrl+K, the search query,
//! play and pause requests travel that way; everything is validated here and
//! anything malformed is dropped.
//!
//! On IPC: Tauri injects its bridge object into every webview, this one
//! included, but the ACL rejects commands whose origin is remote, so nothing
//! in `open.spotify.com` can call one. That gate is the ONLY thing separating
//! the page from every Strata command — never add a `remote.urls` block to
//! the capabilities file, or Spotify's own JS inherits it.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::utils::config::Color;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Runtime, Webview,
    WebviewBuilder, WebviewUrl,
};
use url::Url;

/// Webview label; also the key the frontend never needs to know.
const LABEL: &str = "spotify";

/// Where `diag` writes, once the first line resolves the app's log folder.
static DIAG: Mutex<Option<PathBuf>> = Mutex::new(None);

/// The log is moved aside (`spotify-view.old.log`) past this size.
const DIAG_MAX_BYTES: u64 = 512 * 1024;

/// One line in the view's own log, `spotify-view.log` in the app's log
/// folder (`%LOCALAPPDATA%\com.strata.app\logs`): every show (how it was
/// planned, how long the page took to answer), every full page load (ours or
/// the page's own), suspends, preloads, closes, and whether the login
/// cookies are there. The owner saw pages load and then load again
/// (2026-11-02), which no test reproduced: the next time, this leaves a
/// trace. Paths, timings and cookie names only, never a value or anything
/// the page shows. Lines start with Unix milliseconds. Debug builds echo
/// them to stderr.
pub(crate) fn diag<R: Runtime>(app: &AppHandle<R>, line: impl std::fmt::Display) {
    use std::io::Write as _;
    if cfg!(debug_assertions) {
        eprintln!("[strata] {line}");
    }
    let mut path = lock(&DIAG);
    if path.is_none() {
        *path = app
            .path()
            .app_log_dir()
            .ok()
            .map(|dir| dir.join("spotify-view.log"));
    }
    let Some(file) = path.as_ref() else {
        return;
    };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::metadata(file).is_ok_and(|m| m.len() > DIAG_MAX_BYTES) {
        let _ = std::fs::rename(file, file.with_extension("old.log"));
    }
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    if let Ok(mut out) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
    {
        let _ = writeln!(out, "{ms} {line}");
    }
}

/// Transparent (WebView2 takes alpha 0 or nothing): until the page paints,
/// and wherever it doesn't — past its rounded clip, behind the load veil, on
/// `about:blank` — the panel's own page card and glass frame show through, so
/// the native layer never reads as a dark rectangle laid over the app.
const SURFACE: Color = Color(0, 0, 0, 0);

/// Crop, playback routing and in-place navigation, injected before the
/// page's own scripts on every navigation.
const INIT_SCRIPT: &str = include_str!("spotify_view.js");

/// The web player. Pages are built against it, and only a document on it has
/// the router `__strataNavigate` drives.
const SPOTIFY_HOST: &str = "open.spotify.com";

/// Panel-relative placement, in CSS pixels from the main webview — which are
/// logical pixels for the window, so they pass through unconverted.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct ViewRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl From<ViewRect> for Rect {
    fn from(r: ViewRect) -> Self {
        Rect {
            position: LogicalPosition::new(r.x, r.y).into(),
            // A zero/negative size is a valid CSS layout state (panel not laid
            // out yet) but not a valid webview size.
            size: LogicalSize::new(r.width.max(1.0), r.height.max(1.0)).into(),
        }
    }
}

/// A page the view can show. The frontend names a page, never a URL: the URL
/// is built here from validated parts (`page_url`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SpotifyPage {
    Artist { id: String },
    Album { id: String },
    Playlist { id: String },
    Liked,
    Search { query: String },
    /// The user's library: Spotify's own, which only the desktop client
    /// shows (desktop_view.js); the web view has none.
    Library,
}

/// What the desktop client is asked to show for `page`: its path, or the
/// library's token (the library is the client's sidebar, not a route).
#[cfg(windows)]
fn desktop_target(page: &SpotifyPage) -> Result<String, String> {
    match page {
        SpotifyPage::Library => Ok("library".to_string()),
        _ => page_url(page).map(|url| url.path().to_string()),
    }
}

const MAX_ID_LEN: usize = 64;
const MAX_QUERY_CHARS: usize = 200;

/// A Spotify id as this view accepts it: 1–64 ASCII alphanumerics. (Real ids
/// are 22 base-62 characters; the bound only has to keep paths and signals
/// sane.)
fn is_id(id: &str) -> bool {
    (1..=MAX_ID_LEN).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn page_url(page: &SpotifyPage) -> Result<Url, String> {
    let entity = |kind: &str, id: &str| {
        if is_id(id) {
            Ok(format!("/{kind}/{id}"))
        } else {
            Err(format!("invalid {kind} id"))
        }
    };
    let path = match page {
        SpotifyPage::Artist { id } => entity("artist", id)?,
        SpotifyPage::Album { id } => entity("album", id)?,
        SpotifyPage::Playlist { id } => entity("playlist", id)?,
        SpotifyPage::Liked => "/collection/tracks".to_string(),
        SpotifyPage::Search { query } => search_path(query)?,
        SpotifyPage::Library => {
            return Err("Your Library is shown by Strata's own Spotify only".to_string())
        }
    };
    Url::parse(&format!("https://{SPOTIFY_HOST}{path}")).map_err(|e| e.to_string())
}

/// `/search/{query}` with the query as ONE path segment, or `/search` (the
/// browse page) for an empty one.
fn search_path(query: &str) -> Result<String, String> {
    let query = query.trim();
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("search query is over {MAX_QUERY_CHARS} characters"));
    }
    // "." and ".." are dot-segments: every URL parser folds them away (even
    // percent-encoded), so no path can search for them. Browse instead.
    if query.is_empty() || query == "." || query == ".." {
        return Ok("/search".to_string());
    }
    Ok(format!("/search/{}", encode_component(query)))
}

/// JavaScript's `encodeURIComponent`: everything but the unreserved marks is
/// percent-encoded as UTF-8, `/ ? # %` included. It is also what Spotify's
/// own search box puts in the URL, so a path built here compares equal to one
/// the page pushed itself.
fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// `/intl-de/album/x` → `/album/x`: Spotify serves some regions localised
/// paths for the same pages.
fn strip_locale(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("/intl-") {
        if let Some(slash) = rest.find('/') {
            let tag = &rest[..slash];
            if !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-') {
                return &rest[slash..];
            }
        }
    }
    path
}

fn is_search(path: &str) -> bool {
    path == "/search" || path.starts_with("/search/")
}

/// `path` as `diag` writes it: a search's query is the user's own words, so
/// a search is only "/search/…".
pub(crate) fn loggable(path: &str) -> &str {
    if strip_locale(path).starts_with("/search/") {
        "/search/…"
    } else {
        path
    }
}

/// `plan` as `diag` writes it.
fn plan_label(plan: &Nav) -> String {
    match plan {
        Nav::Stay => "stay".to_string(),
        Nav::InPage { path, replace } => format!(
            "route in place to {}{}",
            loggable(path),
            if *replace { ", replacing" } else { "" }
        ),
        Nav::Load => "full load".to_string(),
    }
}

/// How to get the view from where it is to `target`.
#[derive(Debug, PartialEq, Eq)]
enum Nav {
    /// Already there — but it is now the page Strata opened, which is where
    /// the panel's back stops.
    Stay,
    /// open.spotify.com is live: move its router in place. `replace` when
    /// going from one search to another: a search is one history entry,
    /// however often it is refined (the page's own search box does the same).
    InPage { path: String, replace: bool },
    /// Nothing live to steer — parked, mid-login, never loaded.
    Load,
}

/// `current`: the path of the web player in the view, as its page reports it
/// (`probe_page`), or `None` when there is no live web player to steer.
fn plan_navigation(current: Option<&str>, target: &Url) -> Nav {
    let Some(current) = current else {
        return Nav::Load;
    };
    let from = strip_locale(current);
    if from == target.path() {
        return Nav::Stay;
    }
    Nav::InPage {
        path: target.path().to_string(),
        replace: is_search(from) && is_search(target.path()),
    }
}

/// The eval for `Nav::InPage`. The path goes in as a JSON string literal —
/// never spliced in raw — and falls back to a plain load of the web player if
/// the injected hook is somehow missing (absolute: a relative URL would
/// resolve against whatever document is there).
fn in_page_script(path: &str, replace: bool) -> String {
    let url = serde_json::Value::from(format!("https://{SPOTIFY_HOST}{path}"));
    let path = serde_json::Value::from(path);
    format!("(window.__strataNavigate||function(){{location.assign({url})}})({path},{replace});")
}

/// The eval for `Nav::Stay`.
const HOME_SCRIPT: &str = "window.__strataHome&&window.__strataHome();";

/// The eval that starts preload `n` in the page: the paths go in as one JSON
/// array literal, never spliced in raw.
fn preload_script(paths: &[String], n: u64) -> String {
    let paths = serde_json::Value::from(paths.to_vec());
    format!("window.__strataPreload&&window.__strataPreload({paths},{n});")
}

/// Asks the document in the view whether it is the web player with the
/// script's hooks in it, and if so for its path, after stopping any preload
/// running in it: nothing then moves the page between this answer and the
/// navigation planned from it. (A path read from the webview's URL instead
/// could be one step behind a preload, and the panel would show the wrong
/// page.) The reported URL can't say whether the hooks are there either:
/// after a failed load (Edge's "can't reach this page") or with a crashed
/// renderer it still names open.spotify.com, and an in-page navigation there
/// goes nowhere. Answers the path as a JSON string, or `null`.
const PAGE_PROBE: &str = r#"(()=>{if(location.host!=="open.spotify.com"||typeof window.__strataNavigate!=="function")return null;if(typeof window.__strataStopPreload==="function")window.__strataStopPreload();return location.pathname;})()"#;

/// A live renderer answers the probe in milliseconds. A preload gives it
/// this long, then leaves a page that hasn't answered alone (see
/// `preload_spotify_view`).
const HOOK_TIMEOUT: Duration = Duration::from_secs(1);

/// What a show gives the page before loading it afresh. A page woken from a
/// suspend (by this show, or by something just before it) first runs what
/// came due while it slept, so its answer can take seconds, and a full load
/// would throw away a page that is about to be fine. Only a dead renderer
/// ever costs the whole wait.
const WAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// What the page probe (`PAGE_PROBE`) found.
#[derive(Debug, PartialEq, Eq)]
enum Probe {
    /// The live web player, at this path.
    Live(String),
    /// A document answered, but it isn't the web player with the hooks.
    Other,
    /// No answer within `HOOK_TIMEOUT`: a busy or dead renderer, or a
    /// document still on its way.
    Silent,
}

async fn probe_page<R: Runtime>(webview: &Webview<R>, timeout: Duration) -> Probe {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // The callback is `Fn`; the sender is used once.
    let tx = Mutex::new(Some(tx));
    let probe = webview.eval_with_callback(PAGE_PROBE, move |result| {
        if let Some(tx) = lock(&tx).take() {
            let _ = tx.send(result);
        }
    });
    if probe.is_err() {
        return Probe::Silent;
    }
    let Ok(Ok(answer)) = tokio::time::timeout(timeout, rx).await else {
        return Probe::Silent;
    };
    match serde_json::from_str::<Option<String>>(&answer) {
        Ok(Some(path)) if path.starts_with('/') => Probe::Live(path),
        _ => Probe::Other,
    }
}

/// Take `target` to the view for `showing`: a parked view loads afresh, no
/// questions asked; one a finished preload left in place is routed from
/// there at once (whether that took is checked once it is on screen:
/// `verify_shown`); anything else is asked where it is first (`probe_page`).
/// Whether the route was planned without asking.
async fn navigate<R: Runtime>(
    webview: &Webview<R>,
    target: &Url,
    showing: &Showing,
) -> Result<bool, String> {
    let started = Instant::now();
    let (current, from) = if showing.parked {
        (None, "parked")
    } else if let Some(path) = &showing.resting {
        (Some(path.clone()), "resting")
    } else {
        match probe_page(webview, WAKE_TIMEOUT).await {
            Probe::Live(path) => (Some(path), "probe"),
            Probe::Other => (None, "probe: not the web player"),
            Probe::Silent => (None, "probe: no answer"),
        }
    };
    let plan = plan_navigation(current.as_deref(), target);
    diag(
        webview.app_handle(),
        format_args!(
            "show {}: {} from {from} in {} ms{}",
            loggable(target.path()),
            plan_label(&plan),
            started.elapsed().as_millis(),
            match showing.slept {
                Some(slept) => format!(", woken after {} s asleep", slept.as_secs()),
                None => String::new(),
            }
        ),
    );
    let unasked = showing.resting.is_some() && !showing.parked;
    match plan {
        Nav::Stay => webview.eval(HOME_SCRIPT).map_err(|e| e.to_string())?,
        Nav::InPage { path, replace } => webview
            .eval(in_page_script(&path, replace))
            .map_err(|e| e.to_string())?,
        Nav::Load => load(webview, target, &mut view_state())?,
    }
    Ok(unasked)
}

/// A show routed without asking the page (`navigate`): now that it is on
/// screen, ask, giving a just-woken page its time. A page that answers
/// isn't touched. One that never answers (a crashed or discarded renderer),
/// or that answers from open.spotify.com without the web player in it (an
/// error page keeps the URL it failed on), loads `target` afresh, unless the
/// panel has closed or moved on since. Anywhere else (the login pages, which
/// the user can reach from the page within the wait) is the user's.
fn verify_shown(app: &AppHandle, generation: u64, target: Url) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(webview) = app.get_webview(LABEL) else {
            return;
        };
        let started = Instant::now();
        let probe = probe_page(&webview, WAKE_TIMEOUT).await;
        diag(
            &app,
            format_args!(
                "shown page answered {probe:?} in {} ms",
                started.elapsed().as_millis()
            ),
        );
        let dead = match probe {
            Probe::Live(_) => false,
            Probe::Silent => true,
            Probe::Other => webview
                .url()
                .is_ok_and(|url| url.host_str() == Some(SPOTIFY_HOST)),
        };
        if !dead {
            return;
        }
        let mut view = view_state();
        if view.shown && view.idle_since(generation) {
            diag(
                &app,
                "the shown page isn't the web player: loading it afresh",
            );
            let _ = load(&webview, &target, &mut view);
        }
    });
}

/// A full navigation to `target`: whatever was parked there is gone.
fn load<R: Runtime>(
    webview: &Webview<R>,
    target: &Url,
    view: &mut ViewState,
) -> Result<(), String> {
    webview
        .navigate(target.clone())
        .map_err(|e| e.to_string())?;
    view.parked = false;
    view.expect_load = true;
    Ok(())
}

/// A play request from the page — its play buttons, rows and cards are
/// blocked in-page and re-sent here, so playback starts on the desktop client
/// and never on Spotify's web-player device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum SpotifyViewPlay {
    /// `context` is `spotify:(album|playlist|artist):<id>`; `track` (album
    /// and playlist only) is where to start; `shuffle` never comes with one.
    Context {
        context: String,
        track: Option<String>,
        shuffle: bool,
    },
    /// One `spotify:(track|episode):<id>` played outside a page context (a
    /// search result, an artist's Popular row, a card, a track page).
    Track { track: String },
    /// Liked Songs, starting at `track`, or shuffled (never both).
    Liked {
        track: Option<String>,
        shuffle: bool,
    },
    /// Pause/resume whatever is playing.
    Toggle,
}

/// Everything the page can ask for.
#[derive(Debug, PartialEq, Eq)]
enum Signal {
    Close,
    /// Strata's own back/forward (the overlay history): the mouse's
    /// back/forward buttons or Alt+←/→ inside the page, back only once the
    /// page has nothing of its own to go back to.
    Back,
    Forward,
    /// Ctrl+K inside the page.
    Search,
    /// What the page's search box has searched for (trimmed, at most
    /// `MAX_QUERY_CHARS`), so Strata's history can bring the search back.
    Query(String),
    Play(SpotifyViewPlay),
    /// Preload number `n` has its pages in (`preload_spotify_view`).
    Preloaded(u64),
}

/// Reserved host the injected script navigates to in order to talk back to
/// Strata. The page has no IPC, so a denied navigation to a host that can't
/// exist is the channel — see `spotify_view.js`.
const SIGNAL_HOST: &str = "strata.invalid";

/// Far more than any signal needs (two percent-encoded URIs, or a query of
/// at most `MAX_QUERY_CHARS`), and nothing silly.
const MAX_SIGNAL_LEN: usize = 4096;
const CONTEXT_KINDS: &[&str] = &["album", "playlist", "artist"];
const TRACK_KINDS: &[&str] = &["track", "episode"];

/// Read a `strata.invalid` navigation. Formats (values percent-encoded):
///
/// - `/close` — ESC inside the page
/// - `/back`, `/forward` — Strata's own history
/// - `/search` — Ctrl+K
/// - `/query?q=<text>` — the search box searched for `<text>`
/// - `/toggle` — pause/resume
/// - `/play?context=<uri>[&track=<uri>][&shuffle=1]`
/// - `/play?track=<uri>`
/// - `/play?liked=1[&track=<uri>|&shuffle=1]`
/// - `/preloaded?n=<number>` — a preload's pages are in
///
/// Strict on purpose: an unknown or repeated parameter, a stray fragment, a
/// URI of the wrong kind, a malformed id or an over-long query makes the
/// whole signal `None`.
fn parse_signal(url: &Url) -> Option<Signal> {
    if url.scheme() != "https"
        || url.host_str() != Some(SIGNAL_HOST)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > MAX_SIGNAL_LEN
    {
        return None;
    }
    let bare = url.query().is_none();
    match url.path() {
        "/close" if bare => Some(Signal::Close),
        "/back" if bare => Some(Signal::Back),
        "/forward" if bare => Some(Signal::Forward),
        "/search" if bare => Some(Signal::Search),
        "/toggle" if bare => Some(Signal::Play(SpotifyViewPlay::Toggle)),
        "/query" => parse_query(url).map(Signal::Query),
        "/play" => parse_play(url).map(Signal::Play),
        "/preloaded" => parse_preloaded(url).map(Signal::Preloaded),
        _ => None,
    }
}

/// `/preloaded?n=<number>`: exactly one `n`, decimal digits that fit a u64.
fn parse_preloaded(url: &Url) -> Option<u64> {
    let mut pairs = url.query_pairs();
    let (key, value) = pairs.next()?;
    if key != "n" || pairs.next().is_some() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

/// `/query?q=<text>`: exactly one `q`, trimmed, within the search cap.
fn parse_query(url: &Url) -> Option<String> {
    let mut pairs = url.query_pairs();
    let (key, value) = pairs.next()?;
    if key != "q" || pairs.next().is_some() {
        return None;
    }
    let query = value.trim();
    (query.chars().count() <= MAX_QUERY_CHARS).then(|| query.to_string())
}

fn parse_play(url: &Url) -> Option<SpotifyViewPlay> {
    let (mut context, mut track, mut shuffle, mut liked) = (None, None, None, None);
    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "context" => &mut context,
            "track" => &mut track,
            "shuffle" => &mut shuffle,
            "liked" => &mut liked,
            _ => return None,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    // A present-but-invalid track is malformed, not "no track".
    let track = match track {
        Some(t) if uri_kind(&t, TRACK_KINDS).is_some() => Some(t),
        Some(_) => return None,
        None => None,
    };
    match (context, liked) {
        (Some(context), None) => {
            let kind = uri_kind(&context, CONTEXT_KINDS)?;
            let shuffle = match shuffle.as_deref() {
                None => false,
                Some("1") => true,
                Some(_) => return None,
            };
            // Only an album or playlist has a position to start at, and a
            // shuffled start has none.
            if track.is_some() && (kind == "artist" || shuffle) {
                return None;
            }
            Some(SpotifyViewPlay::Context {
                context,
                track,
                shuffle,
            })
        }
        (None, Some(liked)) => {
            let shuffle = match shuffle.as_deref() {
                None => false,
                Some("1") => true,
                Some(_) => return None,
            };
            // A shuffled start has no position to start at.
            if liked != "1" || (shuffle && track.is_some()) {
                return None;
            }
            Some(SpotifyViewPlay::Liked { track, shuffle })
        }
        (None, None) if shuffle.is_none() => track.map(|track| SpotifyViewPlay::Track { track }),
        _ => None,
    }
}

/// `spotify:<kind>:<id>` with `kind` one of `kinds` → that kind.
fn uri_kind<'a>(uri: &'a str, kinds: &[&str]) -> Option<&'a str> {
    let mut parts = uri.split(':');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("spotify"), Some(kind), Some(id), None) if kinds.contains(&kind) && is_id(id) => {
            Some(kind)
        }
        _ => None,
    }
}

/// A double-click is two clicks and a dblclick; a jittery key can repeat. An
/// identical play request this soon after the last one is the same request.
const REPEAT_WINDOW: Duration = Duration::from_millis(300);

/// The last play request emitted, and when.
static LAST_PLAY: Mutex<Option<(SpotifyViewPlay, Instant)>> = Mutex::new(None);

/// Nothing these module locks guard can be left half-written, so a poisoned
/// one still holds a usable value.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether `play` repeats the last emitted request within `REPEAT_WINDOW`;
/// if not, it becomes the last emitted one.
fn is_repeat(
    last: &Mutex<Option<(SpotifyViewPlay, Instant)>>,
    play: &SpotifyViewPlay,
    now: Instant,
) -> bool {
    let mut last = lock(last);
    if let Some((previous, at)) = last.as_ref() {
        if previous == play && now.saturating_duration_since(*at) < REPEAT_WINDOW {
            return true;
        }
    }
    *last = Some((play.clone(), now));
    false
}

/// Spotify's login cookies, which it issues with no expiry at all.
const LOGIN_COOKIES: &[&str] = &["sp_dc", "sp_key"];

/// How long a re-issued login cookie lasts. Matches what Spotify itself uses
/// for the cookies it does make persistent (`sp_t` is a year).
const LOGIN_COOKIE_DAYS: u64 = 365;

/// Make the embedded page's login survive a restart.
///
/// `sp_dc` and `sp_key` arrive as *session* cookies — captured live from the
/// login response: `Version=1; Domain=spotify.com; Path=/; Secure; HttpOnly;
/// SameSite=None`, no Expires, no Max-Age. WebView2 therefore drops them when
/// the app exits, and the panel is signed out again on the next launch (which
/// is why the play counts kept vanishing). A desktop browser hides this by
/// restoring session cookies between runs; an embedded webview has no such
/// mechanism, and Chromium's `--persist-session-cookies` switch is ignored by
/// WebView2 — both measured, see this branch's history.
///
/// So the cookie gets an expiry stamped onto it. Only the expiry changes; the
/// value is never rebuilt, which matters: Tauri's `set_cookie` goes through
/// WebView2's `CreateCookie`, and a domain of `spotify.com` (the cookie crate
/// strips the leading dot on read) produces a *host-only* duplicate while the
/// real `.spotify.com` cookie stays session-scoped. Verified against the live
/// cookie store — two `sp_dc` entries, the wrong one persistent. Mutating the
/// cookie object WebView2 handed us keeps its identity intact.
#[cfg(windows)]
fn persist_login_cookies<R: Runtime>(webview: &Webview<R>) {
    use std::time::{SystemTime, UNIX_EPOCH};
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use webview2_com::{take_pwstr, GetCookiesCompletedHandler};
    use windows::core::{Interface, BOOL, HSTRING, PCWSTR, PWSTR};

    let expires = match (SystemTime::now() + Duration::from_secs(LOGIN_COOKIE_DAYS * 86_400))
        .duration_since(UNIX_EPOCH)
    {
        Ok(d) => d.as_secs_f64(),
        Err(_) => return,
    };

    let app = webview.app_handle().clone();
    let _ = webview.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        let Ok(core) = core.cast::<ICoreWebView2_2>() else {
            return;
        };
        let Ok(manager) = core.CookieManager() else {
            return;
        };
        let store = manager.clone();
        let handler = GetCookiesCompletedHandler::create(Box::new(move |hr, list| {
            hr?;
            let list = match list {
                Some(list) => list,
                None => return Ok(()),
            };
            let mut count = 0u32;
            list.Count(&mut count)?;
            // What `diag` gets: each login cookie found, and what was done.
            let mut found = Vec::new();
            for index in 0..count {
                let cookie = list.GetValueAtIndex(index)?;
                let mut raw_name = PWSTR::null();
                cookie.Name(&mut raw_name)?;
                let name = take_pwstr(raw_name);
                if !LOGIN_COOKIES.contains(&name.as_str()) {
                    continue;
                }
                let mut is_session = BOOL::from(false);
                cookie.IsSession(&mut is_session)?;
                if !is_session.as_bool() {
                    found.push(format!("{name} kept"));
                    continue; // already persistent — ours from an earlier run
                }
                cookie.SetExpires(expires)?;
                store.AddOrUpdateCookie(&cookie)?;
                found.push(format!(
                    "{name} was a session cookie, now kept {LOGIN_COOKIE_DAYS} days"
                ));
            }
            if found.is_empty() {
                diag(&app, "login cookies: none (signed out)");
            } else {
                diag(&app, format_args!("login cookies: {}", found.join(", ")));
            }
            Ok(())
        }));
        let uri = HSTRING::from("https://open.spotify.com");
        let _ = manager.GetCookies(PCWSTR::from_raw(uri.as_ptr()), &handler);
    });
}

#[cfg(not(windows))]
fn persist_login_cookies<R: Runtime>(_webview: &Webview<R>) {}

/// Suspend the hidden view (WebView2 `TrySuspend`): the page's script and
/// timers stop, so a page kept behind a closed panel can neither poll Spotify
/// nor fall into a retry loop against it (see `hide_spotify_view`). WebView2
/// may decline (its sleeping-tab rules), and a page left running hidden is
/// exactly what this exists to prevent, so a declined or failed suspend
/// closes the view instead, unless something has wanted it since
/// `generation`. The view wakes when it is shown again, navigated, or
/// `resume`d.
#[cfg(windows)]
fn suspend<R: Runtime>(app: &AppHandle, webview: &Webview<R>, generation: u64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows::core::Interface;

    // The completion runs on the main thread: the close hops off it.
    let fallback = move |app: AppHandle| {
        tauri::async_runtime::spawn(async move { close_if_idle(&app, generation) });
    };
    let app = app.clone();
    let _ = webview.with_webview(move |platform| unsafe {
        let core = platform
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_3>());
        let core = match core {
            Ok(core) => core,
            Err(e) => {
                diag(&app, format_args!("can't suspend ({e}): closing the view"));
                return fallback(app);
            }
        };
        let done = app.clone();
        let handler = TrySuspendCompletedHandler::create(Box::new(move |result, suspended| {
            match result {
                Ok(()) if suspended => diag(&done, "suspended"),
                Ok(()) => {
                    diag(&done, "declined to suspend: closing the view");
                    fallback(done);
                }
                Err(e) => {
                    diag(
                        &done,
                        format_args!("suspend failed ({e}): closing the view"),
                    );
                    fallback(done);
                }
            }
            Ok(())
        }));
        if let Err(e) = core.TrySuspend(&handler) {
            diag(&app, format_args!("suspend failed ({e}): closing the view"));
            fallback(app);
        }
    });
}

#[cfg(not(windows))]
fn suspend<R: Runtime>(_app: &AppHandle, _webview: &Webview<R>, _generation: u64) {}

/// Close the view if nothing has wanted it since `generation`: it gives back
/// its renderer and GPU memory, and the next preload or show creates it
/// afresh (the login survives in the shared profile's cookies).
fn close_if_idle(app: &AppHandle, generation: u64) {
    let mut view = view_state();
    if view.shown || !view.idle_since(generation) {
        return;
    }
    if let Some(webview) = app.get_webview(LABEL) {
        view.preload = None;
        view.asleep_since = None;
        let _ = webview.close();
        diag(app, "closed the view");
    }
}

/// Put the view to sleep (`suspend`), noting since when: an earlier sleep
/// stands, so a backstop re-suspending a sleeping view doesn't make it look
/// freshly asleep. Under the view state's lock, which the caller holds.
fn sleep_view(app: &AppHandle, webview: &Webview, view: &mut ViewState, generation: u64) {
    view.asleep_since.get_or_insert_with(Instant::now);
    suspend(app, webview, generation);
}

/// Make the login cookies last (`persist_login_cookies`), off this thread.
/// Done as the page stops being used, well before it is suspended: it may
/// have been reissued them as session cookies while it ran, and a
/// long-lived view sees few page loads, where they were otherwise kept.
fn keep_login(webview: &Webview) {
    let webview = webview.clone();
    tauri::async_runtime::spawn_blocking(move || persist_login_cookies(&webview));
}

/// After `delay`, put the hidden view to rest (`suspend`) unless something
/// has wanted it since `generation`. Every way the view can be left hidden
/// schedules one: a hide, and every preload request, whose own suspend may
/// never come (a document that never answers, a page reloaded mid-way).
fn rest_after(app: &AppHandle, generation: u64, delay: Duration) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        let mut view = view_state();
        if view.shown || !view.idle_since(generation) {
            return; // in use since: whatever wanted it rests it in turn
        }
        if let Some(webview) = app.get_webview(LABEL) {
            sleep_view(&app, &webview, &mut view, generation);
        }
    });
}

/// Wake a suspended view (a no-op on one that isn't), before anything asks
/// its page a question: a suspended page runs no script, so the hook probe
/// would time out and force a full load. Queued on the event loop like every
/// webview call, so it lands before the probe's eval.
#[cfg(windows)]
fn resume<R: Runtime>(webview: &Webview<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows::core::Interface;

    let _ = webview.with_webview(|platform| unsafe {
        if let Ok(core) = platform
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_3>())
        {
            let _ = core.Resume();
        }
    });
}

#[cfg(not(windows))]
fn resume<R: Runtime>(_webview: &Webview<R>) {}

/// The only origins the embedded page may navigate to: https, default port,
/// exact host. Everything the login flow touches, observed 2026-09-09 by
/// following `accounts.spotify.com/login`'s entry points headless: password
/// login stays on `accounts.spotify.com`; sign-up hops `spotify.com` →
/// `www.spotify.com`; the identity providers Spotify federates to land on
/// `accounts.google.com`, `www.facebook.com` and `appleid.apple.com`. Without
/// those a "Continue with Google/Apple/Facebook" account can never reach a
/// signed-in state — and signed out means no play counts, which is the whole
/// reason the real page is embedded. `challenge.spotify.com` is Spotify's
/// captcha host (not seen in an unchallenged flow). The post-login hop back
/// to `open.spotify.com` could not be observed without credentials.
const INTERNAL_HOSTS: &[&str] = &[
    "open.spotify.com",
    "accounts.spotify.com",
    "challenge.spotify.com",
    "www.spotify.com",
    "spotify.com",
    "accounts.google.com",
    "appleid.apple.com",
    "www.facebook.com",
    "m.facebook.com",
    "facebook.com",
];

fn is_internal(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url
            .host_str()
            .is_some_and(|host| INTERNAL_HOSTS.contains(&host))
}

/// Where a hidden view is parked — see `hide_spotify_view`.
const PARK_URL: &str = "about:blank";

/// Armed by `park` right before it navigates to `PARK_URL`, consumed by
/// `allow_navigation` for exactly one `about:blank`. Wry routes programmatic
/// navigations through the same callback as page-initiated ones and cancels
/// a denied one, so without this the allowlist would veto the park and the
/// Spotify page would stay live behind the closed panel.
static PARKING: AtomicBool = AtomicBool::new(false);

fn is_parking(url: &Url, parking: &AtomicBool) -> bool {
    url.as_str() == PARK_URL && parking.swap(false, Ordering::AcqRel)
}

/// Navigate the (hidden) view to `about:blank`, unless it is there already —
/// a no-op navigation might never reach `allow_navigation` and would leave
/// `PARKING` armed for a later, page-initiated one. Ends any preload. The
/// caller holds `CREATE`, so no show or preload moves the view meanwhile.
/// The URL is read before the view state is locked: reading it waits on the
/// main thread, which takes that lock itself when a page finishes loading.
fn park<R: Runtime>(webview: &Webview<R>) {
    let at_blank = webview.url().is_ok_and(|url| url.as_str() == PARK_URL);
    let mut view = view_state();
    view.parked = true;
    view.shown = false;
    view.preload = None;
    resume(webview);
    if at_blank {
        return;
    }
    let Ok(blank) = PARK_URL.parse() else {
        return;
    };
    PARKING.store(true, Ordering::Release);
    if webview.navigate(blank).is_err() {
        PARKING.store(false, Ordering::Release);
    }
}

/// How long a minimized window keeps the view before it is closed
/// (`release_spotify_view`): a quick minimize and restore keeps the
/// preloaded page.
const PARK_GRACE: Duration = Duration::from_secs(60);

/// How long a hidden view keeps running before it is suspended: long enough
/// for whatever the user did last in the page (a like, a follow) to finish
/// sending.
const SUSPEND_DELAY: Duration = Duration::from_secs(2);

/// The latest a preload request's view is put to rest if the preload never
/// reports back: past the longest a preload can take (`PRELOAD_BOOT`, then
/// the page's own waits in spotify_view.js: 20 s for the shell, 15 s a page).
const PRELOAD_BACKSTOP: Duration = Duration::from_secs(90);

/// Most pages one preload visits (an artist and an album, in practice).
const MAX_PRELOAD_PAGES: usize = 3;

/// A preload that hasn't reported back by now is started again when it is
/// next asked for. (One takes a few seconds; a slow cold start, longer.)
const PRELOAD_RETRY: Duration = Duration::from_secs(30);

/// How long a preload waits for a loading view's document to answer the
/// hook probe, polling every `PRELOAD_POLL`.
const PRELOAD_BOOT: Duration = Duration::from_secs(20);
const PRELOAD_POLL: Duration = Duration::from_millis(250);

/// A preload the view is running or has finished (`preload_spotify_view`).
#[derive(Debug)]
struct Preload {
    /// Its number, which the page reports back when its pages are in.
    n: u64,
    /// The pages, in visiting order; the view rests on the last.
    paths: Vec<String>,
    started: Instant,
    done: bool,
}

/// Show/park/preload bookkeeping. One lock, held across anything scheduled
/// for an unwanted view (a suspend, a close, a park) from its check to the
/// act, and across a show's or preload's bump: a scheduled act either runs
/// entirely before (and the show then sees `parked` and loads the page
/// afresh) or sees the bump and stands down. Never held across an `.await`.
struct ViewState {
    /// Bumped whenever the view is wanted: by every show and every preload
    /// request. A suspend or close scheduled earlier stands down.
    generation: u64,
    /// Parked since the last full navigation — the URL can't be trusted to
    /// say so while the blank page is still loading.
    parked: bool,
    /// Shown (between a show and the next hide): a page that finishes
    /// loading now takes the keyboard (`focus_view`), and no preload may
    /// move it.
    shown: bool,
    /// Numbers preloads.
    preloads: u64,
    /// The preload the page is on. Cleared when a show hands the view to the
    /// user (who may browse anywhere) and when the view is closed or parked.
    preload: Option<Preload>,
    /// Asked to suspend, at this time, and not woken since.
    asleep_since: Option<Instant>,
    /// This side started a full navigation (`load`, a new view) that hasn't
    /// started loading yet: a load that starts otherwise is the page's own
    /// (a reload), or the user's (the login flow).
    expect_load: bool,
    /// A page load started and hasn't finished. A "finished" with none
    /// started is no load at all: WebView2 also completes the denied
    /// navigations the page signals with (`parse_signal`).
    page_loading: bool,
}

/// What a show starts from (`ViewState::begin_show`).
struct Showing {
    /// Its bump of `ViewState::generation`.
    generation: u64,
    /// The view was parked: load the page afresh.
    parked: bool,
    /// Where a finished preload left the page. Nothing can have moved it
    /// since (it has been suspended, or idle, ever after), so a show plans
    /// from this without asking the page.
    resting: Option<String>,
    /// The view was suspended, this long: its page may take a while to
    /// answer.
    slept: Option<Duration>,
}

impl ViewState {
    /// A show: anything scheduled for the hidden view stands down, and so
    /// does a preload under way.
    fn begin_show(&mut self) -> Showing {
        self.generation += 1;
        self.shown = true;
        let resting = self
            .preload
            .take()
            .filter(|p| p.done)
            .and_then(|p| p.paths.last().cloned());
        let slept = self.asleep_since.take().map(|at| at.elapsed());
        Showing {
            generation: self.generation,
            parked: self.parked,
            resting,
            slept,
        }
    }

    /// Whether something scheduled at `generation` may still run: nothing
    /// showed the view or asked for a preload since.
    fn idle_since(&self, generation: u64) -> bool {
        self.generation == generation
    }

    /// A request to preload `paths`, at `now`. The view is wanted either
    /// way; the preload's number, or `None` when there is nothing to do —
    /// the view is shown (it is the user's), or it already rests on these
    /// pages or is on its way there.
    fn begin_preload(&mut self, paths: &[String], now: Instant) -> Option<u64> {
        if self.shown {
            return None;
        }
        self.generation += 1;
        if let Some(p) = &self.preload {
            if p.paths == paths
                && (p.done || now.saturating_duration_since(p.started) < PRELOAD_RETRY)
            {
                return None;
            }
        }
        self.preloads += 1;
        self.asleep_since = None;
        self.preload = Some(Preload {
            n: self.preloads,
            paths: paths.to_vec(),
            started: now,
            done: false,
        });
        Some(self.preloads)
    }

    /// Whether preload `n` is still the one under way.
    fn preloading(&self, n: u64) -> bool {
        !self.shown && self.preload.as_ref().is_some_and(|p| p.n == n && !p.done)
    }

    /// Preload `n` reports its pages in. Whether it was still the one under
    /// way, so the view may now be suspended.
    fn finish_preload(&mut self, n: u64) -> bool {
        if !self.preloading(n) {
            return false;
        }
        if let Some(p) = &mut self.preload {
            p.done = true;
        }
        true
    }
}

static VIEW: Mutex<ViewState> = Mutex::new(ViewState {
    generation: 0,
    parked: false,
    shown: false,
    preloads: 0,
    preload: None,
    asleep_since: None,
    expect_load: false,
    page_loading: false,
});

/// Held while the view is looked up and, if missing, created — by a show
/// and by a preload — so the two never both create it.
static CREATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn view_state() -> MutexGuard<'static, ViewState> {
    lock(&VIEW)
}

/// The panel is all page — no header to type in — so the shown page takes
/// the keyboard: the search box can be typed into straight after Ctrl+K, and
/// keys scroll the page. Only while Strata is the foreground app (see
/// `focus_main`); a show always follows something the user just did in it.
fn focus_view(webview: &Webview) {
    if is_foreground(webview.app_handle()) {
        let _ = webview.set_focus();
    }
}

/// Give the keyboard back to the main webview once the view is hidden.
/// Hiding doesn't move focus, so after the panel closes from inside the page
/// (ESC there, a play there) keys would keep going to the hidden page — and
/// the app's own shortcuts would be dead until the user clicked.
///
/// Webview `set_focus` is WebView2's `MoveFocus` on the main controller (wry
/// `focus()`), which moves keyboard focus within our own window. What it does
/// to a window in the background isn't documented — Win32 `SetFocus`
/// activates the window it focuses — so it only runs while Strata is the
/// foreground app, which it is whenever the user just closed the panel from
/// inside it.
fn focus_main(app: &AppHandle) {
    if !is_foreground(app) {
        return;
    }
    if let Some(main) = app.get_webview("main") {
        let _ = main.set_focus();
    }
}

#[cfg(windows)]
fn is_foreground(app: &AppHandle) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let Some(hwnd) = app.get_window("main").and_then(|w| w.hwnd().ok()) else {
        return false;
    };
    // SAFETY: no arguments; returns a window handle (possibly null) by value.
    unsafe { GetForegroundWindow() == hwnd }
}

#[cfg(not(windows))]
fn is_foreground(app: &AppHandle) -> bool {
    app.get_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false)
}

/// Keeps the embedded page inside Spotify (plus its login providers). Anything
/// else — a linked merch store, a social profile — belongs in the user's real
/// browser, not in a chrome-less panel with no address bar or back button.
fn allow_navigation(app: &AppHandle, url: &Url) -> bool {
    if url.host_str() == Some(SIGNAL_HOST) {
        // The page asking Strata to do something. The URL is the message; the
        // navigation itself is always denied.
        match parse_signal(url) {
            Some(Signal::Close) => {
                let _ = app.emit_to("main", "spotify-view://close", ());
            }
            Some(Signal::Back) => {
                let _ = app.emit_to("main", "spotify-view://back", ());
            }
            Some(Signal::Forward) => {
                let _ = app.emit_to("main", "spotify-view://forward", ());
            }
            Some(Signal::Search) => {
                let _ = app.emit_to("main", "spotify-view://search", ());
            }
            Some(Signal::Query(query)) => {
                let _ = app.emit_to("main", "spotify-view://query", query);
            }
            Some(Signal::Play(play)) => {
                if !is_repeat(&LAST_PLAY, &play, Instant::now()) {
                    let _ = app.emit_to("main", "spotify-view://play", play);
                }
            }
            Some(Signal::Preloaded(n)) => {
                // Off the navigation handler: the suspend is a webview call.
                let app = app.clone();
                tauri::async_runtime::spawn(async move { preloaded(&app, n) });
            }
            None => eprintln!("[strata] dropped a malformed signal from the Spotify view"),
        }
        return false;
    }
    if is_parking(url, &PARKING) || is_internal(url) {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") {
        let _ = webbrowser::open(url.as_str());
    }
    false
}

/// Show `page` at `rect`, creating the child webview on first use and
/// navigating it afterwards (in place when the page is live — at once, when
/// a preload left it there). The webview outlives the panel: hidden, it is
/// suspended, and closed only once the window is minimized
/// (`hide_spotify_view`, `release_spotify_view`).
#[tauri::command]
pub async fn show_spotify_view(
    app: AppHandle,
    page: SpotifyPage,
    rect: ViewRect,
) -> Result<(), String> {
    // Strata's own desktop client shows the page when it can
    // (desktop_view.rs); this web view is the fallback (not for the library,
    // which it can't show: the frontend then shows its own).
    #[cfg(windows)]
    {
        let target = desktop_target(&page)?;
        let started = Instant::now();
        match crate::desktop_view::show(&app, &target, rect).await {
            Ok(true) => {
                diag(
                    &app,
                    format_args!(
                        "show {}: routed on the desktop client in {} ms",
                        loggable(&target),
                        started.elapsed().as_millis()
                    ),
                );
                return Ok(());
            }
            Ok(false) => {}
            Err(e) => diag(
                &app,
                format_args!("desktop show failed ({e}): the web view"),
            ),
        }
    }
    let url = page_url(&page)?;
    // Wanted: anything scheduled for the hidden view is off, a preload under
    // way stands down, and a park that already ran is noted.
    let showing = view_state().begin_show();
    let _creating = CREATE.lock().await;

    if let Some(webview) = app.get_webview(LABEL) {
        resume(&webview);
        let unasked = navigate(&webview, &url, &showing).await?;
        webview.set_bounds(rect.into()).map_err(|e| e.to_string())?;
        webview.show().map_err(|e| e.to_string())?;
        focus_view(&webview);
        if unasked {
            verify_shown(&app, showing.generation, url);
        }
        return Ok(());
    }

    view_state().expect_load = true;
    create_view(&app, url, rect, is_foreground(&app))?;
    view_state().parked = false;
    Ok(())
}

/// Create the child webview at `rect`, loading `url`. `focus`: it takes the
/// keyboard (a show while Strata is the foreground app).
fn create_view(app: &AppHandle, url: Url, rect: ViewRect, focus: bool) -> Result<Webview, String> {
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window is gone".to_string())?;

    let nav_app = app.clone();
    let popup_app = app.clone();
    let mut builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url))
        .initialization_script(INIT_SCRIPT)
        .background_color(SURFACE)
        .on_navigation(move |url| allow_navigation(&nav_app, url))
        // target="_blank" and window.open() take a different path than
        // navigation: with no handler WebView2 spawns a bare popup OS window —
        // uncropped, unscripted, and invisible to Tauri. Route them like any
        // other link instead.
        .on_new_window(move |url, _features| {
            if is_internal(&url) {
                if let Some(webview) = popup_app.get_webview(LABEL) {
                    let _ = webview.navigate(url);
                }
            } else if matches!(url.scheme(), "http" | "https") {
                let _ = webbrowser::open(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .zoom_hotkeys_enabled(false)
        // A new webview takes the keyboard (as every show does), but not
        // from another app, and not for a preload. (Its page's load does it
        // again, below: the focus given here, before any page exists, was
        // seen not to stick.)
        .focused(focus)
        // Every page load is a chance the login cookies were just (re)issued.
        // The cookie API deadlocks when called from an event handler on
        // Windows (Tauri documents this, and it hung the app once), so the
        // work hops off the UI thread.
        .on_page_load(|webview, payload| {
            let mut view = view_state();
            let place = format!(
                "{}{}",
                payload.url().host_str().unwrap_or(""),
                loggable(payload.url().path())
            );
            match payload.event() {
                PageLoadEvent::Started => {
                    view.page_loading = true;
                    let ours = std::mem::take(&mut view.expect_load);
                    let whose = match (view.shown, ours) {
                        (_, true) => "",
                        (true, false) => " (while shown: a reload by the page, or the user's)",
                        (false, false) => " (while hidden: a reload by the page)",
                    };
                    diag(
                        webview.app_handle(),
                        format_args!("page load started: {place}{whose}"),
                    );
                }
                PageLoadEvent::Finished => {
                    if !std::mem::take(&mut view.page_loading) {
                        return; // a signal the page sent, not a load
                    }
                    diag(
                        webview.app_handle(),
                        format_args!("page load finished: {place}"),
                    );
                }
            }
            drop(view);
            if matches!(payload.event(), PageLoadEvent::Finished) {
                // A full load while shown — the view's first page, a parked
                // view coming back, the login pages — takes the keyboard,
                // like any show. Off the event handler, like the cookies.
                if view_state().shown {
                    let target = webview.clone();
                    tauri::async_runtime::spawn(async move { focus_view(&target) });
                }
                tauri::async_runtime::spawn_blocking(move || persist_login_cookies(&webview));
            }
        });
    // Mirror the main window's browser args — see the module note.
    if let Some(args) = app
        .config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.clone())
    {
        builder = builder.additional_browser_args(&args);
    }

    // `add_child` queues the build onto the event loop and blocks until it
    // returns, so it must not run on the main thread — an async command's
    // worker thread is exactly right.
    window
        .add_child(
            builder,
            LogicalPosition::new(rect.x, rect.y),
            LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)),
        )
        .map_err(|e| e.to_string())
}

/// Follow the panel: called on resize and on any layout change of the frame.
#[tauri::command]
pub async fn set_spotify_view_bounds(app: AppHandle, rect: ViewRect) -> Result<(), String> {
    #[cfg(windows)]
    if crate::desktop_view::is_shown() {
        crate::desktop_view::set_bounds(&app, rect).await;
        return Ok(());
    }
    if let Some(webview) = app.get_webview(LABEL) {
        webview.set_bounds(rect.into()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Hide the view now, and suspend it after `SUSPEND_DELAY` unless something
/// wants it first.
///
/// Hiding alone leaves Spotify's player running: it keeps polling, and when
/// one of its calls starts failing it retries in a tight loop — dozens of
/// requests a minute, forever, behind a closed panel. That is both rude and
/// self-harming; Spotify rate-limits `clienttoken.spotify.com` per client, and
/// a background retry storm keeps the app permanently throttled (measured
/// 2026-07: 403 on every call while the storm ran, 200 within two minutes of
/// parking). Suspended, the page runs nothing at all.
///
/// Kept, not closed: the next page then opens in place, and a preload can
/// leave it on the page the user is likeliest to open. That costs the GPU
/// memory a closed view gave back (about 55 MB, measured 2026-10-25) for as
/// long as the window is on screen; `release_spotify_view` closes it once
/// the window is minimized.
#[tauri::command]
pub async fn hide_spotify_view(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    if crate::desktop_view::is_shown() {
        crate::desktop_view::hide().await;
        focus_main(&app);
        diag(&app, "hidden (desktop client)");
    }
    // Not shown any more even when there is no view (a show whose creation
    // failed): a stuck `shown` would refuse every preload.
    let generation = {
        let mut view = view_state();
        view.shown = false;
        view.generation
    };
    let Some(webview) = app.get_webview(LABEL) else {
        return Ok(());
    };
    webview.hide().map_err(|e| e.to_string())?;
    focus_main(&app);
    diag(&app, "hidden");
    keep_login(&webview);
    rest_after(&app, generation, SUSPEND_DELAY);
    Ok(())
}

/// The pointer rests on (or presses) something that opens `page`, the panel
/// closed: route Strata's own desktop client there now, out of sight, so the
/// page has drawn, or nearly, by the click (desktop_view.rs). The web view
/// isn't warmed: its page changes are page loads, too heavy for a hover.
#[tauri::command]
pub async fn warm_spotify_view(
    app: AppHandle,
    page: SpotifyPage,
    rect: ViewRect,
) -> Result<(), String> {
    #[cfg(windows)]
    crate::desktop_view::preload(&app, &[desktop_target(&page)?], rect).await;
    #[cfg(not(windows))]
    let _ = (app, page, rect);
    Ok(())
}

/// The window was minimized or hidden: close the view after `PARK_GRACE`
/// unless something wants it first. A closed view gives back its GPU memory
/// and renderer; the next preload or show creates it afresh, and the login
/// survives in the shared profile's cookies. A shown view (the panel open)
/// is left alone.
#[tauri::command]
pub async fn release_spotify_view(app: AppHandle) -> Result<(), String> {
    let generation = {
        let view = view_state();
        if view.shown {
            return Ok(());
        }
        view.generation
    };
    diag(
        &app,
        format_args!(
            "window minimized or hidden: closing the view in {} s unless wanted",
            PARK_GRACE.as_secs()
        ),
    );
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(PARK_GRACE).await;
        close_if_idle(&app, generation);
    });
    Ok(())
}

/// Preload `pages` (artist, album or playlist pages; at most
/// `MAX_PRELOAD_PAGES`) in the hidden view at `rect`, the panel's slot: the
/// page visits each in place and rests on the last, then reports back and is
/// suspended (`preloaded`). Nothing happens while the view is shown, or when
/// it already rests on these pages. A view that doesn't exist yet is created
/// hidden; one with no live web player in it loads the first page.
///
/// Every step that moves the view first checks, under the view state's lock,
/// that this preload is still the one under way: a show that comes later
/// sends its own navigation after the preload's, which ends it in-page. And
/// whatever becomes of it, the view is put to rest by `PRELOAD_BACKSTOP`.
#[tauri::command]
pub async fn preload_spotify_view(
    app: AppHandle,
    pages: Vec<SpotifyPage>,
    rect: ViewRect,
) -> Result<(), String> {
    let paths = preload_paths(&pages)?;
    #[cfg(windows)]
    if crate::desktop_view::preload(&app, &paths, rect).await {
        return Ok(());
    }
    let first = page_url(&pages[0])?;
    let (n, generation) = {
        let mut view = view_state();
        let n = view.begin_preload(&paths, Instant::now());
        (n, view.generation)
    };
    rest_after(&app, generation, PRELOAD_BACKSTOP);
    let Some(n) = n else {
        return Ok(());
    };
    diag(&app, format_args!("preload {n}: {}", paths.join(" then ")));
    let still = |act: &mut dyn FnMut(&mut ViewState)| {
        let mut view = view_state();
        let current = view.preloading(n);
        if current {
            act(&mut view);
        }
        current
    };

    let webview = {
        let _creating = CREATE.lock().await;
        match app.get_webview(LABEL) {
            Some(webview) => {
                resume(&webview);
                let parked = view_state().parked;
                let probe = if parked {
                    Probe::Other
                } else {
                    probe_page(&webview, HOOK_TIMEOUT).await
                };
                if probe == Probe::Silent {
                    diag(
                        &app,
                        format_args!("preload {n}: the page didn't answer; left alone"),
                    );
                    // Maybe a live web player, only busy: a load now could
                    // commit over a page a show is about to route in place
                    // (the show's probe answered by the same document). Left
                    // alone; the backstop rests it, and the next request
                    // tries again.
                    return Ok(());
                }
                let live = matches!(probe, Probe::Live(_));
                let mut steered = Ok(());
                let current = still(&mut |view| {
                    resume(&webview);
                    let _ = webview.set_bounds(rect.into());
                    if !live {
                        steered = load(&webview, &first, view);
                    }
                });
                steered?;
                if !current {
                    return Ok(());
                }
                if live {
                    return start_preload(&webview, &paths, n);
                }
                webview
            }
            None => {
                // Created off-screen, then hidden and moved to the slot: a
                // new webview is visible, and must not cover the app for the
                // moment it takes to hide it.
                let off = ViewRect {
                    x: -20_000.0,
                    y: -20_000.0,
                    ..rect
                };
                view_state().expect_load = true;
                let webview = create_view(&app, first, off, false)?;
                let mut view = view_state();
                view.parked = false;
                if view.shown {
                    // A show came in meanwhile and waits for this lock; the
                    // view is its to place and show.
                    return Ok(());
                }
                let _ = webview.hide();
                let _ = webview.set_bounds(rect.into());
                drop(view);
                webview
            }
        }
    };

    // A document is loading: wait until it answers, then start the preload.
    let deadline = Instant::now() + PRELOAD_BOOT;
    loop {
        if !view_state().preloading(n) {
            return Ok(());
        }
        if matches!(probe_page(&webview, HOOK_TIMEOUT).await, Probe::Live(_)) {
            return start_preload(&webview, &paths, n);
        }
        if Instant::now() >= deadline {
            diag(&app, format_args!("preload {n}: the view didn't come up"));
            return Ok(());
        }
        tokio::time::sleep(PRELOAD_POLL).await;
    }
}

/// The pages a preload may visit, as paths: 1–`MAX_PRELOAD_PAGES` artist,
/// album or playlist pages.
fn preload_paths(pages: &[SpotifyPage]) -> Result<Vec<String>, String> {
    if pages.is_empty() || pages.len() > MAX_PRELOAD_PAGES {
        return Err(format!("a preload is 1 to {MAX_PRELOAD_PAGES} pages"));
    }
    pages
        .iter()
        .map(|page| match page {
            SpotifyPage::Artist { .. }
            | SpotifyPage::Album { .. }
            | SpotifyPage::Playlist { .. } => page_url(page).map(|url| url.path().to_string()),
            SpotifyPage::Liked | SpotifyPage::Search { .. } | SpotifyPage::Library => {
                Err("only artist, album and playlist pages are preloaded".to_string())
            }
        })
        .collect()
}

/// Hand preload `n` to the page, if it is still the one under way — under
/// the lock, so a show either comes first (and this stands down) or sends its
/// own navigation after this one.
fn start_preload<R: Runtime>(webview: &Webview<R>, paths: &[String], n: u64) -> Result<(), String> {
    let view = view_state();
    if !view.preloading(n) {
        return Ok(());
    }
    webview
        .eval(preload_script(paths, n))
        .map_err(|e| e.to_string())
}

/// How long a preloaded view runs on before it is suspended: the login
/// cookies are kept in the meantime (`keep_login`).
const PRELOAD_SETTLE: Duration = Duration::from_secs(1);

/// Preload `n` reports its pages in: suspend the view shortly, unless
/// something else wants it by then (a show, a newer preload).
fn preloaded(app: &AppHandle, n: u64) {
    let mut view = view_state();
    if !view.finish_preload(n) {
        return;
    }
    diag(app, format_args!("preload {n} done"));
    if let Some(webview) = app.get_webview(LABEL) {
        keep_login(&webview);
    }
    rest_after(app, view.generation, PRELOAD_SETTLE);
}

/// Bounded wait for WebView2 to report the profile cleared. The call is
/// sub-second in practice; the bound only keeps logout from hanging if the
/// event loop never runs the closure (window already torn down).
const CLEAR_TIMEOUT: Duration = Duration::from_secs(10);

/// End the embedded Spotify web session: park the view at once (no grace)
/// and wipe the shared WebView2 profile's browsing data (cookies — including
/// the login cookies `persist_login_cookies` keeps for a year — local/session
/// storage, IndexedDB, cache). Logging out of the API is otherwise not an
/// account boundary: account A's web session would sit behind account B's UI.
///
/// Any preload under way ends with the park, and none can start a page
/// until the profile is clear (`CREATE` is held throughout).
///
/// The main window's webview lives on the same profile, so it serves when the
/// view was never created. Profile calls are made off the UI thread and
/// completion is awaited through a channel, like `persist_login_cookies`.
/// Safe to call with no webview at all; only the parking happens off Windows.
pub async fn clear_web_session(app: &AppHandle) {
    // Held until the profile is cleared: a preload (or show) waiting on it
    // can't create or load a page that would carry this account's cookies.
    let _creating = CREATE.lock().await;
    if let Some(webview) = app.get_webview(LABEL) {
        let _ = webview.hide();
        focus_main(app);
        park(&webview);
    }
    #[cfg(windows)]
    {
        let Some(webview) = app.get_webview(LABEL).or_else(|| app.get_webview("main")) else {
            return;
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        tauri::async_runtime::spawn_blocking(move || clear_browsing_data(&webview, tx));
        match tokio::time::timeout(CLEAR_TIMEOUT, rx).await {
            Ok(Ok(Ok(()))) => eprintln!("[strata] cleared the embedded web session"),
            Ok(Ok(Err(e))) => eprintln!("[strata] clearing the embedded web session failed: {e}"),
            Ok(Err(_)) => eprintln!("[strata] clearing the embedded web session was abandoned"),
            Err(_) => eprintln!("[strata] clearing the embedded web session timed out"),
        }
    }
}

/// `ICoreWebView2Profile2::ClearBrowsingDataAll` on `webview`'s profile,
/// reporting the outcome on `done` once WebView2 completes it. If the call
/// never gets made, `done` drops unused and the caller sees a closed channel.
#[cfg(windows)]
fn clear_browsing_data<R: Runtime>(
    webview: &Webview<R>,
    done: tokio::sync::oneshot::Sender<Result<(), String>>,
) {
    use webview2_com::ClearBrowsingDataCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Profile2, ICoreWebView2_13};
    use windows::core::Interface;

    let _ = webview.with_webview(move |platform| unsafe {
        let profile = platform
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_13>())
            .and_then(|core| core.Profile())
            .and_then(|profile| profile.cast::<ICoreWebView2Profile2>());
        let profile = match profile {
            Ok(profile) => profile,
            Err(e) => {
                let _ = done.send(Err(e.to_string()));
                return;
            }
        };
        let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
            let _ = done.send(result.map_err(|e| e.to_string()));
            Ok(())
        }));
        let _ = profile.ClearBrowsingDataAll(&handler);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        s.parse().unwrap()
    }

    fn search(query: &str) -> Result<String, String> {
        page_url(&SpotifyPage::Search {
            query: query.into(),
        })
        .map(String::from)
    }

    #[test]
    fn page_urls_for_entities_and_liked() {
        let ok = |page: SpotifyPage| page_url(&page).unwrap().to_string();
        assert_eq!(
            ok(SpotifyPage::Artist {
                id: "4tZwfgrHOc3mvqYlEYSvVi".into()
            }),
            "https://open.spotify.com/artist/4tZwfgrHOc3mvqYlEYSvVi"
        );
        assert_eq!(
            ok(SpotifyPage::Album {
                id: "2noRn2Aes5aoNVsU6iWThc".into()
            }),
            "https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc"
        );
        assert_eq!(
            ok(SpotifyPage::Playlist {
                id: "37i9dQZF1DXcBWIGoYBM5M".into()
            }),
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"
        );
        assert_eq!(
            ok(SpotifyPage::Liked),
            "https://open.spotify.com/collection/tracks"
        );
        assert_eq!(
            ok(SpotifyPage::Album { id: "a".repeat(64) }),
            format!("https://open.spotify.com/album/{}", "a".repeat(64))
        );
    }

    #[test]
    fn page_urls_reject_bad_ids() {
        for id in [
            "", "abc-def", "abc/def", "../x", "abc def", "é", "a%2Fb", "x?y", "x#y",
        ] {
            for page in [
                SpotifyPage::Artist { id: id.into() },
                SpotifyPage::Album { id: id.into() },
                SpotifyPage::Playlist { id: id.into() },
            ] {
                assert!(page_url(&page).is_err(), "{page:?}");
            }
        }
        assert!(page_url(&SpotifyPage::Album { id: "a".repeat(65) }).is_err());
    }

    #[test]
    fn search_query_is_one_encoded_segment() {
        let base = "https://open.spotify.com";
        let s = |q: &str| search(q).unwrap().strip_prefix(base).unwrap().to_string();
        assert_eq!(s(""), "/search");
        assert_eq!(s("   "), "/search");
        assert_eq!(s("daft punk"), "/search/daft%20punk");
        assert_eq!(s("  daft punk \n"), "/search/daft%20punk");
        assert_eq!(s("AC/DC"), "/search/AC%2FDC");
        assert_eq!(s("what?"), "/search/what%3F");
        assert_eq!(s("#1 hits"), "/search/%231%20hits");
        assert_eq!(s("100%"), "/search/100%25");
        assert_eq!(s("a&b=c+d"), "/search/a%26b%3Dc%2Bd");
        assert_eq!(s("back\\slash"), "/search/back%5Cslash");
        assert_eq!(
            s("rock 'n' roll (live)!"),
            "/search/rock%20'n'%20roll%20(live)!"
        );
        assert_eq!(s("Beyoncé"), "/search/Beyonc%C3%A9");
        assert_eq!(s("東京"), "/search/%E6%9D%B1%E4%BA%AC");
        assert_eq!(s("a\"b<c>"), "/search/a%22b%3Cc%3E");
        assert_eq!(s("..."), "/search/...");
        // Dot-segments can't be a path segment at all.
        assert_eq!(s("."), "/search");
        assert_eq!(s(".."), "/search");
    }

    #[test]
    fn search_url_path_is_exactly_the_encoding() {
        // The URL parser must not re-encode or normalise what was built.
        for q in [
            "daft punk",
            "AC/DC",
            "rock 'n' roll (live)!",
            "東京",
            "a\\b",
            "x..y",
        ] {
            let url = page_url(&SpotifyPage::Search { query: q.into() }).unwrap();
            assert_eq!(
                url.path(),
                format!("/search/{}", encode_component(q)),
                "{q}"
            );
            assert!(url.query().is_none() && url.fragment().is_none(), "{q}");
            assert_eq!(url.path_segments().unwrap().count(), 2, "{q}");
        }
    }

    #[test]
    fn search_query_length_is_capped_after_trimming() {
        assert!(search(&"a".repeat(200)).is_ok());
        assert!(search(&"é".repeat(200)).is_ok()); // characters, not bytes
        assert!(search(&format!("  {}  ", "a".repeat(200))).is_ok());
        assert!(search(&"a".repeat(201)).is_err());
    }

    #[test]
    fn page_deserialises_from_the_contract_shape() {
        let page = |json: &str| serde_json::from_str::<SpotifyPage>(json);
        assert_eq!(
            page(r#"{"kind":"artist","id":"x1"}"#).unwrap(),
            SpotifyPage::Artist { id: "x1".into() }
        );
        assert_eq!(page(r#"{"kind":"liked"}"#).unwrap(), SpotifyPage::Liked);
        assert_eq!(page(r#"{"kind":"library"}"#).unwrap(), SpotifyPage::Library);
        // The web view has no library: the frontend shows its own instead.
        assert!(page_url(&SpotifyPage::Library).is_err());
        assert_eq!(
            page(r#"{"kind":"search","query":"a b"}"#).unwrap(),
            SpotifyPage::Search {
                query: "a b".into()
            }
        );
        assert!(page(r#"{"kind":"track","id":"x1"}"#).is_err());
        assert!(page(r#"{"kind":"album"}"#).is_err());
    }

    #[test]
    fn locale_prefix_is_stripped() {
        assert_eq!(strip_locale("/intl-de/album/x"), "/album/x");
        assert_eq!(strip_locale("/intl-pt-BR/search/a"), "/search/a");
        assert_eq!(strip_locale("/album/x"), "/album/x");
        assert_eq!(strip_locale("/intl-/album/x"), "/intl-/album/x");
        assert_eq!(strip_locale("/intl-de"), "/intl-de");
        assert_eq!(strip_locale("/intl-d3/album/x"), "/intl-d3/album/x");
    }

    #[test]
    fn navigation_plan() {
        // `current` is the path the live web player reports (`probe_page`);
        // whether there is one at all (about:blank, the login pages, an
        // error page) is the page probe's answer, checked against the real
        // site by scripts/probe-spotify-view.mjs.
        let album = url("https://open.spotify.com/album/A");
        let foo = url("https://open.spotify.com/search/foo");
        let foobar = url("https://open.spotify.com/search/foobar");
        let browse = url("https://open.spotify.com/search");
        let push = |path: &str| Nav::InPage {
            path: path.into(),
            replace: false,
        };
        let replace = |path: &str| Nav::InPage {
            path: path.into(),
            replace: true,
        };

        // Nothing live to steer.
        assert_eq!(plan_navigation(None, &album), Nav::Load);

        // Already there, however Spotify dressed the path.
        assert_eq!(plan_navigation(Some("/album/A"), &album), Nav::Stay);
        assert_eq!(plan_navigation(Some("/intl-de/album/A"), &album), Nav::Stay);

        // In place: push between pages, replace between searches.
        assert_eq!(plan_navigation(Some("/album/B"), &album), push("/album/A"));
        assert_eq!(plan_navigation(Some("/album/A"), &foo), push("/search/foo"));
        assert_eq!(
            plan_navigation(Some("/search/foo"), &album),
            push("/album/A")
        );
        assert_eq!(
            plan_navigation(Some("/search/foo"), &foobar),
            replace("/search/foobar")
        );
        assert_eq!(
            plan_navigation(Some("/search"), &foo),
            replace("/search/foo")
        );
        assert_eq!(
            plan_navigation(Some("/search/foo"), &browse),
            replace("/search")
        );
        assert_eq!(
            plan_navigation(Some("/intl-fr/search/x"), &foo),
            replace("/search/foo")
        );
        // "/searching" is not a search page.
        assert_eq!(
            plan_navigation(Some("/searching"), &foo),
            push("/search/foo")
        );
    }

    #[test]
    fn in_page_script_embeds_the_path_as_a_json_string() {
        assert_eq!(
            in_page_script("/album/A", false),
            r#"(window.__strataNavigate||function(){location.assign("https://open.spotify.com/album/A")})("/album/A",false);"#
        );
        let script = in_page_script("/x\");alert(1);(\"\\", true);
        assert!(
            script.ends_with(r#"("/x\");alert(1);(\"\\",true);"#),
            "{script}"
        );
        assert!(
            script.contains(r#"location.assign("https://open.spotify.com/x\");alert(1);(\"\\")"#),
            "{script}"
        );
    }

    #[test]
    fn in_page_fallback_is_absolute() {
        // The fallback runs when the hook is missing — i.e. on some document
        // other than the web player (an error page): a relative URL would
        // resolve against it.
        for path in ["/album/A", "/search/daft%20punk", "/collection/tracks"] {
            let script = in_page_script(path, false);
            assert!(
                script.contains(&format!(
                    r#"location.assign("https://open.spotify.com{path}")"#
                )),
                "{script}"
            );
        }
    }

    #[test]
    fn a_show_stands_down_a_pending_park_and_sees_a_finished_one() {
        let mut view = fresh_view();
        // hide, then a show within the grace: not parked, and the park that
        // hide scheduled stands down.
        let scheduled = view.generation;
        assert!(!view.begin_show().parked);
        assert!(!view.idle_since(scheduled));
        // hide, and nothing shows the view before the grace runs out.
        let scheduled = view.generation;
        assert!(view.idle_since(scheduled));
        view.parked = true; // what `park` records
                            // The next show loads afresh, whatever the URL still says.
        assert!(view.begin_show().parked);
    }

    fn fresh_view() -> ViewState {
        ViewState {
            generation: 0,
            parked: false,
            shown: false,
            preloads: 0,
            preload: None,
            asleep_since: None,
            expect_load: false,
            page_loading: false,
        }
    }

    #[test]
    fn a_show_starts_from_where_a_finished_preload_left_the_page() {
        let mut view = fresh_view();
        let ab = paths(&["/artist/A", "/album/B"]);
        let n = view.begin_preload(&ab, Instant::now()).unwrap();
        // Under way: the page could be anywhere on its way, so it is asked.
        let showing = view.begin_show();
        assert_eq!(showing.resting, None);
        assert_eq!(showing.generation, view.generation);
        view.shown = false;

        let n2 = view.begin_preload(&ab, Instant::now()).unwrap();
        assert_ne!(n, n2);
        assert!(view.finish_preload(n2));
        view.asleep_since = Some(Instant::now()); // what `sleep_view` records
        let showing = view.begin_show();
        assert_eq!(showing.resting.as_deref(), Some("/album/B"));
        assert!(showing.slept.is_some() && !showing.parked);
        // The user may browse anywhere from here: the next show asks.
        view.shown = false;
        let showing = view.begin_show();
        assert_eq!(showing.resting, None);
        assert!(showing.slept.is_none());
    }

    fn paths(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[test]
    fn a_preload_runs_once_per_set_of_pages() {
        let mut view = fresh_view();
        let t0 = Instant::now();
        let ab = paths(&["/artist/A", "/album/B"]);
        let n = view.begin_preload(&ab, t0).expect("first preload");
        assert!(view.preloading(n));
        // Asked again while under way: nothing new, but the view is wanted
        // (a suspend or close scheduled before stands down).
        let scheduled = view.generation;
        assert_eq!(view.begin_preload(&ab, t0 + Duration::from_secs(5)), None);
        assert!(!view.idle_since(scheduled));
        // Done: the same pages again are a no-op however late.
        assert!(view.finish_preload(n));
        assert!(!view.preloading(n));
        assert_eq!(view.begin_preload(&ab, t0 + Duration::from_secs(600)), None);
        // Other pages: a new preload.
        let cd = paths(&["/artist/C", "/album/D"]);
        let m = view.begin_preload(&cd, t0).expect("new pages");
        assert!(m > n && view.preloading(m));
    }

    #[test]
    fn a_preload_that_never_reported_back_is_retried() {
        let mut view = fresh_view();
        let t0 = Instant::now();
        let ab = paths(&["/artist/A", "/album/B"]);
        let n = view.begin_preload(&ab, t0).unwrap();
        assert_eq!(
            view.begin_preload(&ab, t0 + PRELOAD_RETRY - Duration::from_millis(1)),
            None
        );
        let m = view
            .begin_preload(&ab, t0 + PRELOAD_RETRY)
            .expect("retried");
        assert_ne!(m, n);
        // The stale one's report changes nothing: it no longer owns the view.
        assert!(!view.finish_preload(n));
        assert!(view.preloading(m));
    }

    #[test]
    fn a_shown_view_is_never_preloaded_and_a_show_ends_a_preload() {
        let mut view = fresh_view();
        let ab = paths(&["/artist/A", "/album/B"]);
        let n = view.begin_preload(&ab, Instant::now()).unwrap();
        view.begin_show();
        // The preload under way stands down, and its report suspends nothing.
        assert!(!view.preloading(n));
        assert!(!view.finish_preload(n));
        // While shown, nothing is preloaded, and nothing scheduled for the
        // panel's view is bumped by asking.
        let generation = view.generation;
        assert_eq!(view.begin_preload(&ab, Instant::now()), None);
        assert_eq!(view.generation, generation);
        // Closed again: the user may have browsed anywhere, so the same
        // pages are preloaded afresh.
        view.shown = false;
        assert!(view.begin_preload(&ab, Instant::now()).is_some());
    }

    #[test]
    fn preload_paths_are_entity_pages_only() {
        let artist = || SpotifyPage::Artist {
            id: "4tZwfgrHOc3mvqYlEYSvVi".into(),
        };
        let album = || SpotifyPage::Album {
            id: "2noRn2Aes5aoNVsU6iWThc".into(),
        };
        assert_eq!(
            preload_paths(&[artist(), album()]).unwrap(),
            paths(&[
                "/artist/4tZwfgrHOc3mvqYlEYSvVi",
                "/album/2noRn2Aes5aoNVsU6iWThc"
            ])
        );
        assert!(preload_paths(&[]).is_err());
        assert!(preload_paths(&[artist(), album(), artist(), album()]).is_err());
        assert!(preload_paths(&[artist(), SpotifyPage::Liked]).is_err());
        assert!(preload_paths(&[SpotifyPage::Search { query: "x".into() }]).is_err());
        assert!(preload_paths(&[SpotifyPage::Album { id: "../x".into() }]).is_err());
    }

    #[test]
    fn preload_script_embeds_the_paths_as_json() {
        assert_eq!(
            preload_script(&paths(&["/artist/A", "/album/B"]), 7),
            r#"window.__strataPreload&&window.__strataPreload(["/artist/A","/album/B"],7);"#
        );
        let script = preload_script(&paths(&["/x\"]);alert(1);//"]), 1);
        assert!(
            script.contains(r#"(["/x\"]);alert(1);//"],1);"#),
            "{script}"
        );
    }

    #[test]
    fn signals_preloaded() {
        assert_eq!(
            signal("https://strata.invalid/preloaded?n=12"),
            Some(Signal::Preloaded(12))
        );
        assert_eq!(
            signal("https://strata.invalid/preloaded?n=007"),
            Some(Signal::Preloaded(7))
        );
        for bad in [
            "https://strata.invalid/preloaded",
            "https://strata.invalid/preloaded?n=",
            "https://strata.invalid/preloaded?n=-1",
            "https://strata.invalid/preloaded?n=1.5",
            "https://strata.invalid/preloaded?n=x",
            "https://strata.invalid/preloaded?n=1&n=2",
            "https://strata.invalid/preloaded?m=1",
            "https://strata.invalid/preloaded?n=99999999999999999999999",
            "https://strata.invalid/preloaded?n=1#x",
        ] {
            assert_eq!(signal(bad), None, "{bad}");
        }
    }

    fn signal(s: &str) -> Option<Signal> {
        parse_signal(&url(s))
    }

    fn play(s: &str) -> Option<SpotifyViewPlay> {
        match signal(s) {
            Some(Signal::Play(play)) => Some(play),
            _ => None,
        }
    }

    const T: &str = "spotify%3Atrack%3A0DiWol3AO6WpXZgp0goxAV";
    const E: &str = "spotify%3Aepisode%3A1hx81Q6WEZscqCOXX1h92J";
    const AL: &str = "spotify%3Aalbum%3A2noRn2Aes5aoNVsU6iWThc";
    const PL: &str = "spotify%3Aplaylist%3A37i9dQZF1DXcBWIGoYBM5M";
    const AR: &str = "spotify%3Aartist%3A4tZwfgrHOc3mvqYlEYSvVi";

    fn ctx(context: &str, track: Option<&str>, shuffle: bool) -> SpotifyViewPlay {
        SpotifyViewPlay::Context {
            context: context.into(),
            track: track.map(String::from),
            shuffle,
        }
    }

    #[test]
    fn signals_close_and_toggle() {
        assert_eq!(signal("https://strata.invalid/close"), Some(Signal::Close));
        assert_eq!(
            signal("https://strata.invalid/toggle"),
            Some(Signal::Play(SpotifyViewPlay::Toggle))
        );
        assert_eq!(signal("https://strata.invalid/close?x=1"), None);
        assert_eq!(signal("https://strata.invalid/close?"), None);
        assert_eq!(signal("https://strata.invalid/toggle#x"), None);
        assert_eq!(signal("https://strata.invalid/close/"), None);
        assert_eq!(signal("https://strata.invalid/"), None);
        assert_eq!(signal("https://strata.invalid/pause"), None);
    }

    #[test]
    fn signals_back_forward_and_search() {
        assert_eq!(signal("https://strata.invalid/back"), Some(Signal::Back));
        assert_eq!(
            signal("https://strata.invalid/forward"),
            Some(Signal::Forward)
        );
        assert_eq!(
            signal("https://strata.invalid/search"),
            Some(Signal::Search)
        );
        // Bare only, on the exact channel.
        for bad in [
            "https://strata.invalid/back?",
            "https://strata.invalid/back?n=2",
            "https://strata.invalid/forward#x",
            "https://strata.invalid/search/",
            "https://strata.invalid/search?q=daft",
            "https://strata.invalid/Back",
            "http://strata.invalid/back",
            "https://open.spotify.com/search",
        ] {
            assert_eq!(signal(bad), None, "{bad}");
        }
    }

    #[test]
    fn signals_need_the_exact_channel() {
        assert_eq!(signal("http://strata.invalid/close"), None);
        assert_eq!(signal("https://strata.invalid:444/close"), None);
        assert_eq!(signal("https://user@strata.invalid/close"), None);
        assert_eq!(signal("https://u:p@strata.invalid/close"), None);
        assert_eq!(signal("https://x.strata.invalid/close"), None);
        assert_eq!(signal("https://open.spotify.com/close"), None);
    }

    #[test]
    fn signals_play_context() {
        let al = "spotify:album:2noRn2Aes5aoNVsU6iWThc";
        let pl = "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M";
        let ar = "spotify:artist:4tZwfgrHOc3mvqYlEYSvVi";
        let t = "spotify:track:0DiWol3AO6WpXZgp0goxAV";
        let e = "spotify:episode:1hx81Q6WEZscqCOXX1h92J";
        let p = |q: &str| play(&format!("https://strata.invalid/play?{q}"));

        assert_eq!(p(&format!("context={AL}")), Some(ctx(al, None, false)));
        assert_eq!(p(&format!("context={AR}")), Some(ctx(ar, None, false)));
        assert_eq!(
            p(&format!("context={AL}&track={T}")),
            Some(ctx(al, Some(t), false))
        );
        assert_eq!(
            p(&format!("track={T}&context={PL}")),
            Some(ctx(pl, Some(t), false))
        );
        assert_eq!(
            p(&format!("context={PL}&track={E}")),
            Some(ctx(pl, Some(e), false))
        );
        assert_eq!(
            p(&format!("context={AR}&shuffle=1")),
            Some(ctx(ar, None, true))
        );
        // Raw colons decode the same.
        assert_eq!(p(&format!("context={al}")), Some(ctx(al, None, false)));

        // A track only starts an album or playlist, and never a shuffle.
        assert_eq!(p(&format!("context={AR}&track={T}")), None);
        assert_eq!(p(&format!("context={AL}&track={T}&shuffle=1")), None);
        // Wrong kinds and shapes.
        for bad in [
            "context=spotify%3Atrack%3A0DiWol3AO6WpXZgp0goxAV",
            "context=spotify%3Ashow%3A2Fi1hZJoCaFDmuAYxHwDku",
            "context=spotify%3Aalbum%3A",
            "context=spotify%3Aalbum%3Aab-cd",
            "context=spotify%3Aalbum%3Aab%3Acd",
            "context=spotify%3Auser%3Ax%3Aplaylist%3Ay",
            "context=album%3A2noRn2Aes5aoNVsU6iWThc",
            "context=Spotify%3Aalbum%3A2noRn2Aes5aoNVsU6iWThc",
            "context=",
            "context",
        ] {
            assert_eq!(p(bad), None, "{bad}");
        }
        assert_eq!(p(&format!("context={AL}&track={AL}")), None);
        assert_eq!(p(&format!("context={AL}&track=")), None);
        assert_eq!(p(&format!("context={AL}&shuffle=0")), None);
        assert_eq!(p(&format!("context={AL}&shuffle=true")), None);
        assert_eq!(
            p(&format!("context=spotify%3Aalbum%3A{}", "a".repeat(65))),
            None
        );
        assert!(p(&format!("context=spotify%3Aalbum%3A{}", "a".repeat(64))).is_some());
    }

    #[test]
    fn signals_play_track() {
        let t = "spotify:track:0DiWol3AO6WpXZgp0goxAV";
        let e = "spotify:episode:1hx81Q6WEZscqCOXX1h92J";
        let p = |q: &str| play(&format!("https://strata.invalid/play?{q}"));
        let track = |uri: &str| Some(SpotifyViewPlay::Track { track: uri.into() });

        assert_eq!(p(&format!("track={T}")), track(t));
        assert_eq!(p(&format!("track={E}")), track(e));
        assert_eq!(p(&format!("track={t}")), track(t));
        for bad in [
            "track=".to_string(),
            format!("track={AL}"),
            format!("track={AR}"),
            format!("track={T},{T}"),
            format!("track={T}&track={T}"),
            format!("track={T}&shuffle=1"),
            format!("track={T}&shuffle=0"),
            // The old list form is gone.
            format!("uris={T}"),
        ] {
            assert_eq!(p(&bad), None, "{bad}");
        }
    }

    fn liked(track: Option<&str>, shuffle: bool) -> SpotifyViewPlay {
        SpotifyViewPlay::Liked {
            track: track.map(String::from),
            shuffle,
        }
    }

    #[test]
    fn signals_play_liked() {
        let t = "spotify:track:0DiWol3AO6WpXZgp0goxAV";
        let p = |q: &str| play(&format!("https://strata.invalid/play?{q}"));
        assert_eq!(p("liked=1"), Some(liked(None, false)));
        assert_eq!(
            p(&format!("liked=1&track={T}")),
            Some(liked(Some(t), false))
        );
        assert!(p(&format!("liked=1&track={E}")).is_some());
        // The action bar's shuffle: the whole list, shuffled.
        assert_eq!(p("liked=1&shuffle=1"), Some(liked(None, true)));
        assert_eq!(p("shuffle=1&liked=1"), Some(liked(None, true)));
        // A shuffled start has no position to start at.
        assert_eq!(p(&format!("liked=1&track={T}&shuffle=1")), None);
        assert_eq!(p("liked=1&shuffle=0"), None);
        assert_eq!(p("liked=1&shuffle="), None);
        assert_eq!(p("liked=1&shuffle=1&shuffle=1"), None);
        assert_eq!(p("liked=0"), None);
        assert_eq!(p("liked="), None);
        assert_eq!(p(&format!("liked=1&track={AL}")), None);
        assert_eq!(p(&format!("liked=1&context={AL}")), None);
    }

    #[test]
    fn signals_query() {
        let q = |s: &str| signal(&format!("https://strata.invalid/query{s}"));
        let query = |s: &str| Some(Signal::Query(s.into()));
        assert_eq!(q("?q=daft%20punk"), query("daft punk"));
        // Trimmed; empty is the browse page.
        assert_eq!(q("?q=%20%20daft%20"), query("daft"));
        assert_eq!(q("?q="), query(""));
        assert_eq!(q("?q=%20"), query(""));
        // Anything encodeURIComponent produces, decoded once.
        assert_eq!(q("?q=a%2Bb%2F%3F%23%25%26"), query("a+b/?#%&"));
        assert_eq!(q("?q=%E2%9C%A8%20caf%C3%A9"), query("\u{2728} caf\u{e9}"));
        // The search cap, counted in characters after trimming.
        let max = "\u{e9}".repeat(MAX_QUERY_CHARS);
        let enc = "%C3%A9".repeat(MAX_QUERY_CHARS);
        assert_eq!(q(&format!("?q=%20{enc}%20")), query(&max));
        assert_eq!(q(&format!("?q={enc}a")), None);
        // Exactly one q, nothing else.
        for bad in [
            "", "?", "?x=a", "?Q=a", "?q=a&q=b", "?q=a&x=1", "?x=1&q=a", "?q=a#f",
        ] {
            assert_eq!(q(bad), None, "{bad}");
        }
        assert_eq!(signal("https://strata.invalid/query/?q=a"), None);
        assert_eq!(signal("https://strata.invalid/search?q=a"), None);
    }

    #[test]
    fn signals_drop_malformed_play() {
        let p = |q: &str| signal(&format!("https://strata.invalid/play{q}"));
        assert_eq!(p(""), None);
        assert_eq!(p("?"), None);
        assert_eq!(p("?shuffle=1"), None);
        assert_eq!(p(&format!("?context={AL}&context={AL}")), None);
        assert_eq!(p(&format!("?context={AL}&track={T}&track={T}")), None);
        assert_eq!(p("?liked=1&liked=1"), None);
        assert_eq!(p(&format!("?context={AL}&volume=1")), None);
        assert_eq!(p(&format!("?context={AL}#frag")), None);
        assert_eq!(p(&format!("/?context={AL}")), None);
        // Over the length cap. (Defence in depth: no valid signal gets near
        // it, so this one is malformed twice over.)
        let huge = format!("?context={AL}&track={}", T.repeat(110));
        assert!(huge.len() > MAX_SIGNAL_LEN);
        assert_eq!(p(&huge), None);
    }

    #[test]
    fn play_serialises_to_the_contract_shape() {
        let json = |p: SpotifyViewPlay| serde_json::to_value(p).unwrap();
        assert_eq!(
            json(ctx("spotify:album:A", Some("spotify:track:T"), false)),
            serde_json::json!({"action":"context","context":"spotify:album:A","track":"spotify:track:T","shuffle":false})
        );
        assert_eq!(
            json(ctx("spotify:artist:A", None, true)),
            serde_json::json!({"action":"context","context":"spotify:artist:A","track":null,"shuffle":true})
        );
        assert_eq!(
            json(SpotifyViewPlay::Track {
                track: "spotify:track:T".into()
            }),
            serde_json::json!({"action":"track","track":"spotify:track:T"})
        );
        assert_eq!(
            json(liked(None, true)),
            serde_json::json!({"action":"liked","track":null,"shuffle":true})
        );
        assert_eq!(
            json(SpotifyViewPlay::Toggle),
            serde_json::json!({"action":"toggle"})
        );
    }

    #[test]
    fn identical_play_within_the_window_is_a_repeat() {
        let last = Mutex::new(None);
        let a = SpotifyViewPlay::Toggle;
        let b = liked(None, false);
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);

        assert!(!is_repeat(&last, &a, t0));
        assert!(is_repeat(&last, &a, ms(100)));
        assert!(is_repeat(&last, &a, ms(299)));
        // Measured from the last one *emitted*, so a burst can't extend itself.
        assert!(!is_repeat(&last, &a, ms(300)));
        // A different request always goes through, and becomes the last one.
        assert!(!is_repeat(&last, &b, ms(350)));
        assert!(!is_repeat(&last, &a, ms(400)));
    }

    #[test]
    fn internal_is_https_default_port_exact_host() {
        assert!(is_internal(&url("https://open.spotify.com/artist/abc")));
        assert!(is_internal(&url("https://open.spotify.com:443/artist/abc")));
        assert!(is_internal(&url("https://accounts.spotify.com/en/login")));
        assert!(is_internal(&url("https://www.spotify.com/ca-en/signup")));
        assert!(is_internal(&url("https://spotify.com/signup")));
        assert!(is_internal(&url(
            "https://accounts.google.com/o/oauth2/v2/auth"
        )));
        assert!(is_internal(&url(
            "https://appleid.apple.com/auth/authorize"
        )));
        assert!(is_internal(&url("https://www.facebook.com/login.php")));

        assert!(!is_internal(&url("http://open.spotify.com/artist/abc")));
        assert!(!is_internal(&url(
            "https://open.spotify.com:8443/artist/abc"
        )));
        assert!(!is_internal(&url(
            "https://evil.spotify.com.attacker.example/"
        )));
        assert!(!is_internal(&url(
            "https://open.spotify.com.attacker.example/"
        )));
        assert!(!is_internal(&url("https://anything.spotify.com/")));
        assert!(!is_internal(&url("https://google.com/")));
        assert!(!is_internal(&url("https://myaccount.google.com/")));
        assert!(!is_internal(&url("https://strata.invalid/close")));
        assert!(!is_internal(&url("about:blank")));
    }

    #[test]
    fn parking_admits_exactly_one_blank_navigation() {
        let parking = AtomicBool::new(false);
        assert!(!is_parking(&url("about:blank"), &parking));

        parking.store(true, Ordering::Release);
        // A Spotify navigation neither passes as parking nor spends the flag.
        assert!(!is_parking(&url("https://open.spotify.com/"), &parking));
        assert!(parking.load(Ordering::Acquire));
        // Only the exact URL spends it.
        assert!(!is_parking(&url("about:srcdoc"), &parking));
        assert!(parking.load(Ordering::Acquire));
        assert!(is_parking(&url("about:blank"), &parking));
        assert!(!parking.load(Ordering::Acquire));
        // Spent: the next blank is denied again.
        assert!(!is_parking(&url("about:blank"), &parking));
    }
}
