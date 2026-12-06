//! A small Chrome DevTools Protocol client for one page target: the Spotify
//! desktop client's interface (`xpui`), which Strata launches with a
//! loopback debugging port (platform `launch_in_job`) and steers from
//! `desktop_view.rs`. Only what that needs: commands with their replies, and
//! events handed to a callback. One websocket; a closed one is noticed
//! (`alive`) and the owner connects afresh. Dropping a `Cdp` closes it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

/// How long a command may take before it is given up on. The page answers
/// in milliseconds; a page that doesn't is hung or gone.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

pub struct Cdp {
    out: mpsc::UnboundedSender<Message>,
    pending: Pending,
    next: AtomicU64,
    alive: Arc<AtomicBool>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Cdp {
    /// Connect to the page target whose URL contains `url_part`, on the
    /// debugging port `port` (127.0.0.1 only). `on_event` gets every event
    /// (method, params) on the reader task.
    pub async fn connect(
        port: u16,
        url_part: &str,
        on_event: impl Fn(&str, &Value) + Send + Sync + 'static,
    ) -> Result<Cdp, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .no_proxy()
            .build()
            .map_err(|e| e.to_string())?;
        let targets: Value = client
            .get(format!("http://127.0.0.1:{port}/json"))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let ws_url = targets
            .as_array()
            .and_then(|list| {
                list.iter().find(|t| {
                    t["type"] == "page" && t["url"].as_str().is_some_and(|u| u.contains(url_part))
                })
            })
            .and_then(|t| t["webSocketDebuggerUrl"].as_str())
            .ok_or_else(|| format!("no {url_part} page on port {port}"))?
            .to_string();
        if !ws_url.starts_with(&format!("ws://127.0.0.1:{port}/")) {
            return Err("debugger URL isn't on the loopback port".to_string());
        }
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(2),
            tokio_tungstenite::connect_async(&ws_url),
        )
        .await
        .map_err(|_| "connecting to the debugger timed out".to_string())?
        .map_err(|e| e.to_string())?;
        let (mut sink, mut stream) = socket.split();
        let (out, mut out_rx) = mpsc::unbounded_channel::<Message>();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));

        // The writer ends when the `Cdp` is dropped (its sender with it), and
        // closes the socket then: the reader would otherwise keep the session
        // attached, its binding and events with it, alongside the next one.
        let writer_alive = alive.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(message) = out_rx.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
            writer_alive.store(false, Ordering::Release);
            let _ = sink.close().await;
        });

        let reader_pending = pending.clone();
        let reader_alive = alive.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(Ok(message)) = stream.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(id) = value["id"].as_u64() {
                    if let Some(reply) = lock(&reader_pending).remove(&id) {
                        let result = match value.get("error") {
                            Some(error) => Err(error["message"]
                                .as_str()
                                .unwrap_or("protocol error")
                                .to_string()),
                            None => Ok(value["result"].clone()),
                        };
                        let _ = reply.send(result);
                    }
                } else if let Some(method) = value["method"].as_str() {
                    on_event(method, &value["params"]);
                }
            }
            reader_alive.store(false, Ordering::Release);
            // Whoever still waits gets an answer now, not at the timeout.
            for (_, reply) in lock(&reader_pending).drain() {
                let _ = reply.send(Err("the debugger connection closed".to_string()));
            }
        });

        Ok(Cdp {
            out,
            pending,
            next: AtomicU64::new(1),
            alive,
        })
    }

    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if !self.alive() {
            return Err("the debugger connection is closed".to_string());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id, tx);
        let message = json!({ "id": id, "method": method, "params": params }).to_string();
        if self.out.send(Message::Text(message.into())).is_err() {
            lock(&self.pending).remove(&id);
            return Err("the debugger connection is closed".to_string());
        }
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("the debugger connection closed".to_string()),
            Err(_) => {
                lock(&self.pending).remove(&id);
                Err(format!("{method} timed out"))
            }
        }
    }

    /// `Runtime.evaluate`, awaiting a returned promise; the value, or the
    /// exception the page threw.
    pub async fn evaluate(&self, expression: &str) -> Result<Value, String> {
        let result = self
            .call(
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(details) = result.get("exceptionDetails") {
            return Err(details["exception"]["description"]
                .as_str()
                .or_else(|| details["text"].as_str())
                .unwrap_or("the page threw")
                .to_string());
        }
        Ok(result["result"]["value"].clone())
    }
}
