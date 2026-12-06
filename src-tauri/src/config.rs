//! The Client ID is a *public* PKCE client identifier, not a secret.

use crate::error::Error;
use crate::KEYRING_SERVICE;

const CLIENT_ID_ACCOUNT: &str = "spotify-client-id";
const ENV_VAR: &str = "STRATA_SPOTIFY_CLIENT_ID";

pub fn client_id() -> Option<String> {
    if let Ok(v) = std::env::var(ENV_VAR) {
        let v = v.trim();
        if !v.is_empty() {
            return Some(v.to_string());
        }
    }
    let entry = keyring::Entry::new(KEYRING_SERVICE, CLIENT_ID_ACCOUNT).ok()?;
    match entry.get_password() {
        Ok(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => None,
    }
}

pub fn set_client_id(id: &str) -> Result<(), Error> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, CLIENT_ID_ACCOUNT)?;
    entry.set_password(id.trim())?;
    Ok(())
}

/// A Spotify Client ID: 32 hex characters, as the developer dashboard shows it.
pub fn is_valid_client_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}
