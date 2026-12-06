use thiserror::Error;

/// One error type for the whole backend. Tauri commands convert this to a
/// String at the boundary so the frontend gets a readable message.
#[derive(Debug, Error)]
pub enum Error {
    #[error("network error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("secure storage error: {0}")]
    Keyring(#[from] keyring::Error),

    #[error("data error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("could not open the browser: {0}")]
    Browser(String),

    #[error("authorization was denied or failed: {0}")]
    AuthDenied(String),

    #[error("timed out waiting for Spotify authorization")]
    Timeout,

    /// The login's loopback callback port is taken by another program.
    #[error(
        "Port {0} is already in use — close the app using it (or a previous login attempt \
         still waiting in the background) and retry."
    )]
    PortInUse(u16),

    /// The user cancelled a pending login.
    #[error("login cancelled")]
    Cancelled,

    /// The token endpoint rejected the grant itself (a 4xx with an OAuth error
    /// body such as `invalid_grant`). Only this is a verdict on the session;
    /// 5xx and transport failures stay `Status`/`Http` so callers coast.
    #[error("token request rejected ({status}): {error}{}", .description.as_deref().map(|d| format!(" — {d}")).unwrap_or_default())]
    OAuth {
        status: u16,
        error: String,
        description: Option<String>,
    },

    #[error("Spotify is rate limiting (retry in {0}s)")]
    RateLimited(u64),

    /// Non-success API status, kept structured so callers can branch on the
    /// code (e.g. the 403 dev-tier playlist fallback) instead of string-
    /// matching the formatted message.
    #[error("Spotify API {0}: {1}")]
    Status(u16, String),

    /// No stored session (never logged in, logged out, or cleared after an
    /// `invalid_grant`). A verdict, not an outage: the sync loop reports the
    /// session as revoked rather than unreachable.
    #[error("not logged in")]
    NotLoggedIn,

    /// Spotify accepted a start (or resume), but playback never showed it.
    #[error("Spotify accepted the request, but it never started playing")]
    NotStarted,

    #[error("{0}")]
    Other(String),
}
