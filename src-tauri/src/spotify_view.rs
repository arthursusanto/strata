//! Every webview sharing the WebView2 user-data folder must be created with
//! IDENTICAL browser arguments: a mismatch fails environment creation and
//! leaves a zombie webview.
//!
//! Tauri injects its bridge into this webview too; the ACL rejecting remote
//! origins is the ONLY thing separating the page from every Strata command.
//! Never add a `remote.urls` block to the capabilities file, or Spotify's own
//! JS inherits it.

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

const LABEL: &str = "spotify";

static DIAG: Mutex<Option<PathBuf>> = Mutex::new(None);

const DIAG_MAX_BYTES: u64 = 512 * 1024;

/// Paths, timings and cookie names only, never a value or anything the page
/// shows.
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

/// WebView2 takes alpha 0 or nothing.
const SURFACE: Color = Color(0, 0, 0, 0);

const INIT_SCRIPT: &str = include_str!("spotify_view.js");

const SPOTIFY_HOST: &str = "open.spotify.com";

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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SpotifyPage {
    Artist { id: String },
    Album { id: String },
    Playlist { id: String },
    Liked,
    Search { query: String },
    Library,
}

#[cfg(windows)]
fn desktop_target(page: &SpotifyPage) -> Result<String, String> {
    match page {
        SpotifyPage::Library => Ok("library".to_string()),
        _ => page_url(page).map(|url| url.path().to_string()),
    }
}

const MAX_ID_LEN: usize = 64;
const MAX_QUERY_CHARS: usize = 200;

/// Real ids are 22 base-62 characters; the bound only has to keep paths and
/// signals sane.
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

/// JavaScript's `encodeURIComponent`, which is what Spotify's own search box
/// puts in the URL, so a path built here compares equal to one the page
/// pushed itself.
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

#[derive(Debug, PartialEq, Eq)]
enum Nav {
    Stay,
    InPage { path: String, replace: bool },
    Load,
}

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

/// The path goes in as a JSON string literal, never spliced in raw. The
/// fallback is absolute: a relative URL would resolve against whatever
/// document is there.
fn in_page_script(path: &str, replace: bool) -> String {
    let url = serde_json::Value::from(format!("https://{SPOTIFY_HOST}{path}"));
    let path = serde_json::Value::from(path);
    format!("(window.__strataNavigate||function(){{location.assign({url})}})({path},{replace});")
}

const HOME_SCRIPT: &str = "window.__strataHome&&window.__strataHome();";

/// The paths go in as one JSON array literal, never spliced in raw.
fn preload_script(paths: &[String], n: u64) -> String {
    let paths = serde_json::Value::from(paths.to_vec());
    format!("window.__strataPreload&&window.__strataPreload({paths},{n});")
}

/// A path read from the webview's URL could be one step behind a preload, and
/// after a failed load (Edge's "can't reach this page") or with a crashed
/// renderer the URL still names open.spotify.com, where an in-page navigation
/// goes nowhere.
const PAGE_PROBE: &str = r#"(()=>{if(location.host!=="open.spotify.com"||typeof window.__strataNavigate!=="function")return null;if(typeof window.__strataStopPreload==="function")window.__strataStopPreload();return location.pathname;})()"#;

/// A live renderer answers the probe in milliseconds.
const HOOK_TIMEOUT: Duration = Duration::from_secs(1);

/// A page woken from a suspend first runs what came due while it slept, so
/// its answer can take seconds.
const WAKE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq, Eq)]
enum Probe {
    Live(String),
    Other,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum SpotifyViewPlay {
    Context {
        context: String,
        track: Option<String>,
        shuffle: bool,
    },
    Track { track: String },
    Liked {
        track: Option<String>,
        shuffle: bool,
    },
    Toggle,
}

#[derive(Debug, PartialEq, Eq)]
enum Signal {
    Close,
    Back,
    Forward,
    Search,
    Query(String),
    Play(SpotifyViewPlay),
    Preloaded(u64),
}

/// The page has no IPC, so a denied navigation to a host that can't exist is
/// the channel.
const SIGNAL_HOST: &str = "strata.invalid";

/// Far more than any signal needs (two percent-encoded URIs, or a query of
/// at most `MAX_QUERY_CHARS`).
const MAX_SIGNAL_LEN: usize = 4096;
const CONTEXT_KINDS: &[&str] = &["album", "playlist", "artist"];
const TRACK_KINDS: &[&str] = &["track", "episode"];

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

fn parse_preloaded(url: &Url) -> Option<u64> {
    let mut pairs = url.query_pairs();
    let (key, value) = pairs.next()?;
    if key != "n" || pairs.next().is_some() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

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
            if liked != "1" || (shuffle && track.is_some()) {
                return None;
            }
            Some(SpotifyViewPlay::Liked { track, shuffle })
        }
        (None, None) if shuffle.is_none() => track.map(|track| SpotifyViewPlay::Track { track }),
        _ => None,
    }
}

fn uri_kind<'a>(uri: &'a str, kinds: &[&str]) -> Option<&'a str> {
    let mut parts = uri.split(':');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("spotify"), Some(kind), Some(id), None) if kinds.contains(&kind) && is_id(id) => {
            Some(kind)
        }
        _ => None,
    }
}

/// A double-click is two clicks and a dblclick; a jittery key can repeat.
const REPEAT_WINDOW: Duration = Duration::from_millis(300);

static LAST_PLAY: Mutex<Option<(SpotifyViewPlay, Instant)>> = Mutex::new(None);

/// Nothing these module locks guard can be left half-written, so a poisoned
/// one still holds a usable value.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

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

const LOGIN_COOKIES: &[&str] = &["sp_dc", "sp_key"];

/// What Spotify itself uses for the cookies it does make persistent (`sp_t`
/// is a year).
const LOGIN_COOKIE_DAYS: u64 = 365;

/// `sp_dc` and `sp_key` arrive as *session* cookies (no Expires, no Max-Age),
/// so WebView2 drops them when the app exits, and it ignores Chromium's
/// `--persist-session-cookies` switch.
///
/// Only the expiry changes, on the cookie object WebView2 handed us: Tauri's
/// `set_cookie` goes through WebView2's `CreateCookie`, and a domain of
/// `spotify.com` (the cookie crate strips the leading dot on read) produces a
/// *host-only* duplicate while the real `.spotify.com` cookie stays
/// session-scoped.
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
                    continue;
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

/// WebView2 may decline (its sleeping-tab rules), and a page left running
/// hidden is exactly what this exists to prevent, so a declined or failed
/// suspend closes the view instead.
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

fn sleep_view(app: &AppHandle, webview: &Webview, view: &mut ViewState, generation: u64) {
    view.asleep_since.get_or_insert_with(Instant::now);
    suspend(app, webview, generation);
}

/// The page may have been reissued the login cookies as session cookies
/// while it ran, and a long-lived view sees few page loads, where they were
/// otherwise kept.
fn keep_login(webview: &Webview) {
    let webview = webview.clone();
    tauri::async_runtime::spawn_blocking(move || persist_login_cookies(&webview));
}

fn rest_after(app: &AppHandle, generation: u64, delay: Duration) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        let mut view = view_state();
        if view.shown || !view.idle_since(generation) {
            return;
        }
        if let Some(webview) = app.get_webview(LABEL) {
            sleep_view(&app, &webview, &mut view, generation);
        }
    });
}

/// A suspended page runs no script, so the hook probe would time out and
/// force a full load. Queued on the event loop like every webview call, so
/// it lands before the probe's eval.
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

/// Everything the login flow touches, observed 2026-09-09: password login
/// stays on `accounts.spotify.com`; sign-up hops `spotify.com` →
/// `www.spotify.com`; the identity providers Spotify federates to land on
/// `accounts.google.com`, `www.facebook.com` and `appleid.apple.com`.
/// `challenge.spotify.com` is Spotify's captcha host (not seen in an
/// unchallenged flow).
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

const PARK_URL: &str = "about:blank";

/// Wry routes programmatic navigations through the same callback as
/// page-initiated ones and cancels a denied one, so without this the
/// allowlist would veto the park.
static PARKING: AtomicBool = AtomicBool::new(false);

fn is_parking(url: &Url, parking: &AtomicBool) -> bool {
    url.as_str() == PARK_URL && parking.swap(false, Ordering::AcqRel)
}

/// Skipped when it is there already: a no-op navigation might never reach
/// `allow_navigation` and would leave `PARKING` armed for a later,
/// page-initiated one. The URL is read before the view state is locked:
/// reading it waits on the main thread, which takes that lock itself when a
/// page finishes loading.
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

const PARK_GRACE: Duration = Duration::from_secs(60);

/// Long enough for whatever the user did last in the page (a like, a follow)
/// to finish sending.
const SUSPEND_DELAY: Duration = Duration::from_secs(2);

/// Past the longest a preload can take (`PRELOAD_BOOT`, then the page's own
/// waits in spotify_view.js: 20 s for the shell, 15 s a page).
const PRELOAD_BACKSTOP: Duration = Duration::from_secs(90);

const MAX_PRELOAD_PAGES: usize = 3;

/// A preload takes a few seconds; a slow cold start, longer.
const PRELOAD_RETRY: Duration = Duration::from_secs(30);

const PRELOAD_BOOT: Duration = Duration::from_secs(20);
const PRELOAD_POLL: Duration = Duration::from_millis(250);

#[derive(Debug)]
struct Preload {
    n: u64,
    paths: Vec<String>,
    started: Instant,
    done: bool,
}

/// One lock, held across anything scheduled for an unwanted view (a suspend,
/// a close, a park) from its check to the act, and across a show's or
/// preload's bump. Never held across an `.await`.
struct ViewState {
    generation: u64,
    /// The URL can't be trusted to say so while the blank page is still loading.
    parked: bool,
    shown: bool,
    preloads: u64,
    preload: Option<Preload>,
    asleep_since: Option<Instant>,
    expect_load: bool,
    /// A "finished" with none started is no load at all: WebView2 also completes
    /// the denied navigations the page signals with.
    page_loading: bool,
}

struct Showing {
    generation: u64,
    parked: bool,
    resting: Option<String>,
    slept: Option<Duration>,
}

impl ViewState {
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

    fn idle_since(&self, generation: u64) -> bool {
        self.generation == generation
    }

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

    fn preloading(&self, n: u64) -> bool {
        !self.shown && self.preload.as_ref().is_some_and(|p| p.n == n && !p.done)
    }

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

fn focus_view(webview: &Webview) {
    if is_foreground(webview.app_handle()) {
        let _ = webview.set_focus();
    }
}

/// Hiding doesn't move focus, so keys would keep going to the hidden page.
/// What WebView2's `MoveFocus` does to a window in the background isn't
/// documented (Win32 `SetFocus` activates the window it focuses), so it only
/// runs while Strata is the foreground app.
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

fn allow_navigation(app: &AppHandle, url: &Url) -> bool {
    if url.host_str() == Some(SIGNAL_HOST) {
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

#[tauri::command]
pub async fn show_spotify_view(
    app: AppHandle,
    page: SpotifyPage,
    rect: ViewRect,
) -> Result<(), String> {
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
        // navigation: with no handler WebView2 spawns a bare popup OS window,
        // uncropped, unscripted, and invisible to Tauri.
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
        // The page's load takes the keyboard again, below: the focus given
        // here, before any page exists, was seen not to stick.
        .focused(focus)
        // The cookie API deadlocks when called from an event handler on
        // Windows (Tauri documents this), so the work hops off the UI thread.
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
                        return;
                    }
                    diag(
                        webview.app_handle(),
                        format_args!("page load finished: {place}"),
                    );
                }
            }
            drop(view);
            if matches!(payload.event(), PageLoadEvent::Finished) {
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
    // returns, so it must not run on the main thread.
    window
        .add_child(
            builder,
            LogicalPosition::new(rect.x, rect.y),
            LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)),
        )
        .map_err(|e| e.to_string())
}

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

/// Hiding alone leaves Spotify's player running: when one of its calls starts
/// failing it retries in a tight loop, and Spotify rate-limits
/// `clienttoken.spotify.com` per client (measured 2026-07: 403 on every call
/// while the storm ran, 200 within two minutes of parking). Suspended, the
/// page runs nothing at all. Keeping the view costs about 55 MB of GPU
/// memory (measured 2026-10-25).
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
                    // commit over a page a show is about to route in place.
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
                // A new webview is visible, and must not cover the app for the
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
                    return Ok(());
                }
                let _ = webview.hide();
                let _ = webview.set_bounds(rect.into());
                drop(view);
                webview
            }
        }
    };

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

fn start_preload<R: Runtime>(webview: &Webview<R>, paths: &[String], n: u64) -> Result<(), String> {
    let view = view_state();
    if !view.preloading(n) {
        return Ok(());
    }
    webview
        .eval(preload_script(paths, n))
        .map_err(|e| e.to_string())
}

const PRELOAD_SETTLE: Duration = Duration::from_secs(1);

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

/// The call is sub-second in practice; the bound only keeps logout from
/// hanging if the event loop never runs the closure (window already torn
/// down).
const CLEAR_TIMEOUT: Duration = Duration::from_secs(10);

/// Logging out of the API is otherwise not an account boundary: account A's
/// web session would sit behind account B's UI. The main window's webview
/// lives on the same profile, so it serves when the view was never created.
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
        assert_eq!(s("."), "/search");
        assert_eq!(s(".."), "/search");
    }

    #[test]
    fn search_query_length_is_capped_after_trimming() {
        assert!(search(&"a".repeat(200)).is_ok());
        assert!(search(&"é".repeat(200)).is_ok());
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

        assert_eq!(plan_navigation(None, &album), Nav::Load);

        assert_eq!(plan_navigation(Some("/album/A"), &album), Nav::Stay);
        assert_eq!(plan_navigation(Some("/intl-de/album/A"), &album), Nav::Stay);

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
    fn a_show_stands_down_a_pending_park_and_sees_a_finished_one() {
        let mut view = fresh_view();
        let scheduled = view.generation;
        assert!(!view.begin_show().parked);
        assert!(!view.idle_since(scheduled));
        let scheduled = view.generation;
        assert!(view.idle_since(scheduled));
        view.parked = true;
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
        let showing = view.begin_show();
        assert_eq!(showing.resting, None);
        assert_eq!(showing.generation, view.generation);
        view.shown = false;

        let n2 = view.begin_preload(&ab, Instant::now()).unwrap();
        assert_ne!(n, n2);
        assert!(view.finish_preload(n2));
        view.asleep_since = Some(Instant::now());
        let showing = view.begin_show();
        assert_eq!(showing.resting.as_deref(), Some("/album/B"));
        assert!(showing.slept.is_some() && !showing.parked);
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
        let scheduled = view.generation;
        assert_eq!(view.begin_preload(&ab, t0 + Duration::from_secs(5)), None);
        assert!(!view.idle_since(scheduled));
        assert!(view.finish_preload(n));
        assert!(!view.preloading(n));
        assert_eq!(view.begin_preload(&ab, t0 + Duration::from_secs(600)), None);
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
        assert!(!view.finish_preload(n));
        assert!(view.preloading(m));
    }

    #[test]
    fn a_shown_view_is_never_preloaded_and_a_show_ends_a_preload() {
        let mut view = fresh_view();
        let ab = paths(&["/artist/A", "/album/B"]);
        let n = view.begin_preload(&ab, Instant::now()).unwrap();
        view.begin_show();
        assert!(!view.preloading(n));
        assert!(!view.finish_preload(n));
        let generation = view.generation;
        assert_eq!(view.begin_preload(&ab, Instant::now()), None);
        assert_eq!(view.generation, generation);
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
        assert_eq!(p(&format!("context={al}")), Some(ctx(al, None, false)));

        assert_eq!(p(&format!("context={AR}&track={T}")), None);
        assert_eq!(p(&format!("context={AL}&track={T}&shuffle=1")), None);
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
        assert_eq!(p("liked=1&shuffle=1"), Some(liked(None, true)));
        assert_eq!(p("shuffle=1&liked=1"), Some(liked(None, true)));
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
        assert_eq!(q("?q=%20%20daft%20"), query("daft"));
        assert_eq!(q("?q="), query(""));
        assert_eq!(q("?q=%20"), query(""));
        assert_eq!(q("?q=a%2Bb%2F%3F%23%25%26"), query("a+b/?#%&"));
        assert_eq!(q("?q=%E2%9C%A8%20caf%C3%A9"), query("\u{2728} caf\u{e9}"));
        let max = "\u{e9}".repeat(MAX_QUERY_CHARS);
        let enc = "%C3%A9".repeat(MAX_QUERY_CHARS);
        assert_eq!(q(&format!("?q=%20{enc}%20")), query(&max));
        assert_eq!(q(&format!("?q={enc}a")), None);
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
        assert!(!is_repeat(&last, &a, ms(300)));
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
        assert!(!is_parking(&url("https://open.spotify.com/"), &parking));
        assert!(parking.load(Ordering::Acquire));
        assert!(!is_parking(&url("about:srcdoc"), &parking));
        assert!(parking.load(Ordering::Acquire));
        assert!(is_parking(&url("about:blank"), &parking));
        assert!(!parking.load(Ordering::Acquire));
        assert!(!is_parking(&url("about:blank"), &parking));
    }
}
