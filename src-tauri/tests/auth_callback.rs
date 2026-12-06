//! Offline tests for the OAuth loopback callback server: what it must survive
//! (any local process can connect to it) and what it must never emit.
//! Run: cargo test --manifest-path src-tauri/Cargo.toml --test auth_callback
#![allow(dead_code)]

#[path = "../src/auth/server.rs"]
mod callback;
#[path = "../src/error.rs"]
mod error;

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

const STATE: &str = "expected-synthetic-state";

async fn start(
    timeout_secs: u64,
) -> (
    std::net::SocketAddr,
    JoinHandle<Result<String, error::Error>>,
) {
    let listener = callback::bind(0).await.unwrap();
    let addr = listener.local_addr().unwrap();
    (
        addr,
        tokio::spawn(callback::wait(listener, STATE, timeout_secs)),
    )
}

/// Send one request line and read the whole response.
async fn request(addr: std::net::SocketAddr, target: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream
        .write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    response
}

fn status_line(response: &str) -> &str {
    response.lines().next().unwrap_or("")
}

// --- S05: a wrong-state success callback is rejected, the login keeps waiting

#[tokio::test]
async fn wrong_state_code_is_rejected_and_the_real_callback_still_succeeds() {
    let (addr, task) = start(5).await;

    let response = request(addr, "/callback?code=forged&state=wrong").await;
    assert_eq!(status_line(&response), "HTTP/1.1 400 Bad Request");
    assert!(
        !task.is_finished(),
        "wrong-state callback must not end the wait"
    );

    let response = request(addr, &format!("/callback?code=synthetic&state={STATE}")).await;
    assert_eq!(status_line(&response), "HTTP/1.1 200 OK");
    assert_eq!(task.await.unwrap().unwrap(), "synthetic");
}

#[tokio::test]
async fn wrong_state_error_is_rejected_and_the_real_callback_still_succeeds() {
    let (addr, task) = start(5).await;

    let response = request(addr, "/callback?error=access_denied&state=wrong").await;
    assert_eq!(status_line(&response), "HTTP/1.1 400 Bad Request");
    assert!(!task.is_finished());

    let response = request(addr, &format!("/callback?code=synthetic&state={STATE}")).await;
    assert_eq!(status_line(&response), "HTTP/1.1 200 OK");
    assert_eq!(task.await.unwrap().unwrap(), "synthetic");
}

// --- S06: a silent connection does not block a later valid callback --------

#[tokio::test]
async fn stalled_connection_does_not_block_a_valid_callback() {
    let (addr, task) = start(30).await;
    let _silent = TcpStream::connect(addr).await.unwrap();
    // Accept order is arrival order: the silent socket is served first.
    let mut partial = TcpStream::connect(addr).await.unwrap();
    partial.write_all(b"GET /callb").await.unwrap(); // never finishes its line

    let response = tokio::time::timeout(
        Duration::from_secs(2),
        request(addr, &format!("/callback?code=synthetic&state={STATE}")),
    )
    .await
    .expect("valid callback answered promptly");
    assert_eq!(status_line(&response), "HTTP/1.1 200 OK");
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("login completed promptly")
            .unwrap()
            .unwrap(),
        "synthetic"
    );
}

#[tokio::test]
async fn overlong_request_line_is_ignored_and_the_wait_continues() {
    let (addr, task) = start(5).await;
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(&vec![b'a'; 9000]).await.unwrap();
    let mut response = String::new();
    // The server may close with bytes unread (a reset, not EOF) — either way
    // it must not answer.
    let _ = stream.read_to_string(&mut response).await;
    assert_eq!(response, "", "no response to junk beyond the 8 KiB cap");
    assert!(!task.is_finished());

    let response = request(addr, &format!("/callback?code=synthetic&state={STATE}")).await;
    assert_eq!(status_line(&response), "HTTP/1.1 200 OK");
    assert_eq!(task.await.unwrap().unwrap(), "synthetic");
}

#[tokio::test]
async fn overall_login_timeout_still_applies() {
    let (_addr, task) = start(1).await;
    assert!(matches!(task.await.unwrap(), Err(error::Error::Timeout)));
}

// --- S07: dynamic content is escaped; responses carry a CSP ---------------

#[tokio::test]
async fn oauth_error_is_html_escaped_and_reported() {
    let (addr, task) = start(5).await;
    let response = request(
        addr,
        &format!("/callback?error=%3Cb%3Emarker%3C%2Fb%3E&state={STATE}"),
    )
    .await;

    assert!(
        !response.contains("<b>marker</b>"),
        "markup leaked: {response}"
    );
    assert!(response.contains("&lt;b&gt;marker&lt;/b&gt;"), "{response}");
    assert!(
        response.contains("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'"),
        "{response}"
    );
    match task.await.unwrap() {
        Err(error::Error::AuthDenied(e)) => assert_eq!(e, "<b>marker</b>"),
        other => panic!("expected AuthDenied, got {other:?}"),
    }
}

#[tokio::test]
async fn success_and_rejection_pages_carry_a_csp() {
    let (addr, task) = start(5).await;
    let rejected = request(addr, "/callback?code=x&state=%3Cscript%3E").await;
    assert!(rejected.contains("Content-Security-Policy: default-src 'none'"));
    assert!(!rejected.contains("<script>"));

    let probe = request(addr, "/favicon.ico").await;
    assert_eq!(status_line(&probe), "HTTP/1.1 404 Not Found");
    assert!(probe.contains("Content-Security-Policy: default-src 'none'"));

    let ok = request(addr, &format!("/callback?code=synthetic&state={STATE}")).await;
    assert!(ok.contains("Content-Security-Policy: default-src 'none'"));
    assert_eq!(task.await.unwrap().unwrap(), "synthetic");
}

/// `bind` rejects a port already in use with a readable message.
#[tokio::test]
async fn bind_reports_port_in_use() {
    let taken = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = taken.local_addr().unwrap().port();
    let err = callback::bind(port).await.unwrap_err();
    assert!(err.to_string().contains("already in use"), "{err}");
}
