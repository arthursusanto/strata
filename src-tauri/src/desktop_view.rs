//! Spotify's own pages, shown by Strata's own desktop client inside Strata's
//! window (owner's call, 2026-11-12): album, artist, playlist, Liked Songs
//! and search open in the client that is already running, logged in and
//! playing, instead of a second Spotify (the open.spotify.com web view,
//! `spotify_view.rs`, which stays as the fallback).
//!
//! How:
//! - Strata launches its hidden client with a loopback DevTools port
//!   (platform `launch_in_job`). Over it (`cdp.rs`), `desktop_view.js` is put
//!   into the client's interface page, now and on every reload: it crops the
//!   page to its main view, routes the client's own router in-app (a deep
//!   link costs a second: it starts a second Spotify process to hand the
//!   link over), adds the panel's close button and search box, and signals
//!   back through a binding.
//! - The client's main window is made a child of a host window, itself a
//!   child of Strata's main window over the panel's slot, clipped to its
//!   rounded corners. The page draws the client's native window buttons in a
//!   64px band at the top; the window is placed that far up, out of view.
//! - A show routes first, waits for the page to draw (desktop_view.js
//!   `ready`) and only then reveals the host, so the first frame the user
//!   sees is the page asked for, never the one before it. The client window
//!   keeps rendering inside the hidden host between shows (see `place`).
//!
//! The client window stays a child once embedded (re-embedding costs up to
//! 60 ms of `SetParent`); hiding hides the host. It is handed back as a
//! hidden top-level window (`release_then`) before Strata's window goes away
//! (a child dies with its parent), and whenever the user is to see the real
//! client: the "Spotify app" toggle, the login handoff, and the user asking
//! Spotify itself for its window (launching it again, a `spotify:` link),
//! which the client answers by bringing its window forward (`summoned`).
//! Background work (preload, warming) never takes a window that is on screen
//! as itself.
//!
//! No lock is held across a Win32 call that waits on another thread: the
//! host belongs to Strata's main thread and the client window to Spotify's.

#![cfg(windows)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, CreateSolidBrush, SetWindowRgn, HBRUSH};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, GetParent, GetWindowLongW, GetWindowPlacement,
    GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible,
    RegisterClassExW, SetParent, SetWindowLongW, SetWindowPlacement, SetWindowPos, ShowWindow,
    ShowWindowAsync, EVENT_SYSTEM_FOREGROUND, GWL_EXSTYLE, GWL_STYLE, HWND_TOP,
    SWP_ASYNCWINDOWPOS, SWP_FRAMECHANGED, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WINDOWPLACEMENT, WINDOW_EX_STYLE,
    WINEVENT_OUTOFCONTEXT, WNDCLASSEXW, WS_CAPTION, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
    WS_MAXIMIZE, WS_MAXIMIZEBOX, WS_MINIMIZE, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
    WS_VISIBLE,
};

use crate::cdp::Cdp;
use crate::platform;
use crate::spotify_view::ViewRect;

/// Put into the client's interface page, now and on every new document.
const SCRIPT: &str = include_str!("desktop_view.js");

/// The binding the page signals through (`desktop_view.js` `signal`).
const SIGNAL_BINDING: &str = "__strataSignal";

/// The band at the top of the cropped page (CSS px of the client) that holds
/// its native window buttons; the window sits that far up, out of view.
const BAND_CSS_PX: f64 = 64.0;

/// The page's corner radius in Strata's window px: spotify-view.css
/// `--sp-page-r`, which the panel's glass frame is drawn around.
const CORNER_PX: f64 = 6.0;

/// Spotify's page background, behind the client until it paints.
const BACKGROUND: COLORREF = COLORREF(0x0012_1212);

/// How long a show waits for its page to draw before revealing it as it is
/// (Spotify's own loading page, on a slow network).
const DRAW_WAIT_MS: u32 = 3000;

/// The client window while Strata holds it, and how to give it back.
struct Embedded {
    hwnd: isize,
    style: i32,
    ex_style: i32,
    placement: WINDOWPLACEMENT,
    was_visible: bool,
}

// SAFETY: the window handles are plain integers here; every use goes through
// Win32 calls that are valid from any thread.
unsafe impl Send for Embedded {}

struct Desk {
    host: Option<isize>,
    embedded: Option<Embedded>,
    /// The panel shows the desktop pages (from the route on; the host is
    /// revealed once the page has drawn).
    shown: bool,
    /// The host is visible.
    revealed: bool,
    /// Counts shows, so a reveal knows whether its show is still current.
    generation: u64,
    /// The panel's slot, last given.
    rect: Option<ViewRect>,
    /// The page the panel shows (a path desktop_view.js accepts).
    path: Option<String>,
    /// The host's size, so its rounded clip is only rebuilt on a change.
    host_size: (i32, i32),
    /// The client's device pixel ratio (its zoom included), last read.
    dpr: f64,
}

static DESK: Mutex<Desk> = Mutex::new(Desk {
    host: None,
    embedded: None,
    shown: false,
    revealed: false,
    generation: 0,
    rect: None,
    path: None,
    host_size: (0, 0),
    dpr: 1.0,
});

/// The DevTools connection, with the port it was made on: a client Strata
/// relaunches gets a new port, and a new connection.
static CLIENT: tokio::sync::Mutex<Option<(u16, Arc<Cdp>)>> = tokio::sync::Mutex::const_new(None);

/// Serialises show, reveal, bounds, hide, preload and release: each reads and
/// changes the embedding across several Win32 calls.
static OPS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn desk() -> MutexGuard<'static, Desk> {
    DESK.lock().unwrap_or_else(|p| p.into_inner())
}

fn hwnd(raw: isize) -> HWND {
    HWND(raw as _)
}

// --- the client's interface page --------------------------------------------

/// The connection to the client's interface page, made (and the page set up)
/// if there is none. `None` when Strata's client isn't running with a
/// DevTools port, or the page can't be reached: the caller falls back.
async fn client(app: &AppHandle) -> Option<Arc<Cdp>> {
    let port = platform::managed_debug_port()?;
    let mut slot = CLIENT.lock().await;
    if let Some((p, cdp)) = slot.as_ref() {
        if *p == port && cdp.alive() {
            return Some(cdp.clone());
        }
    }
    let events = app.clone();
    let cdp = match Cdp::connect(port, "xpui.app.spotify.com", move |method, params| {
        on_event(&events, method, params)
    })
    .await
    {
        Ok(cdp) => cdp,
        Err(e) => {
            eprintln!("[strata] desktop pages unavailable: {e}");
            return None;
        }
    };
    let setup = async {
        cdp.call("Runtime.enable", json!({})).await?;
        cdp.call("Runtime.addBinding", json!({ "name": SIGNAL_BINDING }))
            .await?;
        cdp.call("Page.enable", json!({})).await?;
        cdp.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": SCRIPT }),
        )
        .await?;
        cdp.evaluate(SCRIPT).await?;
        Ok::<(), String>(())
    };
    if let Err(e) = setup.await {
        eprintln!("[strata] desktop pages unavailable: {e}");
        return None;
    }
    let cdp = Arc::new(cdp);
    *slot = Some((port, cdp.clone()));
    Some(cdp)
}

/// Events from the page: its signals, and a reloaded interface, which loses
/// the crop (a new document) and gets it back if the panel is open.
fn on_event(app: &AppHandle, method: &str, params: &Value) {
    match method {
        "Runtime.bindingCalled" if params["name"] == SIGNAL_BINDING => {
            let Ok(signal) =
                serde_json::from_str::<Value>(params["payload"].as_str().unwrap_or(""))
            else {
                return;
            };
            if !desk().shown {
                return; // a page the user can't see says nothing
            }
            let event = match signal["kind"].as_str() {
                Some("close") => "spotify-view://close",
                Some("back") => "spotify-view://back",
                Some("forward") => "spotify-view://forward",
                Some("search") => "spotify-view://search",
                Some("played") => {
                    // What was played, for the panel to tell a resume (which
                    // leaves the page open) from a start.
                    let path = signal["path"]
                        .as_str()
                        .filter(|p| p.starts_with('/') && p.len() <= 300)
                        .unwrap_or("");
                    let uri = signal["uri"].as_str().filter(|u| is_item_uri(u));
                    let _ = app.emit_to(
                        "main",
                        "spotify-view://played",
                        json!({
                            "path": path,
                            "row": signal["row"] == true,
                            "uri": uri,
                            "library": signal["library"] == true,
                        }),
                    );
                    return;
                }
                Some("dpr") => {
                    if let Some(dpr) = signal["dpr"]
                        .as_f64()
                        .filter(|d| d.is_finite() && *d > 0.0 && *d < 16.0)
                    {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move { rescale(&app, dpr).await });
                    }
                    return;
                }
                Some("query") => {
                    let query = signal["q"].as_str().unwrap_or("").trim();
                    if query.chars().count() <= 200 {
                        let _ = app.emit_to("main", "spotify-view://query", query.to_string());
                    }
                    return;
                }
                _ => return,
            };
            let _ = app.emit_to("main", event, ());
        }
        "Page.loadEventFired" if desk().shown => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { reshow(&app).await });
        }
        _ => {}
    }
}

/// A `spotify:track:` or `spotify:episode:` URI, as a page signals one.
fn is_item_uri(uri: &str) -> bool {
    ["spotify:track:", "spotify:episode:"].iter().any(|kind| {
        uri.strip_prefix(kind).is_some_and(|id| {
            !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric())
        })
    })
}

/// The interface reloaded while the panel is open: a new document, on
/// Spotify's home page. The crop comes back, and the page shown, once the
/// new document's router is up (a few hundred ms after its load event).
async fn reshow(app: &AppHandle) {
    let Some(cdp) = client(app).await else {
        return;
    };
    let Some(path) = desk().path.clone() else {
        return;
    };
    let script = format!(
        "(()=>{{const d=window.__strataDesk;if(!d)return null;d.crop(true);return d.open({});}})()",
        Value::from(path)
    );
    for _ in 0..50 {
        if !desk().shown {
            return;
        }
        if cdp.evaluate(&script).await.is_ok_and(|r| r["ok"] == true) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// --- the host window ----------------------------------------------------------

unsafe extern "system" fn host_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

static CLASS_REGISTERED: AtomicBool = AtomicBool::new(false);

/// Strata's main window, as an integer handle.
fn main_hwnd(app: &AppHandle) -> Option<isize> {
    app.get_window("main")?.hwnd().ok().map(|h| h.0 as isize)
}

/// The host window: a hidden child of Strata's main window, created on the
/// main thread (which pumps its messages) the first time it is needed.
fn ensure_host(app: &AppHandle) -> Result<isize, String> {
    if let Some(host) = desk().host {
        if unsafe { IsWindow(Some(hwnd(host))) }.as_bool() {
            return Ok(host);
        }
    }
    let parent = main_hwnd(app).ok_or("main window is gone")?;
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let made = unsafe {
            let instance = GetModuleHandleW(None).map(|m| m.into()).ok();
            if !CLASS_REGISTERED.swap(true, Ordering::AcqRel) {
                let class = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    lpfnWndProc: Some(host_proc),
                    hInstance: instance.unwrap_or_default(),
                    hbrBackground: HBRUSH(CreateSolidBrush(BACKGROUND).0),
                    lpszClassName: w!("StrataSpotifyHost"),
                    ..Default::default()
                };
                RegisterClassExW(&class);
            }
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("StrataSpotifyHost"),
                PCWSTR::null(),
                WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                0,
                0,
                1,
                1,
                Some(hwnd(parent)),
                None,
                instance,
                None,
            )
        };
        let _ = tx.send(made.map(|h| h.0 as isize).map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;
    let host = rx
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "creating the host window timed out".to_string())??;
    desk().host = Some(host);
    Ok(host)
}

// --- embedding ---------------------------------------------------------------

/// Style bits a child window mustn't carry: a top-level frame, and the
/// minimized and maximized states (a child left "minimized" never paints).
/// Visibility is left as it is and changed only by showing (`place`): a
/// visibility bit flipped by a style write tells the client nothing.
const NOT_A_CHILD: i32 = (WS_POPUP.0
    | WS_CAPTION.0
    | WS_THICKFRAME.0
    | WS_SYSMENU.0
    | WS_MINIMIZEBOX.0
    | WS_MAXIMIZEBOX.0
    | WS_MINIMIZE.0
    | WS_MAXIMIZE.0) as i32;

/// The client's window, if it is in `host` now.
fn embedded_in(host: isize) -> Option<isize> {
    let window = desk().embedded.as_ref()?.hwnd;
    let alive = unsafe { IsWindow(Some(hwnd(window))) }.as_bool();
    let ours = unsafe { GetParent(hwnd(window)) }.is_ok_and(|p| p.0 as isize == host);
    (alive && ours).then_some(window)
}

/// Take the client's main window into `host` (once; later calls find it
/// there). A minimized window neither resizes nor paints, so one is first
/// restored off-screen, without activation. `take_shown`: a window on screen
/// as itself may be taken (a page the user opened in Strata); background
/// work leaves one alone.
fn embed(app: &AppHandle, host: isize, take_shown: bool) -> Result<isize, String> {
    if let Some(window) = embedded_in(host) {
        return Ok(window);
    }
    desk().embedded = None;
    let client = platform::managed_main_window().ok_or("the client has no main window")?;
    let sp = hwnd(client);
    unsafe {
        if !take_shown && IsWindowVisible(sp).as_bool() && !IsIconic(sp).as_bool() {
            return Err("the client's window is on screen as itself".into());
        }
        if IsHungAppWindow(sp).as_bool() {
            return Err("the client isn't responding".into());
        }
        let style = GetWindowLongW(sp, GWL_STYLE);
        let ex_style = GetWindowLongW(sp, GWL_EXSTYLE);
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        GetWindowPlacement(sp, &mut placement).map_err(|e| e.to_string())?;
        let was_visible = IsWindowVisible(sp).as_bool();
        if IsIconic(sp).as_bool() {
            let mut off = placement;
            off.showCmd = SW_SHOWNOACTIVATE.0 as u32;
            off.rcNormalPosition.left = -32000;
            off.rcNormalPosition.top = -32000;
            off.rcNormalPosition.right = -32000 + 800;
            off.rcNormalPosition.bottom = -32000 + 600;
            let _ = SetWindowPlacement(sp, &off);
        }
        SetWindowLongW(
            sp,
            GWL_STYLE,
            // The style as it is now, restored: the saved one may say
            // minimized, and a child left minimized never paints.
            (GetWindowLongW(sp, GWL_STYLE) & !NOT_A_CHILD) | WS_CHILD.0 as i32,
        );
        SetParent(sp, Some(hwnd(host))).map_err(|e| e.to_string())?;
        desk().embedded = Some(Embedded {
            hwnd: client,
            style,
            ex_style,
            placement,
            was_visible,
        });
    }
    watch_summons(app, client);
    Ok(client)
}

// --- the user asking Spotify itself for its window ----------------------------

/// Strata, for the foreground hook (which runs on its main thread).
static APP: OnceLock<AppHandle> = OnceLock::new();

/// The foreground hook on the embedded client's process: (process id, hook).
static SUMMONS: Mutex<Option<(u32, isize)>> = Mutex::new(None);

/// Watch for the client bringing its own window forward. It does that when
/// the user launches Spotify again (its single-instance hand-off) or opens a
/// `spotify:` link, and Windows reports it as a foreground change to that
/// window, child or not (seen 2026-11-12). The hook is out of context, so its
/// events arrive on the thread that set it: Strata's main thread.
fn watch_summons(app: &AppHandle, client: isize) {
    let _ = APP.set(app.clone());
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd(client), Some(&mut pid)) };
    if pid == 0 {
        return;
    }
    let _ = app.run_on_main_thread(move || {
        let mut summons = SUMMONS.lock().unwrap_or_else(|p| p.into_inner());
        if summons.is_some_and(|(watched, _)| watched == pid) {
            return;
        }
        unsafe {
            if let Some((_, old)) = summons.take() {
                let _ = UnhookWinEvent(HWINEVENTHOOK(old as _));
            }
            let hook = SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                None,
                Some(on_foreground),
                pid,
                0,
                WINEVENT_OUTOFCONTEXT,
            );
            if !hook.is_invalid() {
                *summons = Some((pid, hook.0 as isize));
            }
        }
    });
}

unsafe extern "system" fn on_foreground(
    _hook: HWINEVENTHOOK,
    _event: u32,
    window: HWND,
    _object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    // Ours to answer only while the panel is closed (an open one shows the
    // client already), and not for a `spotify:` link Strata opened itself.
    let held = {
        let d = desk();
        !d.shown && d.embedded.as_ref().is_some_and(|e| e.hwnd == window.0 as isize)
    };
    if !held || platform::own_link_recent() {
        return;
    }
    if let Some(app) = APP.get() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { summoned(&app).await });
    }
}

/// The user asked Spotify itself for its window while Strata held it: it is
/// handed back and shown, as the "Spotify app" toggle does (and taken back,
/// as with the toggle, when a page is next opened in Strata).
async fn summoned(app: &AppHandle) {
    let _ops = OPS.lock().await;
    let held = {
        let d = desk();
        !d.shown && d.embedded.is_some()
    };
    if !held {
        return;
    }
    release_locked().await;
    let _ = platform::show_spotify();
    crate::spotify_view::diag(app, "the client asked for its window: handed back and shown");
}

/// The panel's slot in Strata's window px, from the frontend's CSS px.
fn physical(app: &AppHandle, rect: ViewRect) -> (i32, i32, i32, i32) {
    let scale = app
        .get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);
    (
        (rect.x * scale).round() as i32,
        (rect.y * scale).round() as i32,
        (rect.width * scale).round().max(1.0) as i32,
        (rect.height * scale).round().max(1.0) as i32,
    )
}

/// Place the host over the slot (on top of Strata's own webview) and the
/// client window inside it, the band above the top edge. `show`: the host is
/// visible, else hidden.
///
/// The client window itself is always shown inside the host, hidden or not:
/// Chromium keeps a window it last saw shown rendering (its occlusion
/// tracking follows Strata's top-level window), so the page Strata routes
/// to while the panel is closed is drawn and ready when the host shows. A
/// hidden client paints a new page only once shown, 100 to 300 ms later
/// (measured 2026-11-12). The cost is the client's idle rendering of a page
/// that doesn't change: 0.4% of a core, as against 0.5% hidden.
fn place(app: &AppHandle, host: isize, client: isize, rect: ViewRect, show: bool) {
    let (x, y, width, height) = physical(app, rect);
    let scale = app
        .get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);
    let (resized, band) = {
        let mut d = desk();
        let resized = d.host_size != (width, height);
        d.host_size = (width, height);
        (resized, (BAND_CSS_PX * d.dpr).round() as i32)
    };
    unsafe {
        // Minimized since (by the client itself, or never restored): a
        // minimized window neither resizes nor paints.
        if IsIconic(hwnd(client)).as_bool() {
            let _ = ShowWindowAsync(hwnd(client), SW_SHOWNOACTIVATE);
        }
        if resized {
            let r = (CORNER_PX * scale * 2.0).round() as i32;
            let region = CreateRoundRectRgn(0, 0, width + 1, height + 1, r, r);
            SetWindowRgn(hwnd(host), Some(region), true);
        }
        // Posted to the client's thread, not waited on: a client that hangs
        // must not hold this (and every show and hide behind it) forever.
        let _ = SetWindowPos(
            hwnd(client),
            None,
            0,
            -band,
            width,
            height + band,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
        );
        let flags = if show {
            SWP_NOACTIVATE | SWP_SHOWWINDOW
        } else {
            SWP_NOACTIVATE | SWP_HIDEWINDOW
        };
        let _ = SetWindowPos(hwnd(host), Some(HWND_TOP), x, y, width, height, flags);
    }
}

/// Give the keyboard to the client page (only while Strata is the foreground
/// app: a show always follows something the user just did in it). On the
/// main thread, whose input queue the client's is attached to while it is a
/// child.
fn focus_client(app: &AppHandle, client: isize) {
    if !is_foreground(app) {
        return;
    }
    let _ = app.run_on_main_thread(move || unsafe {
        let _ = SetFocus(Some(hwnd(client)));
    });
}

fn is_foreground(app: &AppHandle) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    main_hwnd(app).is_some_and(|main| unsafe { GetForegroundWindow() }.0 as isize == main)
}

// --- what the panel calls -------------------------------------------------------

/// Show `path` (a page path desktop_view.js accepts) at `rect`: route the
/// client there now, in its window sized for the slot, and reveal it once
/// the page has drawn (`reveal`, after this returns: a hide that comes
/// meanwhile cancels it). `Ok(false)`: the desktop pages aren't available
/// (no client of Strata's own, no DevTools page, no window to embed): the
/// caller shows its web view.
pub async fn show(app: &AppHandle, path: &str, rect: ViewRect) -> Result<bool, String> {
    let started = Instant::now();
    let _ops = OPS.lock().await;
    if platform::login_handoff() {
        return Ok(false); // the client's window is up for the sign-in
    }
    let Some(cdp) = client(app).await else {
        return Ok(false);
    };
    if platform::user_shown() {
        // The user had the client up as itself; a page opened in Strata
        // takes it back, as if they had hidden it.
        platform::hide_spotify();
    }
    let open = format!(
        "(()=>{{const d=window.__strataDesk;if(!d)return null;d.crop(true);return d.open({});}})()",
        Value::from(path)
    );
    let host = ensure_host(app)?;
    let opened = if let Some(client_window) = embedded_in(host) {
        // The usual case: the window is in place, sized for the slot by the
        // last preload or show. Crop and route in one round trip.
        let opened = cdp.evaluate(&open).await;
        if let Some(dpr) = dpr_of(&opened) {
            desk().dpr = dpr;
        }
        place(app, host, client_window, rect, false);
        opened
    } else {
        // The first show: the crop, and the window taken and sized for the
        // slot and rendering (one hidden draws nothing until shown), so the
        // page lays out once, at its final size; then the route.
        let dpr = cdp
            .evaluate("(()=>{const d=window.__strataDesk;if(!d)return null;d.crop(true);return devicePixelRatio;})()")
            .await;
        let Some(dpr) = dpr.ok().and_then(|d| d.as_f64()).filter(|d| *d > 0.0) else {
            return Ok(false);
        };
        desk().dpr = dpr;
        let client_window = match embed(app, host, true) {
            Ok(window) => window,
            Err(e) => {
                eprintln!("[strata] desktop pages: {e}");
                uncrop(&cdp).await;
                return Ok(false);
            }
        };
        place(app, host, client_window, rect, false);
        cdp.evaluate(&open).await
    };
    match opened {
        Ok(opened) if opened["ok"] == true => {}
        other => {
            eprintln!("[strata] desktop pages: the client couldn't route ({other:?})");
            uncrop(&cdp).await;
            return Ok(false);
        }
    }
    let generation = {
        let mut d = desk();
        d.generation += 1;
        d.shown = true;
        d.revealed = false;
        d.rect = Some(rect);
        d.path = Some(path.to_string());
        d.generation
    };
    let app = app.clone();
    let path = path.to_string();
    tauri::async_runtime::spawn(async move {
        reveal(&app, &cdp, generation, &path, started).await;
    });
    Ok(true)
}

/// Reveal show `generation`'s page once it has drawn (or `DRAW_WAIT_MS` on),
/// unless a hide or a newer show came first.
async fn reveal(app: &AppHandle, cdp: &Cdp, generation: u64, path: &str, started: Instant) {
    let ready = cdp
        .evaluate(&format!(
            "window.__strataDesk?window.__strataDesk.ready({DRAW_WAIT_MS}):null"
        ))
        .await;
    // Embedded under another monitor's scale, the client may now draw at a
    // different ratio: the band follows.
    let dpr = dpr_of(&ready);
    let _ops = OPS.lock().await;
    let (host, client_window, rect) = {
        let mut d = desk();
        if d.generation != generation || !d.shown {
            return;
        }
        if let Some(dpr) = dpr {
            d.dpr = dpr;
        }
        d.revealed = true;
        (d.host, d.embedded.as_ref().map(|e| e.hwnd), d.rect)
    };
    let (Some(host), Some(client_window), Some(rect)) = (host, client_window, rect) else {
        return;
    };
    place(app, host, client_window, rect, true);
    focus_client(app, client_window);
    let how = match &ready {
        Ok(r) if r["drawn"] == true => format!("drawn in {} ms", r["ms"]),
        Ok(r) => format!("not drawn after {} ms", r["ms"]),
        Err(e) => format!("not known to be drawn: {e}"),
    };
    crate::spotify_view::diag(
        app,
        format_args!(
            "revealed {} {} ms after the show ({how})",
            crate::spotify_view::loggable(path),
            started.elapsed().as_millis()
        ),
    );
    let _ = app.emit_to("main", "spotify-view://shown", ());
}

/// The `dpr` a page call reported.
fn dpr_of(reply: &Result<Value, String>) -> Option<f64> {
    reply
        .as_ref()
        .ok()
        .and_then(|r| r["dpr"].as_f64())
        .filter(|d| d.is_finite() && *d > 0.0)
}

/// The client draws at a new scale (Strata's window moved to another
/// monitor, or the page was zoomed): the band above the page follows.
async fn rescale(app: &AppHandle, dpr: f64) {
    let _ops = OPS.lock().await;
    let (host, client_window, rect, revealed) = {
        let mut d = desk();
        d.dpr = dpr;
        if !d.shown {
            return;
        }
        (d.host, d.embedded.as_ref().map(|e| e.hwnd), d.rect, d.revealed)
    };
    if let (Some(host), Some(client_window), Some(rect)) = (host, client_window, rect) {
        place(app, host, client_window, rect, revealed);
    }
}

/// The crop off: the desktop pages aren't shown after all.
async fn uncrop(cdp: &Cdp) {
    let _ = cdp
        .evaluate("window.__strataDesk&&window.__strataDesk.crop(false)")
        .await;
}

/// Whether the desktop pages are what the panel shows now.
pub fn is_shown() -> bool {
    desk().shown
}

/// Follow the panel's slot (hidden still, before the reveal).
pub async fn set_bounds(app: &AppHandle, rect: ViewRect) {
    let _ops = OPS.lock().await;
    let (host, client_window, revealed) = {
        let mut d = desk();
        if !d.shown {
            return;
        }
        d.rect = Some(rect);
        (d.host, d.embedded.as_ref().map(|e| e.hwnd), d.revealed)
    };
    if let (Some(host), Some(client_window)) = (host, client_window) {
        place(app, host, client_window, rect, revealed);
    }
}

/// Hide the page: the host, with the client window inside it (still shown
/// there, see `place`), and any reveal still to come; a menu or dialog the
/// page has open is closed. The crop stays on, ready for the next show.
pub async fn hide() {
    let _ops = OPS.lock().await;
    let host = {
        let mut d = desk();
        d.shown = false;
        d.revealed = false;
        d.host
    };
    if let Some(cdp) = CLIENT.lock().await.as_ref().map(|(_, c)| c.clone()) {
        tauri::async_runtime::spawn(async move {
            let _ = cdp
                .evaluate("window.__strataDesk&&window.__strataDesk.dismiss()")
                .await;
        });
    }
    if let Some(host) = host {
        unsafe {
            let _ = SetWindowPos(
                hwnd(host),
                None,
                0,
                0,
                0,
                0,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE,
            );
        }
    }
}

/// Preload `paths` in the client, hidden (desktop_view.js `preload`), and
/// embed and size its window for the slot now, so the next show is only a
/// show. `false`: not available; the caller preloads its web view instead.
/// Also what warms a page the user is about to open (spotify_view.rs
/// `warm_spotify_view`).
pub async fn preload(app: &AppHandle, paths: &[String], rect: ViewRect) -> bool {
    let _ops = OPS.lock().await;
    if desk().shown {
        return true; // the panel is open: the page is the user's
    }
    if platform::login_handoff() || platform::user_shown() {
        return true; // the client is on screen as itself: nothing to do now
    }
    let Some(cdp) = client(app).await else {
        return false;
    };
    let Ok(host) = ensure_host(app) else {
        return false;
    };
    // Not a window on screen as itself (the user's to see): nothing now.
    let Ok(client) = embed(app, host, false) else {
        return true;
    };
    let script = format!(
        "(()=>{{const d=window.__strataDesk;if(!d)return null;d.crop(true);void d.preload({});return {{dpr:devicePixelRatio}};}})()",
        Value::from(paths.to_vec())
    );
    let reply = cdp.evaluate(&script).await;
    let Some(dpr) = dpr_of(&reply) else {
        return false;
    };
    desk().dpr = dpr;
    place(app, host, client, rect, false);
    true
}

/// Hand the client's window back as the hidden top-level window it was,
/// crop off, then `then` (which shows it to the user), under one lock: no
/// preload or warm can take the window back in between. For the "Spotify
/// app" toggle and the login handoff. Safe to call when nothing is
/// embedded.
pub async fn release_then<R>(then: impl FnOnce() -> R) -> R {
    let _ops = OPS.lock().await;
    release_locked().await;
    then()
}

/// `release_then`'s release, with `OPS` held.
async fn release_locked() {
    if let Some(cdp) = CLIENT.lock().await.as_ref().map(|(_, c)| c.clone()) {
        collapse_sidebar(&cdp).await;
        uncrop(&cdp).await;
    }
    release_now();
}

/// Put Spotify's library sidebar back the way the user had it (collapsed),
/// if the crop opened it (desktop_view.js `collapseTarget`): with real mouse
/// input, the only kind its control takes. At most an expanded library's
/// two steps (minimize, then collapse), each waited on.
async fn collapse_sidebar(cdp: &Cdp) {
    for _ in 0..3 {
        let target = cdp
            .evaluate("window.__strataDesk&&window.__strataDesk.collapseTarget?window.__strataDesk.collapseTarget():null")
            .await;
        let Some((x, y)) = target
            .ok()
            .and_then(|t| Some((t["x"].as_f64()?, t["y"].as_f64()?)))
        else {
            return;
        };
        for (kind, buttons) in [("mouseMoved", 0), ("mousePressed", 1), ("mouseReleased", 0)] {
            let _ = cdp
                .call(
                    "Input.dispatchMouseEvent",
                    json!({ "type": kind, "x": x, "y": y, "button": "left", "buttons": buttons, "clickCount": 1 }),
                )
                .await;
        }
        let _ = cdp
            .evaluate("window.__strataDesk.collapseSettled(1500)")
            .await;
    }
}

/// The window half of a release, synchronous: for the main window's close,
/// where nothing can be awaited. Leaves the crop on (the client is going away
/// with Strata, or `release_locked` turns it off). A client that isn't
/// responding is left where it is: the calls would wait on it, and on close
/// it goes with Strata.
pub fn release_now() {
    let (embedded, host) = {
        let mut d = desk();
        d.shown = false;
        d.revealed = false;
        (d.embedded.take(), d.host)
    };
    if let Some(host) = host {
        unsafe {
            let _ = ShowWindow(hwnd(host), SW_HIDE);
        }
    }
    let Some(e) = embedded else {
        return;
    };
    let sp = hwnd(e.hwnd);
    unsafe {
        if !IsWindow(Some(sp)).as_bool() || IsHungAppWindow(sp).as_bool() {
            return;
        }
        let _ = ShowWindow(sp, SW_HIDE);
        let _ = SetParent(sp, None);
        SetWindowLongW(sp, GWL_STYLE, e.style & !(WS_VISIBLE.0 as i32));
        SetWindowLongW(sp, GWL_EXSTYLE, e.ex_style);
        let mut placement = e.placement;
        if !e.was_visible {
            placement.showCmd = SW_HIDE.0 as u32;
        }
        let _ = SetWindowPlacement(sp, &placement);
        let _ = SetWindowPos(
            sp,
            None,
            0,
            0,
            0,
            0,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE,
        );
        if e.was_visible {
            let _ = ShowWindow(sp, SW_SHOWNOACTIVATE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_item_uri;

    #[test]
    fn only_track_and_episode_uris_pass() {
        assert!(is_item_uri("spotify:track:2x7MyWybabEz6Y6wvHuwGE"));
        assert!(is_item_uri("spotify:episode:4rOoJ6Egrf8K2IrywzwOMk"));
        assert!(!is_item_uri("spotify:album:1jpUMnKpRlng1OJN7LJauV"));
        assert!(!is_item_uri("spotify:track:"));
        assert!(!is_item_uri("spotify:track:abc\"x"));
        assert!(!is_item_uri("spotify:track:../x"));
        assert!(!is_item_uri(&format!("spotify:track:{}", "a".repeat(65))));
    }
}
