//! Token model and the raw shape of Spotify's token endpoint responses.

use serde::{Deserialize, Serialize};

/// Tokens as we persist them. `expires_at` is an absolute unix timestamp so we
/// can cheaply decide when to refresh. `client_id` is stored alongside so a
/// refresh doesn't depend on re-reading config.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: String,
    /// Unix seconds after which the access token should be treated as expired
    /// (already includes a safety margin).
    pub expires_at: u64,
    pub scope: String,
    pub client_id: String,
}

impl Tokens {
    pub fn is_expired(&self) -> bool {
        now_unix() >= self.expires_at
    }

    /// Build from a token-endpoint response. On refresh, Spotify may omit a new
    /// refresh token — `prev_refresh` carries the old one forward in that case.
    pub fn from_response(r: TokenResponse, client_id: &str, prev_refresh: Option<&str>) -> Self {
        let refresh_token = r
            .refresh_token
            .or_else(|| prev_refresh.map(|s| s.to_string()))
            .unwrap_or_default();

        // Refresh 60s early to avoid racing the expiry.
        let expires_at = now_unix() + r.expires_in.saturating_sub(60);

        Tokens {
            access_token: r.access_token,
            refresh_token,
            expires_at,
            scope: r.scope.unwrap_or_default(),
            client_id: client_id.to_string(),
        }
    }
}

/// Raw JSON returned by `POST /api/token` for both grant types.
#[derive(Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    #[allow(dead_code)]
    pub token_type: String,
    pub scope: Option<String>,
    pub expires_in: u64,
    pub refresh_token: Option<String>,
}

pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
