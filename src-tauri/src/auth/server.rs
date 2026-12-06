//! A tiny single-purpose HTTP server that catches the OAuth redirect on
//! 127.0.0.1. It parses `GET /callback?...` requests, shows the user a "you
//! can close this tab" page, and returns the authorization code.
//!
//! Deliberately dependency-light: this is not a general web server, just enough
//! HTTP to read one request line and write one response. Each connection is
//! served on its own task with a short deadline, so a stalled or junk
//! connection (any local process can open one) never blocks the real redirect.

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

use crate::error::Error;

/// Read + respond budget for one connection. The browser's redirect completes
/// in milliseconds; anything slower is not the callback.
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);

/// Bind the loopback listener. Done *before* opening the browser so there's no
/// race between the user finishing auth and us being ready to receive.
pub async fn bind(port: u16) -> Result<TcpListener, Error> {
    TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            Error::PortInUse(port)
        } else {
            e.into()
        }
    })
}

/// Wait (up to `timeout_secs`) for the redirect and return the auth `code`,
/// verifying `expected_state` matches.
pub async fn wait(
    listener: TcpListener,
    expected_state: &str,
    timeout_secs: u64,
) -> Result<String, Error> {
    match tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        accept_loop(listener, expected_state),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(Error::Timeout),
    }
}

/// Accept connections until one produces a definitive outcome: a code with
/// the right state, or an error callback with the right state. Everything
/// else (junk, probes, wrong state) is answered and ignored.
async fn accept_loop(listener: TcpListener, expected_state: &str) -> Result<String, Error> {
    let expected_state: Arc<str> = expected_state.into();
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                // A failed accept (a reset while queued, say) is that
                // connection's problem, not the login's: keep waiting. The
                // pause keeps a persistently failing socket from spinning.
                let Ok((stream, _)) = accepted else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let expected_state = expected_state.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let served = tokio::time::timeout(
                        CONNECTION_TIMEOUT,
                        serve(stream, &expected_state),
                    );
                    if let Ok(Some(outcome)) = served.await {
                        // Full = another connection already won; drop ours.
                        let _ = tx.try_send(outcome);
                    }
                });
            }
            Some(outcome) = rx.recv() => return outcome,
        }
    }
}

/// Serve one connection. `Some` only for a definitive outcome.
async fn serve(mut stream: TcpStream, expected_state: &str) -> Option<Result<String, Error>> {
    let target = read_request_target(&mut stream).await.ok()?; // junk connection

    // Request line looks like: "GET /callback?code=...&state=... HTTP/1.1"
    let path_and_query = target.split_whitespace().nth(1).unwrap_or("/");

    let url = match Url::parse(&format!("http://127.0.0.1{path_and_query}")) {
        Ok(u) => u,
        Err(_) => {
            respond(&mut stream, "404 Not Found", "Not found").await;
            return None;
        }
    };

    if url.path() != "/callback" {
        // Browsers probe /favicon.ico etc. — ignore anything but /callback.
        respond(&mut stream, "404 Not Found", "Not found").await;
        return None;
    }

    let (mut code, mut state, mut err) = (None, None, None);
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => err = Some(v.into_owned()),
            _ => {}
        }
    }

    // The state check comes FIRST, on every path — otherwise any local page
    // can abort a pending login with a drive-by
    // `fetch("http://127.0.0.1:8888/callback?error=x")` (or `?code=x`).
    if state.as_deref() != Some(expected_state) {
        respond_page(
            &mut stream,
            "400 Bad Request",
            "Not this login",
            "Security check failed (state mismatch). You can close this tab.",
        )
        .await;
        return None;
    }

    if let Some(e) = err {
        respond_page(
            &mut stream,
            "200 OK",
            "Authorization failed",
            &format!("Spotify reported: {e}. You can close this tab."),
        )
        .await;
        return Some(Err(Error::AuthDenied(e)));
    }

    match code {
        Some(c) => {
            respond_page(
                &mut stream,
                "200 OK",
                "Connected to Strata",
                "You're all set — you can close this tab and return to Strata.",
            )
            .await;
            Some(Ok(c))
        }
        None => {
            respond(&mut stream, "400 Bad Request", "Missing code").await;
            None
        }
    }
}

/// Read just far enough to capture the HTTP request line (up to the first CRLF).
async fn read_request_target(stream: &mut TcpStream) -> Result<String, Error> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find(&buf, b"\r\n") {
            return Ok(String::from_utf8_lossy(&buf[..pos]).into_owned());
        }
        if buf.len() > 8192 {
            break; // request line implausibly long — give up
        }
    }
    Err(Error::Other("malformed HTTP request".into()))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

async fn respond(stream: &mut TcpStream, status_line: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
}

async fn respond_page(stream: &mut TcpStream, status_line: &str, heading: &str, message: &str) {
    let (heading, message) = (escape_html(heading), escape_html(message));
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{heading}</title>\
<style>body{{font-family:system-ui,sans-serif;background:#0e0e10;color:#e8e8ea;\
display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}}\
.card{{text-align:center;max-width:26rem;padding:2rem}}h1{{font-size:1.4rem;margin:0 0 .5rem}}\
p{{color:#a1a1a8;line-height:1.5}}</style></head>\
<body><div class=\"card\"><h1>{heading}</h1><p>{message}</p></div></body></html>"
    );
    respond(stream, status_line, &body).await;
}

/// Escape text for an HTML text node or attribute (the OAuth `error` value is
/// attacker-influenced on the wire even though it needs the right state).
fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}
