//! PKCE (RFC 7636) helpers for the Authorization Code flow.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

pub struct Pkce {
    /// Secret kept locally and sent at the token-exchange step.
    pub verifier: String,
    /// SHA-256 hash of the verifier, sent in the authorize URL.
    pub challenge: String,
}

/// Generate a fresh verifier/challenge pair. The verifier is 64 random bytes
/// base64url-encoded (~86 chars, within the 43–128 range the spec allows).
pub fn generate() -> Pkce {
    let mut bytes = [0u8; 64];
    OsRng.fill_bytes(&mut bytes);
    let verifier = URL_SAFE_NO_PAD.encode(bytes);

    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(hasher.finalize());

    Pkce { verifier, challenge }
}

/// Opaque random `state` value for CSRF protection on the redirect.
pub fn random_state() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}
