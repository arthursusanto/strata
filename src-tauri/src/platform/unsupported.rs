use super::{Launch, PlatformAdapter};
use crate::error::Error;

pub struct UnsupportedPlatform;

impl PlatformAdapter for UnsupportedPlatform {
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
