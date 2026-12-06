use serde::{Deserialize, Serialize};

/// `client_id` is stored alongside so a refresh doesn't depend on re-reading
/// config.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: String,
    /// Already includes a safety margin.
    pub expires_at: u64,
    pub scope: String,
    pub client_id: String,
}

impl Tokens {
    pub fn is_expired(&self) -> bool {
        now_unix() >= self.expires_at
    }

    /// On refresh, Spotify may omit a new refresh token: `prev_refresh` carries
    /// the old one forward in that case.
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
