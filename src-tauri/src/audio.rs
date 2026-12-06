//! By Windows design, EXCLUSIVE-mode streams (bit-perfect playback) bypass
//! the shared audio engine entirely: loopback then hears silence.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::AppHandle;

pub const ENERGY_EVENT: &str = "audio://energy";

static RUNNING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
/// Last failed capture attempt — the endpoint being held exclusively
/// (bit-perfect playback, error 0x8889000A) fails EVERY attempt, and the
/// sync loop pokes us every poll; don't respawn a doomed thread per second.
static LAST_FAIL: Mutex<Option<Instant>> = Mutex::new(None);
const RETRY_AFTER: Duration = Duration::from_secs(30);
/// The frontend integrates the meter over ~300 ms and follows it with a
/// 180 ms attack (src/ui/energyMath.ts) before the ink field (60Hz) reads
/// it, so ~15Hz samples are plenty; faster emission would only be IPC work
/// that the integration absorbs.
const SAMPLE_INTERVAL: Duration = Duration::from_millis(67);
/// Spotify follows a default change (Bluetooth headphones, the Sound
/// flyout); the endpoint captured before it then hears nothing of the music.
const DEFAULT_CHECK: Duration = Duration::from_secs(1);

fn note_failure() {
    *LAST_FAIL.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
}

fn note_success() {
    *LAST_FAIL.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub fn set_capturing(app: &AppHandle, on: bool) {
    if on {
        let fail = LAST_FAIL.lock().unwrap_or_else(|e| e.into_inner());
        if fail.is_some_and(|t| t.elapsed() < RETRY_AFTER) {
            return;
        }
    }
    let mut guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    match (&*guard, on) {
        (Some(flag), true) if flag.load(Ordering::Relaxed) => {}
        (_, true) => {
            let flag = Arc::new(AtomicBool::new(true));
            *guard = Some(flag.clone());
            #[cfg(windows)]
            {
                let app = app.clone();
                std::thread::spawn(move || win::capture_loop(app, flag));
            }
            #[cfg(not(windows))]
            let _ = app;
        }
        (Some(flag), false) => {
            flag.store(false, Ordering::Relaxed);
            *guard = None;
        }
        (None, false) => {}
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use serde::Serialize;
    use tauri::Emitter;
    use windows::core::Interface;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::Media::Multimedia::{
        KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    #[derive(Serialize, Clone)]
    struct Energy {
        level: f32,
    }

    pub(super) fn capture_loop(app: AppHandle, running: Arc<AtomicBool>) {
        if let Err(e) = unsafe { run(&app, &running) } {
            if counts_as_failure(&e) {
                eprintln!("[audio] loopback capture unavailable: {e}");
                super::note_failure();
            }
        }
        running.store(false, Ordering::Relaxed);
    }

    /// A captured endpoint that went away (unplugged, Bluetooth turned off)
    /// is a default change, not a broken capture: the new default deserves
    /// a capture now, not after the back-off.
    fn counts_as_failure(e: &windows::core::Error) -> bool {
        e.code() != AUDCLNT_E_DEVICE_INVALIDATED
    }

    fn still_default(captured: &[u16], current: windows::core::Result<Vec<u16>>) -> bool {
        current.is_ok_and(|id| id == captured)
    }

    unsafe fn endpoint_id(device: &IMMDevice) -> windows::core::Result<Vec<u16>> {
        let id = device.GetId()?;
        let wide = id.as_wide().to_vec();
        CoTaskMemFree(Some(id.0 as *const _));
        Ok(wide)
    }

    unsafe fn run(app: &AppHandle, running: &Arc<AtomicBool>) -> windows::core::Result<()> {
        let _com = ComGuard::init()?;

        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let captured = endpoint_id(&device)?;
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        let format = MixFormat(client.GetMixFormat()?);
        let base = std::ptr::read_unaligned(format.0);
        let channels = base.nChannels as usize;
        // 32-bit integer PCM has the same bit depth as float but cannot be
        // read as f32. Check the format tag (and extensible subformat), not
        // only wBitsPerSample.
        if base.wBitsPerSample != 32 || channels == 0 || !is_float_format(format.0, &base) {
            eprintln!("[audio] loopback capture unavailable: the mix format isn't 32-bit float");
            super::note_failure();
            return Ok(());
        }
        // 200ms device buffer (units of 100ns), event-less polling.
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            2_000_000,
            0,
            format.0,
            None,
        )?;
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        super::note_success();

        let mut checked = Instant::now();
        while running.load(Ordering::Relaxed) {
            std::thread::sleep(SAMPLE_INTERVAL);
            if checked.elapsed() >= DEFAULT_CHECK {
                checked = Instant::now();
                let current = enumerator
                    .GetDefaultAudioEndpoint(eRender, eConsole)
                    .and_then(|d| endpoint_id(&d));
                if !still_default(&captured, current) {
                    break;
                }
            }
            let mut sum_sq = 0f64;
            let mut samples = 0usize;
            while capture.GetNextPacketSize()? > 0 {
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                if !data.is_null() && frames > 0 {
                    let all =
                        std::slice::from_raw_parts(data as *const f32, frames as usize * channels);
                    for s in all {
                        sum_sq += (*s as f64) * (*s as f64);
                    }
                    samples += all.len();
                }
                capture.ReleaseBuffer(frames)?;
            }
            let level = if samples > 0 {
                (sum_sq / samples as f64).sqrt() as f32
            } else {
                0.0
            };
            let _ = app.emit(ENERGY_EVENT, &Energy { level });
        }

        let _ = client.Stop();
        Ok(())
    }

    unsafe fn is_float_format(format: *const WAVEFORMATEX, base: &WAVEFORMATEX) -> bool {
        if base.wFormatTag as u32 == WAVE_FORMAT_IEEE_FLOAT {
            return true;
        }
        const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xfffe;
        const EXTENSIBLE_BYTES: u16 = (std::mem::size_of::<WAVEFORMATEXTENSIBLE>()
            - std::mem::size_of::<WAVEFORMATEX>()) as u16;
        if base.wFormatTag != WAVE_FORMAT_EXTENSIBLE_TAG || base.cbSize < EXTENSIBLE_BYTES {
            return false;
        }
        let extensible = format.cast::<WAVEFORMATEXTENSIBLE>();
        let subformat = std::ptr::addr_of!((*extensible).SubFormat).read_unaligned();
        subformat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
    }

    /// GetMixFormat allocates with CoTaskMemAlloc; the caller owns the block.
    struct MixFormat(*mut WAVEFORMATEX);
    impl Drop for MixFormat {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }

    struct ComGuard;
    impl ComGuard {
        unsafe fn init() -> windows::core::Result<Self> {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            Ok(ComGuard)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    // Silence "unused import" on the Interface trait (used by GetService's
    // generic resolution on some windows-rs versions).
    #[allow(unused)]
    fn _assert_interface_used() {
        let _ = IAudioCaptureClient::IID;
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn base(tag: u16) -> WAVEFORMATEX {
            WAVEFORMATEX {
                wFormatTag: tag,
                nChannels: 2,
                nSamplesPerSec: 48_000,
                nAvgBytesPerSec: 384_000,
                nBlockAlign: 8,
                wBitsPerSample: 32,
                cbSize: 0,
            }
        }

        #[test]
        fn rejects_32_bit_integer_pcm() {
            let format = base(1);
            assert!(!unsafe { is_float_format(&format, &format) });
        }

        #[test]
        fn accepts_plain_and_extensible_float() {
            let plain = base(WAVE_FORMAT_IEEE_FLOAT as u16);
            assert!(unsafe { is_float_format(&plain, &plain) });

            let mut extensible = WAVEFORMATEXTENSIBLE {
                Format: base(0xfffe),
                ..Default::default()
            };
            extensible.Format.cbSize = (std::mem::size_of::<WAVEFORMATEXTENSIBLE>()
                - std::mem::size_of::<WAVEFORMATEX>())
                as u16;
            extensible.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
            let format = std::ptr::addr_of!(extensible.Format);
            let copied = unsafe { std::ptr::read_unaligned(format) };
            assert!(unsafe { is_float_format(format, &copied) });
        }
    }
}
