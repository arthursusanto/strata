//! Managed hidden Spotify: launch, hide, and guaranteed teardown.
//!
//! Strata is the visible player; the real Spotify client runs as an invisible
//! background engine. Three mechanisms make that safe:
//!
//! 1. **Job object with `KILL_ON_JOB_CLOSE`.** The Spotify process tree is
//!    assigned to a job whose handle Strata holds for its whole life. The
//!    kernel closes handles on process death — normal exit *or crash* — so the
//!    hidden Spotify can never be orphaned. The spawn is `CREATE_SUSPENDED`
//!    until job assignment lands, otherwise CEF's early-forked children
//!    (crashpad, GPU, renderers) would escape the job.
//! 2. **Ownership = job membership.** The hide watchdog only ever touches
//!    windows of processes that are `IsProcessInJob` our job. A Spotify the
//!    user launched themselves can't be hidden or killed, even in races.
//!    When the job can't be used (tier 2) ownership is the process tree under
//!    the root we spawned, established by *identity* — PID plus creation
//!    time, acted on through open handles — never by a bare PID, which
//!    Windows recycles. See `owned_tree`.
//! 3. **A finite hide watchdog.** CEF creates its window seconds after spawn
//!    (later still if the updater runs first), so we poll-and-hide: 250 ms for
//!    the first 20 s, then 1 s until the deadline (~60 s), then stop. Deep
//!    links re-show the window, so `nudge_rehide` re-arms a short burst.
//!    Deliberately not infinite: if the user opens Spotify while ours is
//!    hidden, Spotify's single-instance signal re-shows *our* window — after
//!    the watchdog winds down we let them keep it (it still dies with Strata).
//!    A signed-out client's login window is hidden like any other, so
//!    `show_spotify_for_login` re-shows what was hidden and suspends hiding
//!    until `resume_managed_hiding`. The user can also ask to see the client
//!    (its own settings live only there): `raise_spotify` suspends hiding
//!    the same way until `hide_spotify`.

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{FILETIME, HANDLE, HWND, LPARAM, STILL_ACTIVE};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, GetProcessTimes, OpenProcess, ResumeThread,
    TerminateProcess, CREATE_SUSPENDED, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE, STARTF_USESHOWWINDOW, STARTUPINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetWindow, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, SetForegroundWindow, ShowWindow, GW_OWNER, SW_HIDE, SW_RESTORE,
};

use super::super::SpotifyWindow;
use crate::error::Error;

/// The tier-2 root: the Spotify we spawned. Holding `handle` keeps the
/// process object alive, so Windows cannot hand its PID to anyone else while
/// we track it; `created` is the identity we re-check before acting anyway.
struct Root {
    handle: OwnedHandle,
    pid: u32,
    created: u64,
}

impl Root {
    fn alive(&self) -> bool {
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(raw(&self.handle), &mut code) }.is_ok()
            && code == STILL_ACTIVE.0 as u32
    }
}

enum ManagedSpotify {
    /// Tier 1: job handle; closing it (drop) kills the whole tree.
    Job(OwnedHandle),
    /// Tier 2: no job — the tree is found and terminated by identity.
    Root(Root),
}

struct WatchState {
    running: bool,
    deadline: Instant,
    aggressive_until: Instant,
}

static MANAGED: Mutex<Option<ManagedSpotify>> = Mutex::new(None);
static WATCH: Mutex<Option<WatchState>> = Mutex::new(None);
/// Top-level windows the watchdog hid (HWNDs as integers, the type isn't
/// `Send`), so a login handoff can show exactly those.
static HIDDEN: Mutex<Vec<isize>> = Mutex::new(Vec::new());
/// Login handoff in progress: the user was shown the client to sign in, and
/// nothing may hide it until a device registers.
static HANDOFF: AtomicBool = AtomicBool::new(false);
/// The user asked to see Strata's own client (`raise_spotify`): nothing may
/// hide it until they tuck it away again (`hide_spotify`).
static USER_SHOWN: AtomicBool = AtomicBool::new(false);
/// The loopback DevTools port Strata's own client was launched with, so its
/// interface can be driven and shown inside Strata (desktop_view.rs). Only
/// ever a client Strata started: one the user started has no such port.
static DEBUG_PORT: Mutex<Option<u16>> = Mutex::new(None);

/// A free loopback port for the client's DevTools endpoint. Released before
/// the client binds it; a race for it in that gap only costs the desktop
/// pages (Strata then shows its web view instead).
fn free_port() -> Option<u16> {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .ok()
}

/// Hiding is suspended: a login handoff, or the user looking at Spotify.
fn hiding_suspended() -> bool {
    HANDOFF.load(Ordering::Acquire) || USER_SHOWN.load(Ordering::Acquire)
}

/// When Strata last opened a `spotify:` link itself: the client brings its
/// window forward for one, as for the user's own (desktop_view.rs tells them
/// apart by this).
static OWN_LINK: Mutex<Option<Instant>> = Mutex::new(None);

pub(super) fn note_own_link() {
    *lock(&OWN_LINK) = Some(Instant::now());
}

/// Strata opened a `spotify:` link in the last few seconds.
pub(crate) fn own_link_recent() -> bool {
    lock(&OWN_LINK).is_some_and(|at| at.elapsed() < Duration::from_secs(5))
}

/// A login handoff is under way: Strata's own client is on screen as itself
/// for the sign-in (desktop_view.rs leaves its window alone).
pub(crate) fn login_handoff() -> bool {
    HANDOFF.load(Ordering::Acquire)
}

/// The user asked to see Strata's own client as itself (the "Spotify app"
/// toggle, `show_spotify`), until they hide it again.
pub(crate) fn user_shown() -> bool {
    USER_SHOWN.load(Ordering::Acquire)
}

fn lock<'a, T>(m: &'a Mutex<T>) -> std::sync::MutexGuard<'a, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn raw(handle: &OwnedHandle) -> HANDLE {
    HANDLE(handle.as_raw_handle() as _)
}

// ---------------------------------------------------------------------------
// Process snapshot

/// One process as the ownership walk sees it. `created` is the kernel's
/// creation time (FILETIME ticks); together with `pid` it identifies a process
/// uniquely, where a PID alone is recycled the moment its process exits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Proc {
    pid: u32,
    ppid: u32,
    created: u64,
}

/// A snapshot entry with an open handle to the process it describes. The
/// handle keeps the process object — and with it the PID — reserved for as
/// long as it is held, so a later open of the same PID reaches the same
/// process, never whoever would otherwise have inherited the number.
struct Live {
    proc: Proc,
    handle: OwnedHandle,
}

/// (pid, parent pid) of every running Spotify.exe, straight from the table.
fn spotify_entries() -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let snap_owned = OwnedHandle::from_raw_handle(snap.0 as _);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let snap = raw(&snap_owned);
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(260);
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case("spotify.exe") {
                    out.push((entry.th32ProcessID, entry.th32ParentProcessID));
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
    }
    out
}

pub(super) fn spotify_already_running() -> bool {
    !spotify_entries().is_empty()
}

/// Whether a Spotify Strata launched is still running (verified ownership).
pub(super) fn managed_running() -> bool {
    !owned().is_empty()
}

fn filetime(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

/// Now, on the clock process creation times are stamped with.
fn filetime_now() -> u64 {
    const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    UNIX_EPOCH_FILETIME + (since.as_nanos() / 100) as u64
}

fn creation_time(handle: &OwnedHandle) -> Option<u64> {
    let mut created = FILETIME::default();
    let mut ignored = [FILETIME::default(); 3];
    unsafe {
        GetProcessTimes(
            raw(handle),
            &mut created,
            &mut ignored[0],
            &mut ignored[1],
            &mut ignored[2],
        )
    }
    .ok()?;
    Some(filetime(created))
}

/// Every running Spotify.exe, opened and identified. A process that can't be
/// opened or timed can't be verified, so it isn't listed — and so is never
/// ours. Because the parent link comes from the table but the identity from
/// the handle, a process created *after* the table was taken is a newcomer
/// that inherited a listed PID in between; it is dropped too.
fn spotify_procs() -> Vec<Live> {
    let taken = filetime_now();
    spotify_entries()
        .into_iter()
        .filter_map(|(pid, ppid)| {
            let handle =
                unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
            let handle = unsafe { OwnedHandle::from_raw_handle(handle.0 as _) };
            let created = creation_time(&handle)?;
            (created <= taken).then_some(Live {
                proc: Proc { pid, ppid, created },
                handle,
            })
        })
        .collect()
}

/// PIDs in `procs` that belong to the tree under the root we spawned.
///
/// The root counts only if the process at its PID is still the one we
/// created (same creation time). A descendant counts only if its parent is
/// ours *and* it was created after that parent: Windows keeps a stale parent
/// PID on orphans, so a process whose "parent" PID now belongs to a younger
/// process than itself is a reused-PID coincidence, not a child.
fn owned_tree(procs: &[Proc], root_pid: u32, root_created: u64) -> Vec<u32> {
    let Some(root) = procs
        .iter()
        .find(|p| p.pid == root_pid && p.created == root_created)
    else {
        return Vec::new();
    };
    let mut owned = vec![*root];
    loop {
        let before = owned.len();
        for p in procs {
            if owned.iter().any(|o| o.pid == p.pid) {
                continue;
            }
            let parent = owned.iter().find(|o| o.pid == p.ppid);
            if parent.is_some_and(|parent| p.created >= parent.created) {
                owned.push(*p);
            }
        }
        if owned.len() == before {
            break;
        }
    }
    owned.into_iter().map(|p| p.pid).collect()
}

/// Spotify processes we own, verified right now: inside our job (tier 1) or
/// in the identity-checked tree under our root (tier 2). "Ours" and "safe to
/// hide/kill" are the same test.
fn owned() -> Vec<Live> {
    let guard = lock(&MANAGED);
    let Some(managed) = guard.as_ref() else {
        return Vec::new();
    };
    let procs = spotify_procs();
    match managed {
        ManagedSpotify::Job(job) => procs
            .into_iter()
            .filter(|p| {
                let mut in_job = BOOL(0);
                unsafe { IsProcessInJob(raw(&p.handle), Some(raw(job)), &mut in_job) }.is_ok()
                    && in_job.as_bool()
            })
            .collect(),
        ManagedSpotify::Root(root) => {
            if !root.alive() {
                return Vec::new();
            }
            let table: Vec<Proc> = procs.iter().map(|p| p.proc).collect();
            let pids = owned_tree(&table, root.pid, root.created);
            procs
                .into_iter()
                .filter(|p| pids.contains(&p.proc.pid))
                .collect()
        }
    }
}

fn owned_pids() -> Vec<u32> {
    owned().iter().map(|p| p.proc.pid).collect()
}

// ---------------------------------------------------------------------------
// Hidden launch

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn identify(handle: OwnedHandle, pid: u32) -> Result<Root, Error> {
    let created =
        creation_time(&handle).ok_or_else(|| Error::Other("GetProcessTimes failed".into()))?;
    Ok(Root {
        handle,
        pid,
        created,
    })
}

/// Tier 1: job-managed hidden spawn. Any failure after process creation
/// degrades in place (resume anyway, keep the process handle for tier 2).
/// `debug_port`: open the client's DevTools endpoint on 127.0.0.1 there.
fn launch_in_job(exe: &Path, debug_port: Option<u16>) -> Result<ManagedSpotify, Error> {
    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null())
            .map_err(|e| Error::Other(format!("CreateJobObject failed: {e}")))?;
        let job = OwnedHandle::from_raw_handle(job.0 as _);
        let job_raw = raw(&job);

        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job_raw,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .map_err(|e| Error::Other(format!("SetInformationJobObject failed: {e}")))?;

        let exe_w = wide(exe.as_os_str());
        // Suppresses conventional early windows; CEF's real window is caught
        // by the watchdog. --minimized avoids the restored-window flash.
        let mut cmd_w = wide(std::ffi::OsStr::new(&format!(
            "\"{}\" --minimized{}",
            exe.display(),
            debug_switch(debug_port)
        )));
        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESHOWWINDOW,
            wShowWindow: SW_HIDE.0 as u16,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        CreateProcessW(
            PCWSTR(exe_w.as_ptr()),
            Some(PWSTR(cmd_w.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_SUSPENDED,
            None,
            PCWSTR::null(),
            &startup,
            &mut pi,
        )
        .map_err(|e| Error::Other(format!("CreateProcess failed: {e}")))?;

        let process = OwnedHandle::from_raw_handle(pi.hProcess.0 as _);
        let _thread_guard = OwnedHandle::from_raw_handle(pi.hThread.0 as _);

        let assigned = AssignProcessToJobObject(job_raw, raw(&process)).is_ok();
        // Resume regardless — a suspended zombie helps no one. If assignment
        // failed we just lose crash-coverage and terminate the tree on exit.
        ResumeThread(pi.hThread);

        if assigned {
            Ok(ManagedSpotify::Job(job))
        } else {
            eprintln!("[strata] job assignment failed; tracking Spotify by process identity");
            Ok(ManagedSpotify::Root(identify(process, pi.dwProcessId)?))
        }
    }
}

/// The command-line switch for `debug_port` (with its leading space), if any.
fn debug_switch(debug_port: Option<u16>) -> String {
    debug_port.map_or(String::new(), |port| {
        format!(" --remote-debugging-port={port}")
    })
}

pub(super) fn launch_hidden_managed(exe: &Path) -> Result<(), Error> {
    let debug_port = free_port();
    let managed = match launch_in_job(exe, debug_port) {
        Ok(m) => m,
        Err(e) => {
            // Tier 2 from the start: plain spawn, identity-tracked, no crash cover.
            eprintln!("[strata] managed spawn failed ({e}); falling back to plain spawn");
            let mut command = std::process::Command::new(exe);
            command.arg("--minimized");
            if let Some(port) = debug_port {
                command.arg(format!("--remote-debugging-port={port}"));
            }
            let child = command.spawn()?;
            let pid = child.id();
            ManagedSpotify::Root(identify(OwnedHandle::from(child), pid)?)
        }
    };
    // A fresh client starts hidden: a handoff or "shown" left over from one
    // that has since exited (the user closed its window) no longer applies,
    // and its window handles are dead.
    HANDOFF.store(false, Ordering::Release);
    USER_SHOWN.store(false, Ordering::Release);
    lock(&HIDDEN).clear();
    *lock(&MANAGED) = Some(managed);
    *lock(&DEBUG_PORT) = debug_port;
    ensure_watchdog(Duration::from_secs(20), Duration::from_secs(60));
    Ok(())
}

// ---------------------------------------------------------------------------
// Hide watchdog

unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut (Vec<u32>, Vec<isize>));
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if ctx.0.contains(&pid) && IsWindowVisible(hwnd).as_bool() {
        let _ = ShowWindow(hwnd, SW_HIDE);
        ctx.1.push(hwnd.0 as isize);
    }
    BOOL(1)
}

/// Hide every visible top-level window owned by `pids`. Returns what it hid.
fn hide_windows_of(pids: Vec<u32>) -> Vec<isize> {
    if pids.is_empty() {
        return Vec::new();
    }
    let mut ctx: (Vec<u32>, Vec<isize>) = (pids, Vec::new());
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut _ as isize));
    }
    ctx.1
}

/// One watchdog tick: hide, and remember what was hidden — unless hiding is
/// suspended. Checked under the `HIDDEN` lock so a handoff (or a show)
/// starting mid-tick either sees the flag or takes this tick's windows.
fn hide_tick() {
    let mut hidden = lock(&HIDDEN);
    if !hiding_suspended() {
        hidden.extend(hide_windows_of(owned_pids()));
    }
}

/// Arm (or extend) the watchdog: aggressive 250 ms ticks until `aggressive`,
/// 1 s ticks until `total`. Spawns the thread only if one isn't running.
fn ensure_watchdog(aggressive: Duration, total: Duration) {
    let now = Instant::now();
    let mut watch = lock(&WATCH);
    let spawn_thread = match watch.as_mut() {
        Some(w) if w.running => {
            w.deadline = w.deadline.max(now + total);
            w.aggressive_until = w.aggressive_until.max(now + aggressive);
            false
        }
        _ => {
            *watch = Some(WatchState {
                running: true,
                deadline: now + total,
                aggressive_until: now + aggressive,
            });
            true
        }
    };
    drop(watch);

    if spawn_thread {
        std::thread::spawn(|| loop {
            // Decide to exit while holding the lock so a concurrent nudge
            // either extends us or spawns a fresh thread — never neither.
            let sleep_for = {
                let managed = lock(&MANAGED).is_some();
                let mut watch = lock(&WATCH);
                let Some(w) = watch.as_mut() else { break };
                let now = Instant::now();
                if now >= w.deadline || !managed {
                    w.running = false;
                    break;
                }
                if now < w.aggressive_until {
                    Duration::from_millis(250)
                } else {
                    Duration::from_secs(1)
                }
            };
            hide_tick();
            std::thread::sleep(sleep_for);
        });
    }
}

/// Re-arm a short aggressive hide burst (deep links re-show the window).
/// Ignored while hiding is suspended — the window is meant to be seen.
pub(super) fn nudge_rehide(burst: Duration) {
    if hiding_suspended() {
        return;
    }
    let managed = lock(&MANAGED).is_some();
    if managed {
        ensure_watchdog(burst, burst.max(Duration::from_secs(8)));
    }
}

/// Re-show the windows the watchdog hid, each re-checked to still belong to
/// a Spotify we own. The caller has suspended hiding first.
fn restore_hidden() {
    let hidden = std::mem::take(&mut *lock(&HIDDEN));
    let ours = owned_pids();
    for hwnd in hidden {
        let hwnd = HWND(hwnd as _);
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if ours.contains(&pid) {
            unsafe {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
}

/// Start a login handoff: suspend hiding and re-show what the watchdog hid.
pub(crate) fn show_spotify_for_login() {
    HANDOFF.store(true, Ordering::Release);
    restore_hidden();
}

/// End a login handoff: hide the managed client again with a short burst
/// (unless the user is looking at it).
pub(crate) fn resume_managed_hiding() {
    if HANDOFF.swap(false, Ordering::AcqRel) {
        nudge_rehide(Duration::from_secs(4));
    }
}

/// Whether a top-level window is an app's main window: visible, titled and
/// unowned. Spotify's CEF window carries a title; its helper windows don't.
fn is_main_window(visible: bool, title_len: i32, owned_by_another: bool) -> bool {
    visible && title_len > 0 && !owned_by_another
}

unsafe extern "system" fn main_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut (Vec<u32>, Vec<isize>));
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if ctx.0.contains(&pid) {
        // `GetWindowTextW` reads another process's caption without messaging
        // it (documented), so a hung Spotify can't stall this; two slots are
        // enough to tell "titled" from "untitled".
        let mut title = [0u16; 2];
        if is_main_window(
            IsWindowVisible(hwnd).as_bool(),
            GetWindowTextW(hwnd, &mut title),
            GetWindow(hwnd, GW_OWNER).is_ok_and(|owner| !owner.is_invalid()),
        ) {
            ctx.1.push(hwnd.0 as isize);
        }
    }
    BOOL(1)
}

/// The main windows of `pids`, in z-order (topmost first).
fn main_windows_of(pids: Vec<u32>) -> Vec<HWND> {
    if pids.is_empty() {
        return Vec::new();
    }
    let mut ctx: (Vec<u32>, Vec<isize>) = (pids, Vec::new());
    unsafe {
        let _ = EnumWindows(Some(main_windows_cb), LPARAM(&mut ctx as *mut _ as isize));
    }
    ctx.1.into_iter().map(|h| HWND(h as _)).collect()
}

/// Bring the running Spotify's window up for the user. Strata's own client
/// is un-hidden and stays visible until `hide_spotify`; a Spotify the user
/// started is only restored and brought forward (its windows are found by
/// process name: raising a window is harmless, unlike hiding or killing).
/// Returns whether a window is up — false when nothing runs, or when the
/// client has no window to show (closed to the tray).
pub(super) fn raise_spotify() -> bool {
    let ours = owned_pids();
    let pids = if ours.is_empty() {
        spotify_entries().into_iter().map(|(pid, _)| pid).collect()
    } else {
        USER_SHOWN.store(true, Ordering::Release);
        restore_hidden();
        ours
    };
    let windows = main_windows_of(pids);
    unsafe {
        for &hwnd in &windows {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
        }
        if let Some(&front) = windows.first() {
            let _ = SetForegroundWindow(front);
        }
    }
    !windows.is_empty()
}

/// The DevTools port of Strata's own client, while it runs.
pub(crate) fn managed_debug_port() -> Option<u16> {
    if owned_pids().is_empty() {
        return None;
    }
    *lock(&DEBUG_PORT)
}

unsafe extern "system" fn client_window_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut (Vec<u32>, Option<isize>));
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if ctx.0.contains(&pid) {
        let mut class = [0u16; 32];
        let len = GetClassNameW(hwnd, &mut class).max(0) as usize;
        let mut title = [0u16; 2];
        if String::from_utf16_lossy(&class[..len]) == "Chrome_WidgetWin_1"
            && GetWindowTextW(hwnd, &mut title) > 0
            && !GetWindow(hwnd, GW_OWNER).is_ok_and(|owner| !owner.is_invalid())
        {
            ctx.1 = Some(hwnd.0 as isize);
            return BOOL(0);
        }
    }
    BOOL(1)
}

/// The main window of Strata's own client, shown or hidden: its titled,
/// unowned Chromium top-level window. `None` once it isn't top-level (Strata
/// holds it inside its own window: desktop_view.rs keeps that handle).
pub(crate) fn managed_main_window() -> Option<isize> {
    let pids = owned_pids();
    if pids.is_empty() {
        return None;
    }
    let mut ctx: (Vec<u32>, Option<isize>) = (pids, None);
    unsafe {
        let _ = EnumWindows(Some(client_window_cb), LPARAM(&mut ctx as *mut _ as isize));
    }
    ctx.1
}

/// Hide Strata's own client again now (unless a login handoff needs it seen).
/// A Spotify the user started owns nothing here, so nothing happens to it.
pub(crate) fn hide_spotify() -> SpotifyWindow {
    USER_SHOWN.store(false, Ordering::Release);
    hide_tick();
    spotify_window()
}

/// What the "Spotify app" toggle shows: running, Strata's own, on screen.
pub(crate) fn spotify_window() -> SpotifyWindow {
    let ours = owned_pids();
    let managed = !ours.is_empty();
    let shown = managed
        && main_windows_of(ours)
            .into_iter()
            .any(|hwnd| !unsafe { IsIconic(hwnd) }.as_bool());
    SpotifyWindow {
        running: managed || spotify_already_running(),
        managed,
        shown,
    }
}

// ---------------------------------------------------------------------------
// Teardown

/// Called on `RunEvent::Exit`. Tier 1 is a formality (dropping the job handle
/// kills the tree, and the kernel would do it anyway); tier 2 terminates the
/// tree through handles verified this instant — never a bare PID.
pub(crate) fn on_app_exit() {
    let victims = owned();
    let managed = lock(&MANAGED).take();
    if let Some(ManagedSpotify::Root(root)) = managed {
        // The root first, through the handle held since the spawn: a browser
        // root that outlives its renderers respawns them, and a respawn would
        // fall outside the verified snapshot.
        let _ = unsafe { TerminateProcess(raw(&root.handle), 1) };
        for victim in &victims {
            // `victim.handle` pins the PID (see `Live`), so this reaches the
            // verified process even if it has exited meanwhile.
            let Ok(handle) = (unsafe { OpenProcess(PROCESS_TERMINATE, false, victim.proc.pid) })
            else {
                continue;
            };
            let handle = unsafe { OwnedHandle::from_raw_handle(handle.0 as _) };
            let _ = unsafe { TerminateProcess(raw(&handle), 1) };
        }
    }
    // A job handle drops here → KILL_ON_JOB_CLOSE terminates the tree.
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, created: u64) -> Proc {
        Proc { pid, ppid, created }
    }

    #[test]
    fn owns_the_tree_under_the_verified_root() {
        let table = [
            proc(100, 1, 1000),   // our root
            proc(101, 100, 1010), // renderer
            proc(102, 101, 1020), // grandchild
            proc(103, 100, 1000), // spawned in the same tick as the root
            proc(200, 7, 900),    // the user's own Spotify
            proc(201, 200, 950),  // ...and its child
        ];
        let mut owned = owned_tree(&table, 100, 1000);
        owned.sort_unstable();
        assert_eq!(owned, vec![100, 101, 102, 103]);
    }

    #[test]
    fn a_recycled_root_pid_owns_nothing() {
        // Our root died; something else now has PID 100, and a process even
        // claims it as parent.
        let table = [proc(100, 1, 5000), proc(101, 100, 5010)];
        assert!(owned_tree(&table, 100, 1000).is_empty());
        assert!(owned_tree(&[], 100, 1000).is_empty());
    }

    #[test]
    fn only_visible_titled_unowned_windows_are_main_windows() {
        assert!(is_main_window(true, 13, false));
        assert!(!is_main_window(false, 13, false)); // hidden (by us, or a helper)
        assert!(!is_main_window(true, 0, false)); // untitled CEF helper
        assert!(!is_main_window(true, 13, true)); // a dialog owned by the main window
    }

    #[test]
    fn a_descendant_older_than_its_parent_is_a_recycled_pid() {
        let table = [
            proc(100, 1, 1000),   // our root
            proc(101, 100, 800), // predates the root: its real parent was PID 100's previous holder
            proc(102, 101, 1020), // hangs off the impostor, so unproven too
            proc(103, 100, 1005), // genuine child
        ];
        let mut owned = owned_tree(&table, 100, 1000);
        owned.sort_unstable();
        assert_eq!(owned, vec![100, 103]);
    }
}
