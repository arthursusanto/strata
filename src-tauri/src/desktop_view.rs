//! The client window stays a child once embedded (re-embedding costs up to
//! 60 ms of `SetParent`). It is handed back as a hidden top-level window
//! (`release_then`) before Strata's window goes away: a child dies with its
//! parent.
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

const SCRIPT: &str = include_str!("desktop_view.js");

const SIGNAL_BINDING: &str = "__strataSignal";

/// The band at the top of the cropped page (CSS px of the client) that holds
/// its native window buttons; the window sits that far up, out of view.
const BAND_CSS_PX: f64 = 64.0;

/// The page's corner radius in Strata's window px: spotify-view.css
/// `--sp-page-r`, which the panel's glass frame is drawn around.
const CORNER_PX: f64 = 6.0;

/// Spotify's page background, behind the client until it paints.
const BACKGROUND: COLORREF = COLORREF(0x0012_1212);

const DRAW_WAIT_MS: u32 = 3000;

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
    shown: bool,
    revealed: bool,
    generation: u64,
    rect: Option<ViewRect>,
    path: Option<String>,
    host_size: (i32, i32),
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

fn on_event(app: &AppHandle, method: &str, params: &Value) {
    match method {
        "Runtime.bindingCalled" if params["name"] == SIGNAL_BINDING => {
            let Ok(signal) =
                serde_json::from_str::<Value>(params["payload"].as_str().unwrap_or(""))
            else {
                return;
            };
            if !desk().shown {
                return;
            }
            let event = match signal["kind"].as_str() {
                Some("close") => "spotify-view://close",
                Some("back") => "spotify-view://back",
                Some("forward") => "spotify-view://forward",
                Some("search") => "spotify-view://search",
                Some("played") => {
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

fn is_item_uri(uri: &str) -> bool {
    ["spotify:track:", "spotify:episode:"].iter().any(|kind| {
        uri.strip_prefix(kind).is_some_and(|id| {
            !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric())
        })
    })
}

/// A reloaded interface is a new document, on Spotify's home page. Its
/// router is up a few hundred ms after its load event.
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

unsafe extern "system" fn host_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

static CLASS_REGISTERED: AtomicBool = AtomicBool::new(false);

fn main_hwnd(app: &AppHandle) -> Option<isize> {
    app.get_window("main")?.hwnd().ok().map(|h| h.0 as isize)
}

/// Created on the main thread, which pumps its messages.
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

/// A child left "minimized" never paints. Visibility is changed only by
/// showing (`place`): a visibility bit flipped by a style write tells the
/// client nothing.
const NOT_A_CHILD: i32 = (WS_POPUP.0
    | WS_CAPTION.0
    | WS_THICKFRAME.0
    | WS_SYSMENU.0
    | WS_MINIMIZEBOX.0
    | WS_MAXIMIZEBOX.0
    | WS_MINIMIZE.0
    | WS_MAXIMIZE.0) as i32;

fn embedded_in(host: isize) -> Option<isize> {
    let window = desk().embedded.as_ref()?.hwnd;
    let alive = unsafe { IsWindow(Some(hwnd(window))) }.as_bool();
    let ours = unsafe { GetParent(hwnd(window)) }.is_ok_and(|p| p.0 as isize == host);
    (alive && ours).then_some(window)
}

/// A minimized window neither resizes nor paints, so one is first restored
/// off-screen, without activation.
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

static APP: OnceLock<AppHandle> = OnceLock::new();

static SUMMONS: Mutex<Option<(u32, isize)>> = Mutex::new(None);

/// The client brings its own window forward when the user launches Spotify
/// again (its single-instance hand-off) or opens a `spotify:` link, and
/// Windows reports it as a foreground change to that window, child or not
/// (seen 2026-11-12). The hook is out of context, so its events arrive on
/// the thread that set it: Strata's main thread.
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

/// The client window is always shown inside the host, hidden or not:
/// Chromium keeps a window it last saw shown rendering (its occlusion
/// tracking follows Strata's top-level window). A hidden client paints a new
/// page only once shown, 100 to 300 ms later (measured 2026-11-12). The cost
/// is the client's idle rendering of a page that doesn't change: 0.4% of a
/// core, as against 0.5% hidden.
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

/// On the main thread, whose input queue the client's is attached to while
/// it is a child.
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

pub async fn show(app: &AppHandle, path: &str, rect: ViewRect) -> Result<bool, String> {
    let started = Instant::now();
    let _ops = OPS.lock().await;
    if platform::login_handoff() {
        return Ok(false);
    }
    let Some(cdp) = client(app).await else {
        return Ok(false);
    };
    if platform::user_shown() {
        platform::hide_spotify();
    }
    let open = format!(
        "(()=>{{const d=window.__strataDesk;if(!d)return null;d.crop(true);return d.open({});}})()",
        Value::from(path)
    );
    let host = ensure_host(app)?;
    let opened = if let Some(client_window) = embedded_in(host) {
        let opened = cdp.evaluate(&open).await;
        if let Some(dpr) = dpr_of(&opened) {
            desk().dpr = dpr;
        }
        place(app, host, client_window, rect, false);
        opened
    } else {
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

fn dpr_of(reply: &Result<Value, String>) -> Option<f64> {
    reply
        .as_ref()
        .ok()
        .and_then(|r| r["dpr"].as_f64())
        .filter(|d| d.is_finite() && *d > 0.0)
}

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

async fn uncrop(cdp: &Cdp) {
    let _ = cdp
        .evaluate("window.__strataDesk&&window.__strataDesk.crop(false)")
        .await;
}

pub fn is_shown() -> bool {
    desk().shown
}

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

pub async fn preload(app: &AppHandle, paths: &[String], rect: ViewRect) -> bool {
    let _ops = OPS.lock().await;
    if desk().shown {
        return true;
    }
    if platform::login_handoff() || platform::user_shown() {
        return true;
    }
    let Some(cdp) = client(app).await else {
        return false;
    };
    let Ok(host) = ensure_host(app) else {
        return false;
    };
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

/// The release and `then` run under one lock: no preload or warm can take
/// the window back in between.
pub async fn release_then<R>(then: impl FnOnce() -> R) -> R {
    let _ops = OPS.lock().await;
    release_locked().await;
    then()
}

async fn release_locked() {
    if let Some(cdp) = CLIENT.lock().await.as_ref().map(|(_, c)| c.clone()) {
        collapse_sidebar(&cdp).await;
        uncrop(&cdp).await;
    }
    release_now();
}

/// With real mouse input, the only kind the sidebar's control takes.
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

/// Synchronous: for the main window's close, where nothing can be awaited. A
/// client that isn't responding is left where it is: the calls would wait on
/// it.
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
