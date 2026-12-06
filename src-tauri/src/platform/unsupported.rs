//! Fallback adapter for platforms not yet implemented (macOS, Linux). The app
//! still builds and runs there; only OS-specific actions are unavailable.

use super::{Launch, PlatformAdapter};
use crate::error::Error;

pub struct UnsupportedPlatform;

impl PlatformAdapter for UnsupportedPlatform {
    fn name(&self) -> &'static str {
        "unsupported"
    }

    fn is_spotify_installed(&self) -> bool {
        false
    }

    fn launch_spotify(&self) -> Result<Launch, Error> {
        Err(Error::Other(
            "this platform is not supported yet".into(),
        ))
    }

    fn open_uri(&self, _uri: &str) -> Result<(), Error> {
        Err(Error::Other(
            "this platform is not supported yet".into(),
        ))
    }
}
