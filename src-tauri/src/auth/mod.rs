//! Every piece of work that ends by writing tokens (login, refresh, first
//! keychain read) captures the session *generation* when it reads the tokens
//! it acts on, and commits under `mutation_lock` only if the generation is
//! unchanged. `logout` and `cancel_login` bump the generation, so work that
//! started before them can never resurrect the old session or overwrite the
//! next account's.

mod pkce;
mod server;
mod store;
mod tokens;

use std::future::Future;
use std::sync::{Mutex, OnceLock};

use crate::error::Error;
use tokens::{TokenResponse, Tokens};

/// Generation and tokens live under one lock so a reader always sees a
/// consistent pair.
struct Session {
    generation: u64,
    tokens: Option<Tokens>,
    committed: u64,
}

fn session() -> &'static Mutex<Session> {
    static SESSION: OnceLock<Mutex<Session>> = OnceLock::new();
    SESSION.get_or_init(|| {
        Mutex::new(Session {
            generation: 0,
            tokens: None,
            committed: 0,
        })
    })
}

fn snapshot() -> (u64, Option<Tokens>) {
    let s = session().lock().unwrap();
    (s.generation, s.tokens.clone())
}

fn cache_set(tokens: Option<Tokens>) {
    session().lock().unwrap().tokens = tokens;
}

pub fn generation() -> u64 {
    session().lock().unwrap().generation
}

/// A commit holds it across its keychain write, so a logout can't be undone
/// by a write that was already in flight.
fn mutation_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Spotify rotates the refresh token on every use, so two concurrent
/// refreshes race: the loser POSTs an already-consumed token, gets
/// `invalid_grant`, and can clobber the keychain with a revoked pair.
fn refresh_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn is_invalid_grant(e: &Error) -> bool {
    matches!(e, Error::OAuth { error, .. } if error == "invalid_grant")
}

/// Keychain I/O is blocking (OS syscalls) — keep it off the async workers.
async fn load_store() -> Result<Option<Tokens>, Error> {
    tokio::task::spawn_blocking(store::load)
        .await
        .map_err(|e| Error::Other(format!("keychain task failed: {e}")))?
}

async fn save_store(tokens: Tokens) -> Result<Tokens, Error> {
    tokio::task::spawn_blocking(move || store::save(&tokens).map(|_| tokens))
        .await
        .map_err(|e| Error::Other(format!("keychain task failed: {e}")))?
}

async fn clear_store() -> Result<(), Error> {
    tokio::task::spawn_blocking(store::clear)
        .await
        .map_err(|e| Error::Other(format!("keychain task failed: {e}")))?
}

async fn current_tokens() -> Result<(u64, Option<Tokens>), Error> {
    let (generation, cached) = snapshot();
    if cached.is_some() {
        return Ok((generation, cached));
    }
    let loaded = load_store().await?;
    let _guard = mutation_lock().lock().await;
    let (now, cached) = snapshot();
    if cached.is_some() || now != generation {
        return Ok((now, cached));
    }
    cache_set(loaded.clone());
    Ok((generation, loaded))
}

async fn commit(generation: u64, tokens: Tokens) -> Result<Option<Tokens>, Error> {
    commit_at(generation, tokens, false).await.map(|c| c.map(|(t, _)| t))
}

/// A login's commit also opens a new generation, so refresh/load work that
/// started against the previous tokens (a dead session still being polled,
/// say) can no longer overwrite or clear it.
async fn commit_login(generation: u64, tokens: Tokens) -> Result<Option<u64>, Error> {
    commit_at(generation, tokens, true).await.map(|c| c.map(|(_, g)| g))
}

async fn commit_at(
    generation: u64,
    tokens: Tokens,
    new_session: bool,
) -> Result<Option<(Tokens, u64)>, Error> {
    let _guard = mutation_lock().lock().await;
    if self::generation() != generation {
        return Ok(None);
    }
    let tokens = save_store(tokens).await?;
    let mut s = session().lock().unwrap();
    s.tokens = Some(tokens.clone());
    if new_session {
        s.generation += 1;
    }
    s.committed = s.generation;
    Ok(Some((tokens, s.generation)))
}

async fn clear_session(generation: u64) {
    let _guard = mutation_lock().lock().await;
    {
        let mut s = session().lock().unwrap();
        if s.generation != generation {
            return;
        }
        s.generation += 1;
        s.tokens = None;
    }
    let _ = clear_store().await;
}

const AUTHORIZE_URL: &str = "https://accounts.spotify.com/authorize";

/// Must match the URI registered in the Spotify dashboard EXACTLY. Spotify
/// requires `127.0.0.1` (not `localhost`) for loopback.
const REDIRECT_URI: &str = "http://127.0.0.1:8888/callback";
const CALLBACK_PORT: u16 = 8888;
const LOGIN_TIMEOUT_SECS: u64 = 300;

const SCOPES: &str = "user-read-private \
user-read-playback-state user-modify-playback-state user-read-currently-playing \
playlist-read-private playlist-read-collaborative user-library-read";

/// `notify_waiters` (not `notify_one`) so a cancel with no login pending
/// doesn't bank a permit that would instantly abort the NEXT login attempt.
fn login_cancel() -> &'static tokio::sync::Notify {
    static CANCEL: OnceLock<tokio::sync::Notify> = OnceLock::new();
    CANCEL.get_or_init(tokio::sync::Notify::new)
}

pub fn cancel_login() {
    session().lock().unwrap().generation += 1;
    login_cancel().notify_waiters();
}

pub async fn run_login_flow(client_id: &str) -> Result<u64, Error> {
    // Both captured before anything slow: a `Notified` receives
    // `notify_waiters` from creation (not first poll), so a cancel that lands
    // while the port binds or the browser opens is not lost.
    let generation = generation();
    let cancelled = login_cancel().notified();
    let pkce = pkce::generate();
    let state = pkce::random_state();
    let auth_url = build_authorize_url(client_id, &pkce.challenge, &state);

    // Bind before opening the browser so we can't miss a fast redirect.
    let listener = server::bind(CALLBACK_PORT).await?;
    webbrowser::open(&auth_url).map_err(|e| Error::Browser(e.to_string()))?;

    let code = server::wait(listener, &state, LOGIN_TIMEOUT_SECS);
    complete_login(generation, cancelled, client_id, &pkce.verifier, code).await
}

async fn complete_login(
    generation: u64,
    cancelled: impl Future<Output = ()>,
    client_id: &str,
    verifier: &str,
    code: impl Future<Output = Result<String, Error>>,
) -> Result<u64, Error> {
    let code = tokio::select! {
        result = code => result?,
        _ = cancelled => {
            return Err(Error::Cancelled);
        }
    };
    let tokens = exchange_code(client_id, &code, verifier).await?;
    match commit_login(generation, tokens).await? {
        Some(new_generation) => Ok(new_generation),
        None => Err(Error::Cancelled),
    }
}

pub async fn discard_login(generation: u64) {
    let _guard = mutation_lock().lock().await;
    {
        let mut s = session().lock().unwrap();
        if s.committed != generation || s.tokens.is_none() {
            return;
        }
        s.generation += 1;
        s.tokens = None;
    }
    let _ = clear_store().await;
}

pub async fn valid_access_token() -> Result<Option<String>, Error> {
    let tokens = match current_tokens().await? {
        (_, Some(t)) => t,
        (_, None) => return Ok(None),
    };
    if !tokens.is_expired() {
        return Ok(Some(tokens.access_token));
    }

    let _guard = refresh_lock().lock().await;
    // Re-read under the lock: another task may have refreshed — or logged
    // out — while we waited.
    let (generation, current) = snapshot();
    let current = match current {
        Some(t) => t,
        None => return Ok(None),
    };
    if !current.is_expired() {
        return Ok(Some(current.access_token));
    }
    refresh_and_commit(generation, &current).await
}

pub async fn force_refresh(stale_access: &str) -> Result<Option<String>, Error> {
    let _guard = refresh_lock().lock().await;
    let (generation, tokens) = current_tokens().await?;
    let tokens = match tokens {
        Some(t) => t,
        None => return Ok(None),
    };
    if tokens.access_token != stale_access {
        return Ok(Some(tokens.access_token));
    }
    refresh_and_commit(generation, &tokens).await
}

/// Must be called under `refresh_lock`.
async fn refresh_and_commit(generation: u64, current: &Tokens) -> Result<Option<String>, Error> {
    match refresh(current).await {
        Ok(refreshed) => Ok(commit(generation, refreshed).await?.map(|t| t.access_token)),
        Err(e) if is_invalid_grant(&e) => {
            clear_session(generation).await;
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

pub async fn logout() -> Result<(), Error> {
    let _guard = mutation_lock().lock().await;
    {
        let mut s = session().lock().unwrap();
        s.generation += 1;
        s.tokens = None;
    }
    clear_store().await
}

fn build_authorize_url(client_id: &str, challenge: &str, state: &str) -> String {
    let mut url = url::Url::parse(AUTHORIZE_URL).expect("valid base URL");
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", REDIRECT_URI)
        .append_pair("scope", SCOPES)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", challenge)
        .append_pair("state", state);
    url.to_string()
}

async fn exchange_code(client_id: &str, code: &str, verifier: &str) -> Result<Tokens, Error> {
    let params = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", REDIRECT_URI),
        ("client_id", client_id),
        ("code_verifier", verifier),
    ];
    let response: TokenResponse = post_token(&params).await?;
    Ok(Tokens::from_response(response, client_id, None))
}

async fn refresh(current: &Tokens) -> Result<Tokens, Error> {
    let params = [
        ("grant_type", "refresh_token"),
        ("refresh_token", current.refresh_token.as_str()),
        ("client_id", current.client_id.as_str()),
    ];
    let response: TokenResponse = post_token(&params).await?;
    Ok(Tokens::from_response(
        response,
        &current.client_id,
        Some(&current.refresh_token),
    ))
}

#[cfg(not(test))]
async fn post_token(params: &[(&str, &str)]) -> Result<TokenResponse, Error> {
    // Explicit timeout: reqwest has none by default, and a black-holed
    // connection here would wedge every caller waiting on the refresh lock.
    const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    let client = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .expect("reqwest client")
    });
    let resp = client.post(TOKEN_URL).form(params).send().await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(token_error(status, &body));
    }

    Ok(resp.json::<TokenResponse>().await?)
}

#[cfg(test)]
async fn post_token(params: &[(&str, &str)]) -> Result<TokenResponse, Error> {
    let params: Vec<(String, String)> = params
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let pending = {
        let hook = tests::token_hook().lock().unwrap();
        hook.as_ref().expect("test installed a token hook")(params)
    };
    pending.await
}

/// Only a 4xx carrying an OAuth error body (RFC 6749 §5.2) is the endpoint's
/// verdict on the grant; a 5xx, a proxy error page, or anything else is
/// transient and must not log the user out.
fn token_error(status: u16, body: &str) -> Error {
    #[derive(serde::Deserialize)]
    struct OAuthError {
        error: String,
        error_description: Option<String>,
    }
    if (400..500).contains(&status) {
        if let Ok(e) = serde_json::from_str::<OAuthError>(body) {
            return Error::OAuth {
                status,
                error: e.error,
                description: e.error_description,
            };
        }
    }
    Error::Status(status, body.to_string())
}

#[cfg(test)]
mod tests {
    use std::pin::Pin;
    use std::sync::Arc;

    use tokio::sync::Notify;

    use super::*;

    type TokenFuture = Pin<Box<dyn Future<Output = Result<TokenResponse, Error>> + Send>>;
    type TokenHook = Box<dyn Fn(Vec<(String, String)>) -> TokenFuture + Send + Sync>;

    pub(super) fn token_hook() -> &'static Mutex<Option<TokenHook>> {
        static HOOK: OnceLock<Mutex<Option<TokenHook>>> = OnceLock::new();
        HOOK.get_or_init(|| Mutex::new(None))
    }

    /// Session, store, and hook are process-wide: tests run one at a time,
    /// each from a clean slate.
    async fn begin() -> tokio::sync::MutexGuard<'static, ()> {
        static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let guard = SERIAL.lock().await;
        *session().lock().unwrap() = Session {
            generation: 0,
            tokens: None,
            committed: 0,
        };
        store::reset();
        *token_hook().lock().unwrap() = None;
        guard
    }

    fn install_suspended_token_hook(
        reply: impl Fn() -> Result<TokenResponse, Error> + Send + Sync + 'static,
    ) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let (e, r) = (entered.clone(), release.clone());
        *token_hook().lock().unwrap() = Some(Box::new(move |_| {
            let (e, r) = (e.clone(), r.clone());
            let reply = reply();
            Box::pin(async move {
                e.notify_one();
                r.notified().await;
                reply
            })
        }));
        (entered, release)
    }

    fn tokens(tag: &str, expired: bool) -> Tokens {
        Tokens {
            access_token: format!("access-{tag}"),
            refresh_token: format!("refresh-{tag}"),
            expires_at: if expired { 0 } else { u64::MAX },
            scope: String::new(),
            client_id: "synthetic-client".into(),
        }
    }

    fn token_response(tag: &str) -> TokenResponse {
        TokenResponse {
            access_token: format!("access-{tag}"),
            token_type: "Bearer".into(),
            scope: None,
            expires_in: 3600,
            refresh_token: Some(format!("refresh-{tag}")),
        }
    }

    fn cached_access() -> Option<String> {
        snapshot().1.map(|t| t.access_token)
    }

    fn stored_access() -> Option<String> {
        store::load().unwrap().map(|t| t.access_token)
    }

    #[tokio::test]
    async fn refresh_completing_after_logout_is_discarded() {
        let _serial = begin().await;
        commit(generation(), tokens("old", true)).await.unwrap();
        let (entered, release) = install_suspended_token_hook(|| Ok(token_response("refreshed")));

        let refresh = tokio::spawn(valid_access_token());
        entered.notified().await;
        logout().await.unwrap();
        release.notify_one();

        assert!(refresh.await.unwrap().unwrap().is_none());
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);
    }

    #[tokio::test]
    async fn late_refresh_does_not_overwrite_the_next_login() {
        let _serial = begin().await;
        commit(generation(), tokens("old", true)).await.unwrap();
        let (entered, release) = install_suspended_token_hook(|| Ok(token_response("refreshed")));

        let refresh = tokio::spawn(valid_access_token());
        entered.notified().await;
        logout().await.unwrap();
        commit(generation(), tokens("new", false)).await.unwrap();
        release.notify_one();

        assert!(refresh.await.unwrap().unwrap().is_none());
        assert_eq!(cached_access().as_deref(), Some("access-new"));
        assert_eq!(stored_access().as_deref(), Some("access-new"));
    }

    #[tokio::test]
    async fn force_refresh_completing_after_logout_is_discarded() {
        let _serial = begin().await;
        commit(generation(), tokens("old", false)).await.unwrap();
        let (entered, release) = install_suspended_token_hook(|| Ok(token_response("refreshed")));

        let refresh = tokio::spawn(force_refresh("access-old"));
        entered.notified().await;
        logout().await.unwrap();
        release.notify_one();

        assert!(refresh.await.unwrap().unwrap().is_none());
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);
    }

    #[tokio::test]
    async fn store_load_completing_after_logout_is_discarded() {
        let _serial = begin().await;
        store::save(&tokens("old", false)).unwrap();
        let (entered, release) = store::hold_next_load();

        let load = tokio::spawn(valid_access_token());
        entered.await.unwrap();
        logout().await.unwrap();
        release.send(()).unwrap();

        assert!(load.await.unwrap().unwrap().is_none());
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);
    }

    #[tokio::test]
    async fn late_store_load_does_not_overwrite_the_next_login() {
        let _serial = begin().await;
        store::save(&tokens("old", false)).unwrap();
        let (entered, release) = store::hold_next_load();

        let load = tokio::spawn(valid_access_token());
        entered.await.unwrap();
        logout().await.unwrap();
        commit(generation(), tokens("new", false)).await.unwrap();
        release.send(()).unwrap();

        assert_eq!(load.await.unwrap().unwrap().as_deref(), Some("access-new"));
        assert_eq!(cached_access().as_deref(), Some("access-new"));
        assert_eq!(stored_access().as_deref(), Some("access-new"));
    }

    #[tokio::test]
    async fn revoked_refresh_does_not_clear_the_next_login() {
        let _serial = begin().await;
        commit(generation(), tokens("old", true)).await.unwrap();
        let (entered, release) = install_suspended_token_hook(|| {
            Err(Error::OAuth {
                status: 400,
                error: "invalid_grant".into(),
                description: None,
            })
        });

        let refresh = tokio::spawn(valid_access_token());
        entered.notified().await;
        logout().await.unwrap();
        commit(generation(), tokens("new", false)).await.unwrap();
        release.notify_one();

        assert!(refresh.await.unwrap().unwrap().is_none());
        assert_eq!(cached_access().as_deref(), Some("access-new"));
        assert_eq!(stored_access().as_deref(), Some("access-new"));
    }

    #[tokio::test]
    async fn revoked_refresh_clears_the_session() {
        let _serial = begin().await;
        commit(generation(), tokens("old", true)).await.unwrap();
        let (_, release) = install_suspended_token_hook(|| {
            Err(Error::OAuth {
                status: 400,
                error: "invalid_grant".into(),
                description: None,
            })
        });
        release.notify_one();

        assert!(valid_access_token().await.unwrap().is_none());
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);
    }

    #[tokio::test]
    async fn cancel_during_code_exchange_does_not_sign_in() {
        let _serial = begin().await;
        let (entered, release) = install_suspended_token_hook(|| Ok(token_response("late")));

        let login = tokio::spawn(complete_login(
            generation(),
            login_cancel().notified(),
            "synthetic-client",
            "verifier",
            std::future::ready(Ok("code".to_string())),
        ));
        entered.notified().await;
        cancel_login();
        release.notify_one();

        let err = login.await.unwrap().unwrap_err();
        assert_eq!(err.to_string(), "login cancelled");
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);
    }

    #[tokio::test]
    async fn late_login_does_not_overwrite_the_next_login() {
        let _serial = begin().await;
        let (entered, release) = install_suspended_token_hook(|| Ok(token_response("late")));

        let login = tokio::spawn(complete_login(
            generation(),
            login_cancel().notified(),
            "synthetic-client",
            "verifier",
            std::future::ready(Ok("code".to_string())),
        ));
        entered.notified().await;
        cancel_login();
        commit(generation(), tokens("new", false)).await.unwrap();
        release.notify_one();

        assert!(login.await.unwrap().is_err());
        assert_eq!(cached_access().as_deref(), Some("access-new"));
        assert_eq!(stored_access().as_deref(), Some("access-new"));
    }

    #[tokio::test]
    async fn login_opens_a_new_generation_so_older_work_cannot_touch_it() {
        let _serial = begin().await;
        let before = generation();
        let (_, release) = install_suspended_token_hook(|| Ok(token_response("fresh")));
        release.notify_one();
        let after = complete_login(
            before,
            login_cancel().notified(),
            "synthetic-client",
            "verifier",
            std::future::ready(Ok("code".to_string())),
        )
        .await
        .unwrap();
        assert_eq!(after, before + 1);
        assert_eq!(generation(), after);

        assert!(commit(before, tokens("stale", false)).await.unwrap().is_none());
        assert_eq!(cached_access().as_deref(), Some("access-fresh"));
        clear_session(before).await;
        assert_eq!(stored_access().as_deref(), Some("access-fresh"));
    }

    #[tokio::test]
    async fn cancel_after_the_commit_discards_the_stored_login() {
        let _serial = begin().await;
        let (_, release) = install_suspended_token_hook(|| Ok(token_response("fresh")));
        release.notify_one();
        let new_generation = complete_login(
            generation(),
            login_cancel().notified(),
            "synthetic-client",
            "verifier",
            std::future::ready(Ok("code".to_string())),
        )
        .await
        .unwrap();
        assert_eq!(stored_access().as_deref(), Some("access-fresh"));

        cancel_login();
        assert_ne!(generation(), new_generation);
        discard_login(new_generation).await;
        assert_eq!(cached_access(), None);
        assert_eq!(stored_access(), None);

        let g = generation();
        commit(g, tokens("next", false)).await.unwrap();
        discard_login(new_generation).await;
        assert_eq!(stored_access().as_deref(), Some("access-next"));
    }

    #[tokio::test]
    async fn cancel_before_the_wait_is_polled_still_aborts() {
        let _serial = begin().await;
        let cancelled = login_cancel().notified();
        cancel_login();

        let err = complete_login(
            generation(),
            cancelled,
            "synthetic-client",
            "verifier",
            std::future::pending(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_string(), "login cancelled");
        assert_eq!(cached_access(), None);
    }

    #[test]
    fn oauth_error_body_on_4xx_is_a_grant_verdict() {
        let e = token_error(
            400,
            r#"{"error":"invalid_grant","error_description":"Refresh token revoked"}"#,
        );
        assert!(is_invalid_grant(&e));
        assert!(matches!(
            &e,
            Error::OAuth { status: 400, description: Some(d), .. } if d == "Refresh token revoked"
        ));
    }

    #[test]
    fn oauth_looking_body_on_5xx_is_still_transient() {
        let e = token_error(500, r#"{"error":"server_error"}"#);
        assert!(matches!(e, Error::Status(500, _)));
    }

    #[test]
    fn non_oauth_4xx_body_is_transient() {
        let e = token_error(403, "<html>blocked by proxy</html>");
        assert!(matches!(e, Error::Status(403, _)));
    }
}
