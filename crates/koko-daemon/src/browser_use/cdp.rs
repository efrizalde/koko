//! One DevTools connection to the agent browser, shared by every tab. Commands and events of all
//! tabs travel over it, told apart by session id (`flatten`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use futures::{Stream, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

/// Longest one command may take. Navigation and page waits are bounded by their callers.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// Events waiting to be handled. A page that floods the connection slows the browser down, not the daemon.
const EVENT_QUEUE: usize = 1024;
/// Largest message read from the browser: a full-page picture, base64.
const MAX_MESSAGE: usize = 64 << 20;

#[derive(Debug)]
pub(super) struct Event {
    pub session: Option<String>,
    pub method: String,
    pub params: Value,
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;

pub(super) struct Cdp {
    out: mpsc::UnboundedSender<String>,
    pending: Pending,
    next: AtomicU64,
    closed: watch::Receiver<bool>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

impl Cdp {
    /// Over the pipes the browser was started with: no other process can reach it, and it ends with the daemon.
    #[cfg(unix)]
    pub(super) fn over_pipes(
        commands: tokio::net::unix::pipe::Sender,
        answers: tokio::net::unix::pipe::Receiver,
    ) -> (Arc<Self>, mpsc::Receiver<Event>) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let (out, mut outbox) = mpsc::unbounded_channel::<String>();
        let mut commands = commands;
        tokio::spawn(async move {
            while let Some(text) = outbox.recv().await {
                let mut line = text.into_bytes();
                line.push(0);
                if commands.write_all(&line).await.is_err() {
                    break;
                }
            }
        });
        let answers = futures::stream::unfold(BufReader::with_capacity(256 * 1024, answers), |mut answers| async move {
            let mut line = Vec::new();
            let read = (&mut answers).take(MAX_MESSAGE as u64).read_until(0, &mut line).await.unwrap_or(0);
            // Without its end mark the message was cut off, by the browser's end or by the limit.
            (read > 0 && line.pop() == Some(0)).then_some((line, answers))
        });
        Self::listen(out, answers)
    }

    /// Over a loopback socket, where the browser cannot take pipes.
    #[cfg(not(unix))]
    pub(super) async fn connect(url: &str) -> Result<(Arc<Self>, mpsc::Receiver<Event>)> {
        use futures::SinkExt;
        use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = tokio_tungstenite::connect_async_with_config(url, Some(config), true).await?;
        let (mut sink, stream) = socket.split();
        let (out, mut outbox) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(text) = outbox.recv().await {
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let answers = stream
            .take_while(|frame| std::future::ready(frame.is_ok()))
            .filter_map(|frame| std::future::ready(frame.ok().map(|frame| frame.into_data().to_vec())));
        Ok(Self::listen(out, answers))
    }

    fn listen(
        out: mpsc::UnboundedSender<String>,
        answers: impl Stream<Item = Vec<u8>> + Send + 'static,
    ) -> (Arc<Self>, mpsc::Receiver<Event>) {
        let (events, inbox) = mpsc::channel(EVENT_QUEUE);
        let (close, closed) = watch::channel(false);
        let pending: Pending = Arc::default();
        let waiting = pending.clone();
        tokio::spawn(async move {
            let mut answers = std::pin::pin!(answers);
            while let Some(answer) = answers.next().await {
                let Ok(mut message) = serde_json::from_slice::<Value>(&answer) else { continue };
                if let Some(id) = message["id"].as_u64() {
                    if let Some(reply) = locked(&waiting).remove(&id) {
                        // The browser's own error text can quote the page, so only its code goes on.
                        let _ = reply.send(match message.get("error") {
                            Some(error) => Err(anyhow!("the browser refused the command ({})", error["code"].as_i64().unwrap_or_default())),
                            None => Ok(message["result"].take()),
                        });
                    }
                    continue;
                }
                let event = Event {
                    session: message["sessionId"].as_str().map(str::to_owned),
                    method: message["method"].as_str().unwrap_or_default().to_owned(),
                    params: message["params"].take(),
                };
                if events.send(event).await.is_err() {
                    break;
                }
            }
            let _ = close.send(true);
            // Everyone still waiting hears at once that the browser is gone.
            locked(&waiting).clear();
        });
        (Arc::new(Self { out, pending, next: AtomicU64::new(0), closed }), inbox)
    }

    pub(super) fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    /// Send without waiting for the answer. Safe from the event loop, which must never wait on one.
    pub(super) fn send(&self, session: Option<&str>, method: &str, params: Value) {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let _ = self.out.send(frame(id, session, method, params));
    }

    pub(super) async fn call(&self, session: Option<&str>, method: &str, params: Value) -> Result<Value> {
        self.call_within(session, method, params, CALL_TIMEOUT).await
    }

    pub(super) async fn call_within(&self, session: Option<&str>, method: &str, params: Value, limit: Duration) -> Result<Value> {
        if self.is_closed() {
            bail!("the browser closed");
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (reply, answer) = oneshot::channel();
        locked(&self.pending).insert(id, reply);
        if self.out.send(frame(id, session, method, params)).is_err() {
            locked(&self.pending).remove(&id);
            bail!("the browser closed");
        }
        match tokio::time::timeout(limit, answer).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(anyhow!("the browser closed")),
            Err(_) => {
                locked(&self.pending).remove(&id);
                Err(anyhow!("the page did not answer in {} s", limit.as_secs()))
            }
        }
    }
}

fn frame(id: u64, session: Option<&str>, method: &str, params: Value) -> String {
    match session {
        Some(session) => json!({ "id": id, "sessionId": session, "method": method, "params": params }),
        None => json!({ "id": id, "method": method, "params": params }),
    }
    .to_string()
}
