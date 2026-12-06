//! Spotify Web API client.
//!
//! `mod.rs` holds the shared plumbing — a reused HTTP client and authorized
//! request helpers with automatic single-retry on 401. Endpoints live in
//! `player` (playback/transport/devices/queue) and `library`
//! (playlists/saved). Data shapes live in `models`.

pub mod models;

mod library;
mod player;

pub use library::*;
pub use models::*;
pub use player::*;

use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;

use crate::auth;
use crate::error::Error;

const API_BASE: &str = "https://api.spotify.com/v1";

/// Tests point the client at a local fake API and skip the keychain.
#[cfg(test)]
static TEST_API_BASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
#[cfg(test)]
static TEST_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn api_base() -> &'static str {
    #[cfg(test)]
    if let Some(base) = TEST_API_BASE.get() {
        return base;
    }
    API_BASE
}

/// One process-wide rate-limit cooldown: the instant until which Spotify's
/// last `Retry-After` asks us to stay quiet. Every request path (sync poll,
/// queue/device pollers, transport commands) checks it, so a user action
/// cannot re-trip the limit a poller just hit.
fn cooldown() -> &'static Mutex<Option<Instant>> {
    static COOLDOWN: Mutex<Option<Instant>> = Mutex::new(None);
    &COOLDOWN
}

/// How much of the current rate-limit cooldown is left; `None` when requests
/// may be sent.
pub fn rate_limit_remaining() -> Option<Duration> {
    let until = (*cooldown().lock().unwrap())?;
    until
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
}

/// One process-wide HTTP client so connections are pooled across calls.
/// The timeout matters: without one, a black-holed connection (sleep/resume,
/// Wi-Fi switch) hangs the sync loop for minutes with a stale track on screen.
fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .expect("reqwest client")
    })
}

async fn token() -> Result<String, Error> {
    #[cfg(test)]
    if let Some(t) = TEST_TOKEN.get() {
        return Ok(t.clone());
    }
    auth::valid_access_token()
        .await?
        .ok_or(Error::NotLoggedIn)
}

/// Run an authorized request, retrying once with a force-refreshed token if the
/// first attempt returns 401. `build` must be re-runnable (it's called up to
/// twice), so it takes the client + a fresh token each time. During a
/// rate-limit cooldown nothing is sent: the call fails fast with the time
/// left, exactly as a fresh 429 would.
async fn execute<F>(build: F) -> Result<reqwest::Response, Error>
where
    F: Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
{
    if let Some(left) = rate_limit_remaining() {
        return Err(Error::RateLimited(left.as_millis().div_ceil(1000) as u64));
    }
    let access = token().await?;
    let resp = build(http(), &access).send().await?;

    let resp = if resp.status() == StatusCode::UNAUTHORIZED {
        match auth::force_refresh(&access).await? {
            Some(fresh) => build(http(), &fresh).send().await?,
            None => resp,
        }
    } else {
        resp
    };

    ok_or_err(resp).await
}

async fn ok_or_err(resp: reqwest::Response) -> Result<reqwest::Response, Error> {
    let status = resp.status();
    if status.is_success() {
        Ok(resp)
    } else if status == StatusCode::TOO_MANY_REQUESTS {
        // Start the shared cooldown and surface the Retry-After so callers
        // can show it instead of re-requesting into the rate-limit window.
        let secs = resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse().ok())
            .unwrap_or(5);
        *cooldown().lock().unwrap() = Some(Instant::now() + Duration::from_secs(secs));
        Err(Error::RateLimited(secs))
    } else {
        let body = resp.text().await.unwrap_or_default();
        Err(Error::Status(status.as_u16(), body))
    }
}

/// GET a JSON body and deserialize it.
async fn api_get<T: DeserializeOwned>(path: &str, query: &[(&str, &str)]) -> Result<T, Error> {
    let url = format!("{}{path}", api_base());
    let resp = execute(|c, t| c.get(&url).bearer_auth(t).query(query)).await?;
    Ok(resp.json::<T>().await?)
}

/// GET a JSON body that may be `204 No Content` (e.g. nothing playing).
async fn api_get_opt<T: DeserializeOwned>(
    path: &str,
    query: &[(&str, &str)],
) -> Result<Option<T>, Error> {
    let url = format!("{}{path}", api_base());
    let resp = execute(|c, t| c.get(&url).bearer_auth(t).query(query)).await?;
    if resp.status() == StatusCode::NO_CONTENT {
        return Ok(None);
    }
    // Spotify quirk: `/me/player` occasionally answers 200 with an empty body
    // instead of 204. That's "nothing playing", not an error.
    let text = resp.text().await?;
    if text.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(serde_json::from_str(&text)?))
}

/// Send a mutating request (PUT/POST) that returns no useful body. Empty-body
/// calls set `Content-Length: 0`, which some Spotify player endpoints require.
async fn api_send(
    method: Method,
    path: &str,
    query: &[(&str, &str)],
    body: Option<serde_json::Value>,
) -> Result<(), Error> {
    let url = format!("{}{path}", api_base());
    execute(|c, t| {
        let rb = c.request(method.clone(), &url).bearer_auth(t).query(query);
        match &body {
            Some(b) => rb.json(b),
            None => rb.header(reqwest::header::CONTENT_LENGTH, 0),
        }
    })
    .await?;
    Ok(())
}

/// `GET /me` — the authenticated user's profile. Goes through `execute` so a
/// stale token gets the one refresh-and-retry like every other call.
pub async fn get_me() -> Result<UserProfile, Error> {
    #[derive(serde::Deserialize)]
    struct RawUser {
        id: String,
        display_name: Option<String>,
        product: Option<String>,
        images: Option<Vec<Image>>,
    }

    let raw: RawUser = api_get("/me", &[]).await?;
    Ok(UserProfile {
        id: raw.id,
        display_name: raw.display_name,
        product: raw.product,
        image_url: raw.images.and_then(|i| i.into_iter().next()).map(|i| i.url),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    const RESP_429: &str = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\n\
                            Content-Length: 0\r\nConnection: close\r\n\r\n";
    const RESP_200: &str = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                            Content-Length: 2\r\nConnection: close\r\n\r\n{}";

    /// A local HTTP server answering one scripted response per connection
    /// (`Connection: close`, so connections == requests) and counting them.
    async fn fake_api(responses: Vec<&'static str>) -> (String, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            for resp in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                counter.fetch_add(1, Ordering::SeqCst);
                let mut head = [0u8; 4096];
                let _ = stream.read(&mut head).await;
                stream.write_all(resp.as_bytes()).await.unwrap();
                let _ = stream.shutdown().await;
            }
        });
        (base, hits)
    }

    // Real time on purpose: the request goes over a real loopback socket, and
    // tokio's paused clock auto-advances past the client timeout whenever the
    // runtime waits on I/O. One test owns the process-wide cooldown and the
    // API/token overrides; a second scenario would race it.
    #[tokio::test]
    async fn rate_limit_cooldown_is_shared_and_fails_fast() {
        let (base, hits) = fake_api(vec![RESP_429, RESP_200]).await;
        TEST_API_BASE.set(base).unwrap();
        TEST_TOKEN.set("synthetic-access-token".into()).unwrap();
        assert!(rate_limit_remaining().is_none());

        let first = api_get::<serde_json::Value>("/me/player/queue", &[]).await;
        assert!(matches!(first, Err(Error::RateLimited(1))), "{first:?}");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let left = rate_limit_remaining().expect("cooldown started by the 429");
        assert!(left <= Duration::from_secs(1));

        // A different caller inside the cooldown: refused before any I/O.
        let second = api_get::<serde_json::Value>("/me/player/devices", &[]).await;
        assert!(matches!(second, Err(Error::RateLimited(1))), "{second:?}");
        assert_eq!(hits.load(Ordering::SeqCst), 1, "no request during cooldown");

        tokio::time::sleep(left + Duration::from_millis(50)).await;
        assert!(rate_limit_remaining().is_none());
        let third = api_get::<serde_json::Value>("/me/player/devices", &[]).await;
        assert!(third.is_ok(), "{third:?}");
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }
}
