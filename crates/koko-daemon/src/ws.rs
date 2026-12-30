//! WebSocket transport: authenticate the upgrade, then run one JSON-RPC
//! connection with its own subscription set.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, FromRequestParts, Query, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures::{SinkExt, StreamExt};
use koko_protocol::*;
use serde_json::Value;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use crate::auth::{Principal, PrincipalKind, authenticate, principal_is_active};
use crate::network::peers::{self, Direction, FrameSink, PeerLink};
use crate::network::session::GRANT_PREFIX;
use crate::state::AppState;
use crate::{ws_deflate, ws_lanes};

/// The address a request came from, when the listener records it (`into_make_service_with_connect_info`).
/// Never rejects: tests that serve the router without connection info get `None`.
pub struct Peer(pub Option<std::net::SocketAddr>);

impl<S: Send + Sync> FromRequestParts<S> for Peer {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Peer(parts.extensions.get::<ConnectInfo<std::net::SocketAddr>>().map(|connection| connection.0)))
    }
}

pub async fn upgrade(
    State(state): State<AppState>,
    Peer(peer): Peer,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let (mut parts, _) = request.into_parts();
    // A client that offers permessage-deflate gets it (`ws_deflate`); machine sessions stay plain.
    let is_grant = headers
        .get(AUTH_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .is_some_and(|token| token.starts_with(GRANT_PREFIX));
    let deflate = if is_grant { None } else { ws_deflate::Upgrade::take(&mut parts, peer) };
    let ws = match deflate {
        Some(deflate) => ClientUpgrade::Deflate(deflate),
        None => match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
            Ok(ws) => ClientUpgrade::Plain(ws.max_message_size(MAX_INBOUND_MESSAGE_BYTES).max_frame_size(MAX_INBOUND_FRAME_BYTES)),
            Err(rejection) => return rejection.into_response(),
        },
    };
    if headers.contains_key(axum::http::header::ORIGIN) && crate::http::allowed_asset_origin(&headers).is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot connect").into_response();
    }
    let header_token = headers
        .get(AUTH_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .map(str::to_string);
    // A session grant from another machine (design §3.3). It is accepted from the header only, from
    // the address it was issued to, and only while that machine is a member. Device tokens are
    // `kyb_` plus random base64url, so about one in 4096 of them also starts with the grant prefix:
    // a token that is not a live grant is still tried as a device token.
    let grant =
        header_token.as_deref().filter(|token| token.starts_with(GRANT_PREFIX)).and_then(|token| state.network.grants.lookup(token));
    if let Some(grant) = grant {
        let from_origin = peer.is_some_and(|peer| peer.ip() == grant.origin_ip);
        let member = state.network.membership().is_some_and(|membership| membership.is_member(&grant.machine_id));
        if !from_origin || !member || !state.network.is_enabled() || state.shutdown.is_cancelled() {
            tracing::warn!(target: "koko::network::session", machine = %grant.machine_id, from_origin, member, "refused a session socket");
            return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
        }
        let label = state
            .network
            .membership()
            .and_then(|m| m.projection().entry(&grant.machine_id).map(|e| e.descriptor.name.clone()))
            .unwrap_or_default();
        let principal = Principal {
            token_id: grant.id,
            label,
            scopes: grant.scopes.clone(),
            kind: PrincipalKind::Machine { machine_id: grant.machine_id.clone(), origin_ip: grant.origin_ip },
            role: None,
            expires_at: None,
            allowed_machines: None,
            allowed_projects: None,
        };
        let ClientUpgrade::Plain(ws) = ws else {
            // Unreachable: a grant in the header never takes the deflate path above.
            return (StatusCode::BAD_REQUEST, "session sockets are not compressed").into_response();
        };
        return ws.on_upgrade(move |socket| run_machine(state, socket, principal));
    }
    if query.contains_key(AUTH_QUERY_PARAM) {
        let raw_param = query.get(AUTH_QUERY_PARAM).map(String::as_str).unwrap_or("");
        let redacted = crate::auth::redact_tokens(&format!("?{AUTH_QUERY_PARAM}={raw_param}"));
        tracing::warn!(query = %redacted, "rejected WS upgrade carrying bearer token in query string");
        return (
            StatusCode::UNAUTHORIZED,
            "bearer tokens in URL query parameters are not accepted; use Authorization header or a single-use /session ticket",
        )
            .into_response();
    }
    let authentication = if let Some(ticket) = query.get("ticket") {
        state.tickets.redeem(&state.store, ticket)
    } else if let Some(raw) = header_token {
        authenticate(&state.store, &raw)
    } else {
        return (StatusCode::UNAUTHORIZED, "missing credential").into_response();
    };
    let principal = match authentication {
        Ok(Some(p)) => p,
        Ok(None) => return (StatusCode::UNAUTHORIZED, "invalid token").into_response(),
        Err(e) => {
            let clean = crate::auth::redact_tokens(&format!("{e:#}"));
            tracing::error!(error = %clean, "auth lookup failed");
            return (StatusCode::INTERNAL_SERVER_ERROR, "auth failure").into_response();
        }
    };
    let route = crate::screen::Route::of(peer.map(|peer| peer.ip()), &headers, state.network.pages.local_mark());
    match ws {
        ClientUpgrade::Plain(ws) => ws.on_upgrade(move |socket| run(state, ClientSocket::plain(socket), principal, route)),
        ClientUpgrade::Deflate(ws) => ws.on_upgrade(move |socket| run(state, ClientSocket::tungstenite(socket), principal, route)),
    }
}

enum ClientUpgrade {
    Plain(WebSocketUpgrade),
    Deflate(ws_deflate::Upgrade),
}

/// The client socket `run` serves, from axum's WebSocket or from tungstenite over `ws_deflate`. Writes
/// are text frames plus keepalive pings; reads arrive as axum messages.
struct ClientSocket {
    sink: std::pin::Pin<Box<dyn futures::Sink<Message, Error = axum::Error> + Send>>,
    stream: std::pin::Pin<Box<dyn futures::Stream<Item = Result<Message, axum::Error>> + Send>>,
}

impl ClientSocket {
    fn plain(socket: WebSocket) -> Self {
        let (sink, stream) = socket.split();
        Self { sink: Box::pin(sink), stream: Box::pin(stream) }
    }

    fn tungstenite<S>(socket: tokio_tungstenite::WebSocketStream<S>) -> Self
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        use tokio_tungstenite::tungstenite::Message as Frame;
        let (sink, stream) = socket.split();
        let sink = sink
            .with(|message: Message| {
                std::future::ready(Ok::<_, tokio_tungstenite::tungstenite::Error>(match message {
                    Message::Text(text) => Frame::Text(text.as_str().into()),
                    Message::Binary(bytes) => Frame::Binary(bytes),
                    Message::Ping(bytes) => Frame::Ping(bytes),
                    Message::Pong(bytes) => Frame::Pong(bytes),
                    Message::Close(frame) => Frame::Close(frame.map(|frame| tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: frame.code.into(),
                        reason: frame.reason.as_str().into(),
                    })),
                }))
            })
            .sink_map_err(axum::Error::new);
        let stream = stream.filter_map(|frame| {
            std::future::ready(match frame {
                Ok(Frame::Text(text)) => Some(Ok(Message::Text(text.as_str().into()))),
                Ok(Frame::Binary(bytes)) => Some(Ok(Message::Binary(bytes))),
                Ok(Frame::Ping(bytes)) => Some(Ok(Message::Ping(bytes))),
                Ok(Frame::Pong(bytes)) => Some(Ok(Message::Pong(bytes))),
                Ok(Frame::Close(frame)) => Some(Ok(Message::Close(
                    frame.map(|frame| axum::extract::ws::CloseFrame { code: frame.code.into(), reason: frame.reason.as_str().into() }),
                ))),
                Ok(Frame::Frame(_)) => None,
                Err(e) => Some(Err(axum::Error::new(e))),
            })
        });
        Self { sink: Box::pin(sink), stream: Box::pin(stream) }
    }
}

/// Serialized output owns permits until the socket write completes. One
/// oversized response may use the whole budget, so history is never truncated.
const OUTBOX_BYTES: usize = 8 * 1024 * 1024;

/// Inbound frame budgets, pinned here instead of inherited from transport defaults so a
/// dependency upgrade cannot silently raise what one connection may make the daemon buffer.
/// The message cap matches the compressed path's inflate limit (`ws_deflate`); the frame cap
/// bounds a single unfragmented frame inside it. Oversized input closes the socket at the
/// transport, before any JSON parsing or authorization work runs.
pub(crate) const MAX_INBOUND_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_INBOUND_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Live event subscriptions one connection may hold. Each subscription is scanned for every
/// delivered event, so an unbounded set lets one client tax every other client's delivery.
/// Real clients hold a handful; past this the subscribe is refused, existing ones keep working.
pub(crate) const MAX_SUBSCRIPTIONS_PER_CONNECTION: usize = 64;

/// Thread-to-project answers cached per connection for project-scoped principals. Past this,
/// answers are recomputed instead of cached, so the cache cannot grow without bound.
const MAX_THREAD_PROJECT_CACHE: usize = 4096;
struct QueuedFrame {
    text: String,
    _permit: tokio::sync::OwnedSemaphorePermit,
    /// Close the socket with this code after the frames queued before it (`text` is the close reason).
    close: Option<u16>,
}

#[derive(Clone)]
struct Outbox {
    sender: mpsc::Sender<QueuedFrame>,
    budget: Arc<tokio::sync::Semaphore>,
    closed: tokio_util::sync::CancellationToken,
}

// Internal serialization-only envelopes. Public wire/schema types stay unchanged.
// These typed notifications always have object params; null-param notifications
// keep using RpcNotification so its skip-null behavior is preserved.
#[derive(serde::Serialize)]
struct TypedNotification<P> {
    jsonrpc: JsonRpcVersion,
    method: &'static str,
    params: P,
}

#[derive(serde::Serialize)]
struct BorrowedEventNotification<'a> {
    subscription_id: SubscriptionId,
    event: &'a ThreadEvent,
    #[serde(skip_serializing_if = "Option::is_none")]
    additional_subscription_ids: Option<&'a [SubscriptionId]>,
}

/// Build the small event sent to clients that opt into lazy tool outputs.
/// Constructing a fresh `ThreadEvent` here intentionally copies only scalar
/// metadata and the call id. Cloning the original `Value` before serialization
/// would briefly retain a second copy of a large result, defeating the point
/// of compact delivery.
fn compact_tool_completion(event: &ThreadEvent) -> Option<ThreadEvent> {
    let EventPayload::ToolCallCompleted { tool_call_id, output, output_omitted, is_error, result_unknown, .. } = &event.payload else {
        return None;
    };
    if *output_omitted || !koko_store::should_omit_tool_output(output) {
        return None;
    }
    Some(ThreadEvent {
        seq: event.seq,
        thread_id: event.thread_id,
        turn_id: event.turn_id,
        at: event.at,
        payload: EventPayload::ToolCallCompleted {
            tool_call_id: tool_call_id.clone(),
            output: Value::Null,
            output_omitted: true,
            stream_recoverable: true,
            is_error: *is_error,
            result_unknown: *result_unknown,
        },
    })
}

/// Mark small completions as stream-recoverable too. A large delta stream can
/// legitimately end in a tiny or null canonical result, so capability cannot
/// depend on the completion payload crossing the omission threshold.
fn mark_stream_recoverable(event: &ThreadEvent) -> Option<ThreadEvent> {
    let EventPayload::ToolCallCompleted { tool_call_id, output, output_omitted, stream_recoverable, is_error, result_unknown } =
        &event.payload
    else {
        return None;
    };
    if *stream_recoverable {
        return None;
    }
    Some(ThreadEvent {
        seq: event.seq,
        thread_id: event.thread_id,
        turn_id: event.turn_id,
        at: event.at,
        payload: EventPayload::ToolCallCompleted {
            tool_call_id: tool_call_id.clone(),
            output: output.clone(),
            output_omitted: *output_omitted,
            stream_recoverable: true,
            is_error: *is_error,
            result_unknown: *result_unknown,
        },
    })
}

impl Outbox {
    async fn notify(&self, method: &'static str, params: impl serde::Serialize) -> Result<(), ()> {
        self.send(TypedNotification { jsonrpc: JsonRpcVersion, method, params }).await
    }

    async fn send(&self, frame: impl serde::Serialize) -> Result<(), ()> {
        struct Count(usize);
        impl std::io::Write for Count {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0 = self.0.saturating_add(bytes.len());
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut size = Count(0);
        serde_json::to_writer(&mut size, &frame).map_err(|_| ())?;
        let send = async {
            let permit = self.budget.clone().acquire_many_owned(size.0.clamp(1, OUTBOX_BYTES) as u32).await.map_err(|_| ())?;
            let text = serde_json::to_string(&frame).map_err(|_| ())?;
            self.sender.send(QueuedFrame { text, _permit: permit, close: None }).await.map_err(|_| ())
        };
        tokio::select! {
            _ = self.closed.cancelled() => Err(()),
            result = tokio::time::timeout(std::time::Duration::from_secs(30), send) => match result {
                Ok(result) => result,
                Err(_) => { self.closed.cancel(); Err(()) }
            }
        }
    }
}

impl Outbox {
    /// Queue a notification if the outbox makes room within `grace`. For lossy stream chunks (#860), which a slow
    /// client may miss and refill from the event log: a client that is reading drains a burst within the grace and
    /// misses nothing, while one whose queue stays full costs one bounded wait and then loses the chunk.
    async fn notify_within(&self, method: &'static str, params: impl serde::Serialize, grace: std::time::Duration) -> Result<(), ()> {
        let text = serde_json::to_string(&TypedNotification { jsonrpc: JsonRpcVersion, method, params }).map_err(|_| ())?;
        let send = async {
            let permit = self.budget.clone().acquire_many_owned(text.len().clamp(1, OUTBOX_BYTES) as u32).await.map_err(|_| ())?;
            self.sender.send(QueuedFrame { text, _permit: permit, close: None }).await.map_err(|_| ())
        };
        tokio::select! {
            _ = self.closed.cancelled() => Err(()),
            sent = tokio::time::timeout(grace, send) => sent.map_err(|_| ())?,
        }
    }

    /// Close the socket with `code` once everything queued before it is written.
    async fn close_with(&self, code: u16, reason: &str) {
        let Ok(permit) = self.budget.clone().acquire_many_owned(1).await else { return };
        let _ = self.sender.send(QueuedFrame { text: reason.to_owned(), _permit: permit, close: Some(code) }).await;
    }
}

/// Stream chunks a client can miss: each is in the event log, so a resubscribe from the client's cursor replays it,
/// and the message or tool result that ends the stream carries the whole text anyway (#860).
fn is_lossy(payload: &EventPayload) -> bool {
    matches!(
        payload,
        EventPayload::AssistantTextDelta { .. } | EventPayload::AssistantThinkingDelta { .. } | EventPayload::ToolCallOutputDelta { .. }
    )
}

/// How long a stream chunk waits for room in a client's queue before the client counts as slow (#860).
const LOSSY_GRACE: std::time::Duration = std::time::Duration::from_secs(1);

/// What a client must not send: the protocol is JSON-RPC over text frames.
const CLOSE_UNSUPPORTED_DATA: u16 = 1003;

/// Keepalive and silence ceilings for one client connection. The ping pace
/// and the normal ceiling match the machine links (`network::Timing`): a ping
/// every 30 s, dead after three missed answers. A client that has signalled
/// it is backgrounded gets a longer ceiling, because a backgrounded phone's
/// timers (including its own 20 s heartbeat probe) are throttled or suspended
/// by the OS; 15 minutes absorbs app-switching without holding a vanished
/// phone's subscriptions forever, and its reconnect-and-resume path takes
/// over when it returns.
#[derive(Clone, Copy)]
struct LivenessTiming {
    ping_every: std::time::Duration,
    silence: std::time::Duration,
    background_silence: std::time::Duration,
}

impl LivenessTiming {
    const DEFAULT: Self = Self {
        ping_every: std::time::Duration::from_secs(30),
        silence: std::time::Duration::from_secs(95),
        background_silence: std::time::Duration::from_secs(15 * 60),
    };
}

/// What one inbound frame says about the client's foreground state. The
/// background signal is the visibility vote clients already send
/// (`terminals.visibility` with `visible: false` on mobile background and
/// desktop hide); no second signal is introduced for the watchdog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InboundSignal {
    /// Any ordinary frame, pongs and heartbeat probes included. It proves
    /// the socket is alive, not that the client is in the foreground: a
    /// hidden web tab still answers keepalives while its timers throttle.
    Normal,
    /// The client signalled it is backgrounded.
    Backgrounded,
    /// The client signalled it is in the foreground again.
    Foregrounded,
}

/// Classify a text frame's signal. Cheap substring test first; the parse only
/// runs for candidates, as with the subscribe peek.
fn inbound_signal(text: &str) -> InboundSignal {
    if !text.contains("\"terminals.visibility\"") {
        return InboundSignal::Normal;
    }
    #[derive(serde::Deserialize)]
    struct Peek {
        #[serde(default)]
        method: Option<String>,
        #[serde(default)]
        params: Option<Params>,
    }
    #[derive(serde::Deserialize)]
    struct Params {
        #[serde(default)]
        visible: Option<bool>,
    }
    match serde_json::from_str::<Peek>(text) {
        Ok(Peek { method: Some(method), params: Some(Params { visible: Some(visible) }) }) if method == "terminals.visibility" => {
            if visible { InboundSignal::Foregrounded } else { InboundSignal::Backgrounded }
        }
        _ => InboundSignal::Normal,
    }
}

/// One connection's liveness: when the client last sent a frame of any kind,
/// and whether it has since signalled it is backgrounded. Stamped by the
/// reader, read by the watchdog, so neither the writer nor queued event
/// traffic can stall the decision.
struct Liveness {
    /// Whether a background signal from this connection is honored. Only an
    /// authenticated client holding the scope the visibility vote itself
    /// requires may claim the longer ceiling; `run` only serves authenticated
    /// connections, so an unauthenticated signal never reaches here, and a
    /// principal without the scope is treated as an ordinary frame.
    background_honored: bool,
    state: std::sync::Mutex<LivenessState>,
}

struct LivenessState {
    last_inbound: tokio::time::Instant,
    backgrounded: bool,
}

impl Liveness {
    fn new(background_honored: bool) -> Self {
        Self {
            background_honored,
            state: std::sync::Mutex::new(LivenessState { last_inbound: tokio::time::Instant::now(), backgrounded: false }),
        }
    }

    /// Stamp one inbound frame. A background signal claims the longer
    /// ceiling and only the foreground signal gives it back: keepalive
    /// pongs and heartbeat probes from a hidden tab move the silence
    /// deadline without cancelling the grace, so the session survives
    /// until the client has been silent for the full background ceiling.
    fn stamp(&self, signal: InboundSignal) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.last_inbound = tokio::time::Instant::now();
        match signal {
            InboundSignal::Backgrounded => state.backgrounded = self.background_honored,
            InboundSignal::Foregrounded => state.backgrounded = false,
            InboundSignal::Normal => {}
        }
    }

    /// When this connection is reaped if nothing more arrives.
    fn deadline(&self, timing: LivenessTiming) -> tokio::time::Instant {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.last_inbound + if state.backgrounded { timing.background_silence } else { timing.silence }
    }
}

/// The connection watchdog, independent of the writer: it asks the writer for
/// a keepalive ping every interval and cancels `closed` once the silence
/// ceiling passes, even while event traffic is queued for a peer that stopped
/// reading. Cancelling `closed` runs the connection's one teardown path, so
/// subscriptions and queued frames are released exactly once and the client's
/// reconnect-and-resume takes over. A ping the writer cannot take yet (it is
/// blocked inside a send) is dropped, never queued behind event traffic; the
/// next interval asks again, and expiry does not wait for either.
fn spawn_watchdog(
    liveness: Arc<Liveness>,
    timing: LivenessTiming,
    ping: mpsc::Sender<()>,
    closed: tokio_util::sync::CancellationToken,
    conn: Uuid,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut next_ping = tokio::time::Instant::now() + timing.ping_every;
        loop {
            let deadline = liveness.deadline(timing);
            tokio::select! {
                _ = closed.cancelled() => return,
                _ = tokio::time::sleep_until(deadline) => {
                    // A frame stamped after this deadline was computed moves
                    // it; only a deadline still in the past on re-read reaps.
                    if tokio::time::Instant::now() >= liveness.deadline(timing) {
                        tracing::info!(conn = %conn, "closing a client connection that went silent");
                        closed.cancel();
                        return;
                    }
                }
                _ = tokio::time::sleep_until(next_ping) => {
                    next_ping = tokio::time::Instant::now() + timing.ping_every;
                    let _ = ping.try_send(());
                }
            }
        }
    })
}

/// The connection writer. Keepalive pings go ahead of queued event traffic,
/// so a busy connection never starves its own keepalive behind a replay; a
/// send already in flight to a peer that stopped reading is the watchdog's
/// to reap, not something a ping can jump.
async fn run_writer<S, E>(
    mut sink: S,
    mut out_rx: mpsc::Receiver<QueuedFrame>,
    mut ping_rx: mpsc::Receiver<()>,
    closed: tokio_util::sync::CancellationToken,
) where
    S: futures::Sink<Message, Error = E> + Unpin,
{
    loop {
        tokio::select! {
            biased;
            _ = closed.cancelled() => break,
            ping = ping_rx.recv() => match ping {
                Some(()) => if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break },
                None => break,
            },
            frame = out_rx.recv() => match frame {
                Some(QueuedFrame { text, close: Some(code), .. }) => {
                    let frame = axum::extract::ws::CloseFrame { code, reason: text.into() };
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), sink.send(Message::Close(Some(frame)))).await;
                    break;
                }
                Some(frame) => if sink.send(Message::Text(frame.text.into())).await.is_err() { break },
                None => break,
            },
        }
    }
    closed.cancel();
    // A peer that stopped reading must not hold the close open either.
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), sink.close()).await;
}

struct Subscription {
    thread_id: Option<ThreadId>,
    /// Live events at or below this seq were covered by replay and are skipped.
    floor_seq: EventSeq,
    /// Whether completed tool outputs should be included in the wire event.
    include_tool_output: bool,
    /// Opt in to receiving live tool output deltas grouped with sibling subscriptions on this socket.
    shared_live_tool_output_deltas: bool,
    /// A stream chunk found the outbox full and was dropped (#860): this subscription has had its one
    /// `events.lagged` and gets no more live events, so the client resubscribes from a contiguous cursor.
    gapped: bool,
}

/// A subscription whose thread has more than this many events after its `after_seq` answers a `gap_snapshot`
/// request with a snapshot instead of replaying them.
pub const GAP_SNAPSHOT_EVENTS: u32 = 128;
/// Likewise for more than this many bytes of event payload after `after_seq`.
pub const GAP_SNAPSHOT_BYTES: usize = 1024 * 1024;

/// Keeps `threads.get` after `events.subscribe` on one connection. Requests run as concurrent tasks, so a get
/// sent right after a subscribe could read the event head before the subscribe fixed its own. The read loop
/// hands each subscribe a ticket (released once its head is read under `delivery`) and each get the number of
/// tickets issued before it; the get waits until those are released, so its `as_of_seq` is at or after the
/// head of every subscribe sent earlier on the socket.
#[derive(Default)]
struct SubscribeHeads {
    issued: std::sync::atomic::AtomicU64,
    pending: tokio::sync::watch::Sender<std::collections::BTreeSet<u64>>,
}

/// A subscribe's place in the read order; dropping it (on every path) releases waiting gets.
struct HeadTicket {
    ticket: u64,
    heads: Arc<SubscribeHeads>,
}

impl Drop for HeadTicket {
    fn drop(&mut self) {
        self.heads.pending.send_modify(|pending| {
            pending.remove(&self.ticket);
        });
    }
}

/// Where a request sits in the read order of its connection.
enum RequestOrder {
    Unordered,
    Subscribe(HeadTicket),
    /// A `threads.get`: wait for the subscribe tickets issued before it.
    AfterSubscribes(u64),
}

impl SubscribeHeads {
    /// Classify a frame in the read loop, before its task is spawned. Cheap substring tests first; the parse
    /// only runs for candidates.
    fn order(self: &Arc<Self>, text: &str) -> RequestOrder {
        use std::sync::atomic::Ordering;
        if !text.contains("\"events.subscribe\"") && !text.contains("\"threads.get\"") {
            return RequestOrder::Unordered;
        }
        #[derive(serde::Deserialize)]
        struct Peek<'a> {
            #[serde(borrow, default)]
            method: Option<std::borrow::Cow<'a, str>>,
        }
        match serde_json::from_str::<Peek>(text).ok().and_then(|peek| peek.method).as_deref() {
            Some("events.subscribe") => {
                let ticket = self.issued.fetch_add(1, Ordering::SeqCst);
                self.pending.send_modify(|pending| {
                    pending.insert(ticket);
                });
                RequestOrder::Subscribe(HeadTicket { ticket, heads: self.clone() })
            }
            Some("threads.get") => RequestOrder::AfterSubscribes(self.issued.load(Ordering::SeqCst)),
            _ => RequestOrder::Unordered,
        }
    }

    async fn wait_for_heads_before(&self, issued: u64) {
        let mut pending = self.pending.subscribe();
        let _ = pending.wait_for(|pending| pending.first().is_none_or(|oldest| *oldest >= issued)).await;
    }
}

pub struct ConnectionCtx {
    pub id: Uuid,
    pub principal: Principal,
    /// How this client reached this computer, for remote control.
    pub route: crate::screen::Route,
    heads: Arc<SubscribeHeads>,
    /// A replay is a single ordered delivery operation. Live events stay in
    /// the broadcast receiver until acknowledgment and replay are enqueued.
    delivery: Mutex<()>,
    subs: Mutex<HashMap<SubscriptionId, Subscription>>,
    thread_projects: Mutex<HashMap<ThreadId, ProjectId>>,
    terminal_subs: Mutex<HashMap<TerminalId, tokio::task::JoinHandle<()>>>,
    /// Whether this connection wants `terminal.activity` reports (#655).
    /// On at connect, as before; `terminals.activity.set` turns it off for a
    /// Light background computer and back on when it is shown.
    terminal_activity: AtomicBool,
    out: Outbox,
}

impl ConnectionCtx {
    pub fn screen_caller(&self) -> crate::screen::Caller<'_> {
        crate::screen::Caller { principal: &self.principal, route: self.route }
    }

    async fn thread_allowed(&self, state: &AppState, thread_id: ThreadId) -> bool {
        if self.principal.allowed_projects.is_none() {
            return true;
        }
        if let Some(&project_id) = self.thread_projects.lock().await.get(&thread_id) {
            return self.principal.allows_project(project_id);
        }
        let Ok(Some(thread)) = state.store.thread_get(thread_id) else {
            return false;
        };
        let mut cache = self.thread_projects.lock().await;
        if cache.len() < MAX_THREAD_PROJECT_CACHE {
            cache.insert(thread_id, thread.project_id);
        }
        self.principal.allows_project(thread.project_id)
    }

    /// Register a subscription, or `None` when this connection already holds the budget
    /// ([`MAX_SUBSCRIPTIONS_PER_CONNECTION`]); the caller refuses the request and the
    /// subscriptions already held are untouched.
    pub async fn subscribe(
        &self,
        thread_id: Option<ThreadId>,
        head_seq: EventSeq,
        include_tool_output: bool,
        shared_live_tool_output_deltas: bool,
    ) -> Option<SubscriptionId> {
        let mut subs = self.subs.lock().await;
        if subs.len() >= MAX_SUBSCRIPTIONS_PER_CONNECTION {
            return None;
        }
        let id = Uuid::now_v7();
        subs.insert(
            id,
            Subscription { thread_id, floor_seq: head_seq, include_tool_output, shared_live_tool_output_deltas, gapped: false },
        );
        Some(id)
    }

    pub async fn unsubscribe(&self, id: SubscriptionId) {
        self.subs.lock().await.remove(&id);
    }

    async fn establish_subscription(&self, state: &AppState, request_id: RpcId, params: Value, ticket: Option<HeadTicket>) {
        use koko_protocol::methods::{EventsSubscribeParams, EventsSubscribeResult};
        let params: EventsSubscribeParams = match serde_json::from_value(if params.is_null() { serde_json::json!({}) } else { params }) {
            Ok(params) => params,
            Err(e) => {
                let _ = self.out.send(ServerFrame::Response(RpcResponse::err(request_id, RpcError::invalid_params(e.to_string())))).await;
                return;
            }
        };
        if let Some(tid) = params.thread_id
            && self.principal.allowed_projects.is_some()
        {
            match state.store.thread_get(tid) {
                Ok(Some(thread)) if !self.principal.allows_project(thread.project_id) => {
                    let _ = self
                        .out
                        .send(ServerFrame::Response(RpcResponse::err(request_id, RpcError::forbidden("project access restricted"))))
                        .await;
                    return;
                }
                Ok(None) => {
                    let _ = self.out.send(ServerFrame::Response(RpcResponse::err(request_id, RpcError::not_found("thread")))).await;
                    return;
                }
                Err(e) => {
                    let _ = self.out.send(ServerFrame::Response(RpcResponse::err(request_id, RpcError::internal(e.to_string())))).await;
                    return;
                }
                Ok(Some(_)) => {}
            }
        }
        let _delivery = self.delivery.lock().await;
        let head_seq = match state.store.events_head_seq() {
            Ok(head) => head,
            Err(e) => {
                let _ = self.out.send(ServerFrame::Response(RpcResponse::err(request_id, RpcError::internal(e.to_string())))).await;
                return;
            }
        };
        if params.after_seq.is_some_and(|after| after > head_seq) {
            let _ = self
                .out
                .send(ServerFrame::Response(RpcResponse::err(
                    request_id,
                    RpcError::invalid_params("Event cursor is ahead of this environment"),
                )))
                .await;
            return;
        }
        // The head is fixed: a `threads.get` sent after this subscribe may read now.
        drop(ticket);
        let include_tool_output = params.include_tool_output.unwrap_or(true);
        let shared_live_tool_output_deltas = params.shared_live_tool_output_deltas.unwrap_or(false);
        let Some(subscription_id) = self.subscribe(params.thread_id, head_seq, include_tool_output, shared_live_tool_output_deltas).await
        else {
            let _ = self
                .out
                .send(ServerFrame::Response(RpcResponse::err(
                    request_id,
                    RpcError::new(
                        codes::CAPACITY_EXCEEDED,
                        format!(
                            "This connection already holds {MAX_SUBSCRIPTIONS_PER_CONNECTION} event subscriptions; unsubscribe one first"
                        ),
                    )
                    .ensure_problem(),
                )))
                .await;
            return;
        };
        let snapshot = match (params.thread_id, params.after_seq, params.gap_snapshot) {
            (Some(thread_id), Some(after), Some(get)) => gap_snapshot(state, thread_id, after, head_seq, get).await,
            _ => None,
        };
        let replay_after = if snapshot.is_some() { None } else { params.after_seq };
        let result = serde_json::to_value(EventsSubscribeResult { subscription_id, head_seq, replay_ready: true, snapshot }).unwrap();
        if self.out.send(ServerFrame::Response(RpcResponse::ok(request_id, result))).await.is_err() {
            return;
        }
        if let Some(after) = replay_after
            && self.replay(state, subscription_id, params.thread_id, after, head_seq, include_tool_output).await.is_err()
        {
            let _ =
                self.out.send(ServerFrame::Notification(RpcNotification::new("events.lagged", serde_json::json!({ "dropped": 0 })))).await;
            return;
        }
        let ready = koko_protocol::EventsReadyNotification { subscription_id, head_seq };
        let _ = self.out.notify(koko_protocol::EVENTS_READY_NOTIFICATION, ready).await;
    }

    /// Forward a terminal's output to this connection until it exits or is unsubscribed.
    pub async fn subscribe_terminal(&self, terminal: Arc<crate::terminal::Terminal>, replay: bool) {
        use base64::Engine;
        let id = terminal.info().id;
        self.unsubscribe_terminal(id).await;
        let (mut rx, data) = terminal.subscribe_output(replay);
        // Replay in bounded chunks: retained scrollback can be several
        // mebibytes, and one giant frame would crowd the outbox. The live
        // receiver buffers meanwhile, so order is preserved.
        const REPLAY_CHUNK_BYTES: usize = 256 * 1024;
        let replay_chunks: Vec<String> = if replay {
            data.chunks(REPLAY_CHUNK_BYTES).map(|chunk| base64::engine::general_purpose::STANDARD.encode(chunk)).collect()
        } else {
            Vec::new()
        };
        // The terminal's own ring stays intact. Release only this owned replay copy
        // before a slow socket can make the serialized notification wait.
        drop(data);
        let out = self.out.clone();
        if replay {
            for data in replay_chunks {
                let params = koko_protocol::methods::TerminalOutputNotification { terminal_id: id, data, replay: true };
                if out.notify(koko_protocol::methods::TERMINAL_OUTPUT_NOTIFICATION, params).await.is_err() {
                    break;
                }
            }
            if !terminal.info().alive {
                let params = koko_protocol::methods::TerminalExitedNotification { terminal_id: id, exit_code: terminal.info().exit_code };
                let _ = out.notify(koko_protocol::methods::TERMINAL_EXITED_NOTIFICATION, params).await;
                return;
            }
        }
        let handle = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => match &*ev {
                        crate::terminal::TerminalEvent::Output(bytes) => {
                            let params = koko_protocol::methods::TerminalOutputNotification {
                                terminal_id: id,
                                data: base64::engine::general_purpose::STANDARD.encode(bytes),
                                replay: false,
                            };
                            if out.notify(koko_protocol::methods::TERMINAL_OUTPUT_NOTIFICATION, params).await.is_err() {
                                break;
                            }
                        }
                        crate::terminal::TerminalEvent::Exited(code) => {
                            let params = koko_protocol::methods::TerminalExitedNotification { terminal_id: id, exit_code: *code };
                            let _ = out.notify(koko_protocol::methods::TERMINAL_EXITED_NOTIFICATION, params).await;
                            break;
                        }
                    },
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = out
                            .send(ServerFrame::Notification(RpcNotification::new(
                                "terminal.lagged",
                                serde_json::json!({ "terminal_id": id }),
                            )))
                            .await;
                        break;
                    }
                    Err(_) => break,
                }
            }
        });
        self.terminal_subs.lock().await.insert(id, handle);
    }

    /// `terminals.activity.set` (#655): stop or resume this connection's
    /// terminal activity reports. Output subscriptions are untouched.
    pub fn set_terminal_activity(&self, enabled: bool) {
        self.terminal_activity.store(enabled, Ordering::Relaxed);
    }

    pub fn terminal_activity_enabled(&self) -> bool {
        self.terminal_activity.load(Ordering::Relaxed)
    }

    pub async fn unsubscribe_terminal(&self, id: TerminalId) {
        if let Some(h) = self.terminal_subs.lock().await.remove(&id) {
            h.abort();
        }
    }

    pub async fn replay(
        &self,
        state: &AppState,
        subscription_id: SubscriptionId,
        thread_id: Option<ThreadId>,
        after: EventSeq,
        head: EventSeq,
        include_tool_output: bool,
    ) -> anyhow::Result<()> {
        let mut cursor = after;
        while cursor < head {
            let store = state.store.clone();
            let batch = tokio::task::spawn_blocking(move || {
                if include_tool_output {
                    store.events_after_bounded(thread_id, cursor, 500, 2 * 1024 * 1024)
                } else {
                    store.events_after_bounded_compact(thread_id, cursor, 500, 2 * 1024 * 1024)
                }
            })
            .await??;
            if batch.is_empty() {
                break;
            }
            for ev in batch {
                if ev.seq > head {
                    return Ok(());
                }
                cursor = ev.seq;
                if thread_id.is_none() && !self.thread_allowed(state, ev.thread_id).await {
                    continue;
                }
                self.send_event(subscription_id, &ev, include_tool_output).await;
            }
        }
        Ok(())
    }

    async fn send_event(&self, subscription_id: SubscriptionId, event: &ThreadEvent, include_tool_output: bool) {
        if !include_tool_output && let Some(compact) = compact_tool_completion(event) {
            let params = BorrowedEventNotification { subscription_id, event: &compact, additional_subscription_ids: None };
            let _ = self.out.notify(EVENT_NOTIFICATION, params).await;
            return;
        }
        if !include_tool_output && let Some(marked) = mark_stream_recoverable(event) {
            let params = BorrowedEventNotification { subscription_id, event: &marked, additional_subscription_ids: None };
            let _ = self.out.notify(EVENT_NOTIFICATION, params).await;
            return;
        }
        let params = BorrowedEventNotification { subscription_id, event, additional_subscription_ids: None };
        let _ = self.out.notify(EVENT_NOTIFICATION, params).await;
    }

    /// Live stream chunks (#860): queued when the outbox has room within [`LOSSY_GRACE`]. A chunk that still finds it
    /// full is dropped, and
    /// each subscription that missed it gets exactly one `events.lagged` naming it, after everything already queued,
    /// and no further live events; the client resubscribes from its cursor and the log replays the rest contiguously.
    /// The connection stays open. Tool output deltas still share one frame among opted-in subscriptions.
    async fn deliver_lossy(&self, ev: &ThreadEvent, targets: Vec<(SubscriptionId, bool, bool)>) {
        let mut frames: Vec<Vec<SubscriptionId>> = Vec::new();
        let mut shared: Vec<(bool, usize)> = Vec::new();
        let shares = matches!(ev.payload, EventPayload::ToolCallOutputDelta { .. });
        for (id, include_tool_output, opted_in) in targets {
            if shares && opted_in {
                if let Some((_, index)) = shared.iter().find(|(include, _)| *include == include_tool_output) {
                    frames[*index].push(id);
                    continue;
                }
                shared.push((include_tool_output, frames.len()));
            }
            frames.push(vec![id]);
        }
        let mut missed = Vec::new();
        for ids in frames {
            let Some((&primary, additional)) = ids.split_first() else { continue };
            let params = BorrowedEventNotification {
                subscription_id: primary,
                event: ev,
                additional_subscription_ids: (!additional.is_empty()).then_some(additional),
            };
            if self.out.notify_within(EVENT_NOTIFICATION, params, LOSSY_GRACE).await.is_err() {
                missed.extend(ids);
            }
        }
        if missed.is_empty() {
            return;
        }
        {
            let mut subs = self.subs.lock().await;
            for id in &missed {
                if let Some(sub) = subs.get_mut(id) {
                    sub.gapped = true;
                }
            }
        }
        tracing::debug!(conn = %self.id, subscriptions = missed.len(), "client queue full; dropped a stream chunk and asked it to resync");
        for id in missed {
            let gap = serde_json::json!({ "dropped": 1, "subscription_id": id });
            // Reliable: waits for room like any other event, and a client that never makes room is closed.
            let _ = self.out.send(ServerFrame::Notification(RpcNotification::new("events.lagged", gap))).await;
        }
    }

    /// One live delta frame for several opted-in subscriptions on this socket.
    async fn send_shared_event(&self, subscription_id: SubscriptionId, additional: &[SubscriptionId], event: &ThreadEvent) {
        let params = BorrowedEventNotification { subscription_id, event, additional_subscription_ids: Some(additional) };
        let _ = self.out.notify(EVENT_NOTIFICATION, params).await;
    }

    async fn deliver_live(&self, state: &AppState, ev: &ThreadEvent) {
        if !self.thread_allowed(state, ev.thread_id).await {
            return;
        }
        let _delivery = self.delivery.lock().await;
        let targets: Vec<(SubscriptionId, bool, bool)> = {
            let subs = self.subs.lock().await;
            subs.iter()
                .filter(|(_, s)| !s.gapped && s.thread_id.is_none_or(|t| t == ev.thread_id) && ev.seq > s.floor_seq)
                .map(|(id, s)| (*id, s.include_tool_output, s.shared_live_tool_output_deltas))
                .collect()
        };
        if is_lossy(&ev.payload) {
            self.deliver_lossy(ev, targets).await;
            return;
        }
        // Zero or one target needs no grouping allocation at all.
        if targets.len() < 2 {
            if let Some((id, include_tool_output, _)) = targets.into_iter().next() {
                self.send_event(id, ev, include_tool_output).await;
            }
            return;
        }
        // Only live tool output deltas share a frame, and only among opted-in
        // subscriptions that would receive the exact same payload. Replay,
        // completions and every other event keep one notification per subscription.
        if !matches!(ev.payload, EventPayload::ToolCallOutputDelta { .. }) {
            for (id, include_tool_output, _) in targets {
                self.send_event(id, ev, include_tool_output).await;
            }
            return;
        }
        let mut groups: Vec<(bool, Vec<SubscriptionId>)> = Vec::new();
        for (id, include_tool_output, shared) in targets {
            if !shared {
                self.send_event(id, ev, include_tool_output).await;
                continue;
            }
            if let Some((_, ids)) = groups.iter_mut().find(|(include, _)| *include == include_tool_output) {
                ids.push(id);
            } else {
                groups.push((include_tool_output, vec![id]));
            }
        }
        for (include_tool_output, ids) in groups {
            let Some((&primary, additional)) = ids.split_first() else { continue };
            if additional.is_empty() {
                self.send_event(primary, ev, include_tool_output).await;
            } else {
                self.send_shared_event(primary, additional, ev).await;
            }
        }
    }
}

/// The `gap_snapshot` answer: `None` (replay as before) unless the thread's events after `after` exceed
/// [`GAP_SNAPSHOT_EVENTS`] or [`GAP_SNAPSHOT_BYTES`]. The snapshot is projected exactly through `head`, so the
/// subscription's live events (all after `head`) continue it with no gap and no duplicate. A snapshot that
/// fails to build falls back to the replay.
async fn gap_snapshot(
    state: &AppState,
    thread_id: ThreadId,
    after: EventSeq,
    head: EventSeq,
    mut get: koko_protocol::methods::ThreadsGetParams,
) -> Option<Box<koko_protocol::methods::ThreadsGetResult>> {
    let store = state.store.clone();
    let exceeds = tokio::task::spawn_blocking(move || {
        store.thread_event_gap_exceeds(thread_id, after, head, GAP_SNAPSHOT_EVENTS, GAP_SNAPSHOT_BYTES)
    })
    .await;
    if !matches!(exceeds, Ok(Ok(true))) {
        return None;
    }
    get.thread_id = thread_id;
    get.through_seq = Some(head);
    match crate::rpc::thread_snapshot(state, get).await {
        Ok(mut snapshot) => {
            snapshot.as_of_seq = Some(head);
            Some(Box::new(snapshot))
        }
        Err(error) => {
            tracing::debug!(%thread_id, error = %error.message, "gap snapshot failed; replaying instead");
            None
        }
    }
}

/// Counts one open connection for the idle-exit decision; released on drop so
/// every exit path, including panics, is covered.
struct ConnectionSlot(AppState);

impl ConnectionSlot {
    fn claim(state: &AppState) -> Self {
        state.connections.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // A client arriving ends any idle stretch at once, without waiting for a sweep.
        *state.idle_since.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        Self(state.clone())
    }
}

impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// This connection's terminal-visibility vote; withdrawn on drop so a hidden
/// vote never outlives its client. Starts visible, so a client that never
/// reports visibility never pauses polling for anyone.
struct VisibilitySlot(AppState, Uuid);

impl VisibilitySlot {
    fn claim(state: &AppState, id: Uuid) -> Self {
        state.terminals.connection_opened(id);
        Self(state.clone(), id)
    }
}

impl Drop for VisibilitySlot {
    fn drop(&mut self) {
        if self.0.terminals.connection_closed(self.1) {
            // The last hidden client left and polling resumed: refresh git
            // state now instead of waiting for the next sweep.
            let state = self.0.clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    if let Err(error) = state.orchestrator.refresh_projects_git().await {
                        tracing::debug!(%error, "git refresh after visibility resume failed");
                    }
                });
            }
        }
    }
}

async fn replay_session_progress(state: &AppState, ctx: &ConnectionCtx) {
    for progress in state.orchestrator.active_session_progress() {
        if ctx.thread_allowed(state, progress.thread_id).await {
            let _ = ctx.out.notify(koko_protocol::methods::THREADS_SESSION_PROGRESS_NOTIFICATION, progress).await;
        }
    }
}

async fn run(state: AppState, socket: ClientSocket, principal: Principal, route: crate::screen::Route) {
    let _slot = ConnectionSlot::claim(&state);
    let ClientSocket { sink, mut stream } = socket;
    let (out_tx, out_rx) = mpsc::channel::<QueuedFrame>(64);
    let closed = tokio_util::sync::CancellationToken::new();
    let id = Uuid::now_v7();
    let _visibility = VisibilitySlot::claim(&state, id);
    let requests = ws_lanes::RequestBudget::new(id.to_string());
    // Keystrokes, for a terminal or for remote control, are one ordered stream per connection: a task per request would let two writes pass each other
    // (and a burst would hit the concurrency limit), so they queue here and run one at a time.
    let (input_tx, mut input_rx) = mpsc::channel::<String>(INPUT_LANE_FRAMES);
    let ctx = Arc::new(ConnectionCtx {
        id,
        principal,
        route,
        heads: Arc::new(SubscribeHeads::default()),
        delivery: Mutex::new(()),
        subs: Mutex::new(HashMap::new()),
        thread_projects: Mutex::new(HashMap::new()),
        terminal_subs: Mutex::new(HashMap::new()),
        terminal_activity: AtomicBool::new(true),
        out: Outbox { sender: out_tx, budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)), closed: closed.clone() },
    });
    let mut live = state.events.subscribe();
    let mut revoked = state.revoked_tokens.subscribe();
    // Notes are orchestration state: only clients that may read it hear about changes.
    let mut notes = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_notes());
    let mut unread = ctx.principal.has(Scope::OrchestrationRead).then(|| state.manual_unread.subscribe());
    let mut tasks = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_tasks());
    let mut schedules = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_schedules());
    // Pals live in free chat: a client restricted to projects hears them only with free chat allowed.
    let pals_allowed = ctx.principal.has(Scope::OrchestrationRead) && ctx.principal.allows_project(koko_protocol::FREE_CHAT_PROJECT_ID);
    let mut pals_changed = pals_allowed.then(|| state.orchestrator.pals().subscribe());
    let mut memory_changed = pals_allowed.then(|| state.orchestrator.pals().memory().subscribe());
    let mut project_memory_changed = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.project_memory().subscribe());
    let mut pal_groups_changed = pals_allowed.then(|| state.orchestrator.pals().groups().subscribe());
    let mut pal_channels_changed = pals_allowed.then(|| state.orchestrator.pals().channels().subscribe());
    let mut usage = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.usage().subscribe());
    let mut harness_updates = ctx.principal.has(Scope::OrchestrationRead).then(|| state.harness_updates.subscribe());
    let mut helper_health = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.helper_health().subscribe());
    let mut settings = ctx.principal.has(Scope::OrchestrationRead).then(|| state.settings.subscribe());
    let mut account_logins = ctx.principal.has(Scope::OrchestrationRead).then(|| state.account_logins.subscribe());
    let mut session_imports = (ctx.principal.has(Scope::OrchestrationRead) && ctx.principal.allowed_projects.is_none())
        .then(|| state.session_imports.subscribe());
    let mut storage_progress = ctx.principal.has(Scope::OrchestrationRead).then(|| state.storage.subscribe());
    let mut projects = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_projects());
    let mut outbox =
        (ctx.principal.has(Scope::OrchestrationRead) && ctx.principal.allowed_projects.is_none()).then(|| state.network.subscribe_outbox());
    let mut utility = ctx.principal.has(Scope::OrchestrationRead).then(|| state.network.subscribe_utility());
    let mut workspace_progress = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_workspace_progress());
    let mut session_progress = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_session_progress());
    let mut spaces = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_spaces());
    let mut preview_requests = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_preview_requests());
    let mut request_progress = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.requests().subscribe());
    let mut remote_children = ctx.principal.has(Scope::OrchestrationRead).then(|| state.orchestrator.subscribe_remote_children());
    // Terminal activity (#115) goes to clients that may operate terminals,
    // whether or not they are subscribed to that terminal's output, unless
    // the connection turned reports off (`terminals.activity.set`, #655).
    let mut terminal_activity = ctx.principal.has(Scope::TerminalOperate).then(|| state.terminals.subscribe_activity());
    // Only the local desktop app attaches as the updater of this machine's app (ADE-125); the notice names one connection.
    let mut app_update_notices = crate::auth::is_bootstrap(&state, &ctx.principal).then(|| state.app_updates.subscribe());
    // Only it decides about remote control, so only it hears who asks.
    let mut screen_changes = crate::auth::is_bootstrap(&state, &ctx.principal).then(|| state.screens.subscribe());
    if !principal_is_active(&state, &ctx.principal) {
        return;
    }
    // The machine network's changes reach clients that may read it as `network.changed`, at most a few a second. Started
    // after the check above: a connection that returns early leaves no forwarder behind.
    let network_changes = ctx
        .principal
        .has(Scope::NetworkRead)
        .then(|| forward_network_changes(crate::network::status::subscribe_changes(&state), ctx.out.clone()));
    tracing::info!(conn = %ctx.id, label = %ctx.principal.label, "client connected");

    let input_state = state.clone();
    let input_ctx = ctx.clone();
    let input_lane = tokio::spawn(async move {
        while let Some(text) = input_rx.recv().await {
            handle_text(&input_state, &input_ctx, &text, RequestOrder::Unordered).await;
        }
    });

    // Liveness: the reader stamps every inbound frame, the watchdog (never
    // the writer) reaps a silent connection, and pings jump queued traffic.
    // The longer background ceiling is honored only for a principal holding
    // the scope the visibility vote itself requires.
    let liveness = Arc::new(Liveness::new(ctx.principal.has(Scope::OrchestrationRead)));
    let (ping_tx, ping_rx) = mpsc::channel::<()>(1);
    let watchdog = spawn_watchdog(liveness.clone(), LivenessTiming::DEFAULT, ping_tx, closed.clone(), id);
    let mut writer = tokio::spawn(run_writer(sink, out_rx, ping_rx, closed.clone()));
    if session_progress.is_some() {
        replay_session_progress(&state, &ctx).await;
    }
    let mut refused = false;

    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = closed.cancelled() => break,
            notice = revoked.recv() => {
                if matches!(notice, Ok(id) if id == ctx.principal.token_id)
                    || !principal_is_active(&state, &ctx.principal)
                { break; }
            }
            _ = async {
                match ctx.principal.expires_at {
                    Some(exp) => {
                        let remaining = (exp - chrono::Utc::now()).to_std().unwrap_or_default();
                        tokio::time::sleep(remaining.min(std::time::Duration::from_secs(3600))).await;
                    }
                    None => std::future::pending::<()>().await,
                }
            } => {
                if !principal_is_active(&state, &ctx.principal) {
                    break;
                }
            }
            msg = stream.next() => {
                // Every inbound frame of any kind stamps liveness before any
                // handling that could wait; only the visibility vote's hidden
                // form claims the background ceiling.
                match &msg {
                    Some(Ok(Message::Text(text))) => liveness.stamp(inbound_signal(text.as_str())),
                    Some(Ok(_)) => liveness.stamp(InboundSignal::Normal),
                    _ => {}
                }
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if is_ordered_input(text.as_str()) {
                            // Waiting here is the backpressure: the socket is read no faster than the input is taken.
                            let _ = input_tx.send(text.as_str().to_string()).await;
                            continue;
                        }
                        let state = state.clone();
                        let ctx = ctx.clone();
                        // Taken here, in arrival order, before the request runs as its own task.
                        let order = ctx.heads.order(text.as_str());
                        // Bound producers as well as queued bytes, per lane (see `ws_lanes`). A full lane never
                        // blocks this reader: the request waits for its permit in its own task, so event and
                        // approval delivery keep flowing, and `order` already fixed its place among subscribes.
                        let placed = ws_lanes::place(text.as_str());
                        let Some(first) = requests.try_acquire(placed.as_ref().unwrap_or(&ws_lanes::Placed::unreadable())) else {
                            // A frame that is not a request has nobody to answer; drop it when there is no room.
                            let Some(placed) = placed else { continue };
                            // Waiting tasks are bounded too. Past the bound the request is refused here, without a
                            // task; only a client that floods a full lane and stops reading its answers waits on this.
                            let Some(slot) = requests.reserve_wait() else {
                                let error = requests.refuse(&placed).ensure_problem();
                                let _ = ctx.out.send(ServerFrame::Response(RpcResponse::err(placed.id, error))).await;
                                continue;
                            };
                            let requests = requests.clone();
                            let closed = closed.clone();
                            tokio::spawn(async move {
                                // A request still waiting when the client leaves never starts.
                                let acquired = tokio::select! {
                                    _ = closed.cancelled() => return,
                                    acquired = requests.acquire(&placed, slot, ws_lanes::PERMIT_WAIT) => acquired,
                                };
                                match acquired {
                                    Ok(permit) => {
                                        let _permit = permit;
                                        handle_text(&state, &ctx, text.as_str(), order).await;
                                    }
                                    Err(error) => {
                                        let _ = ctx.out.send(ServerFrame::Response(RpcResponse::err(placed.id, error.ensure_problem()))).await;
                                    }
                                }
                            });
                            continue;
                        };
                        tokio::spawn(async move {
                            let _permit = first;
                            handle_text(&state, &ctx, text.as_str(), order).await;
                        });
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Binary(_))) => {
                        // The client protocol is JSON-RPC over text frames (#860): say why, then close with the
                        // protocol code once the refusal is written.
                        let message = "Binary frames are not supported; send JSON-RPC as text frames";
                        let refusal = serde_json::json!({ "code": codes::INVALID_REQUEST, "message": message });
                        let _ = ctx.out.send(ServerFrame::Notification(RpcNotification::new("connection.refused", refusal))).await;
                        ctx.out.close_with(CLOSE_UNSUPPORTED_DATA, "binary frames are not supported").await;
                        refused = true;
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        let clean = crate::auth::redact_tokens(&format!("{e}"));
                        tracing::debug!(error = %clean, "ws read error");
                        break;
                    }
                }
            }
            note = async {
                match notes.as_mut() {
                    Some(notes) => notes.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match note {
                    Ok(changed) => {
                        let allowed = ctx.principal.allowed_projects.is_none()
                            || changed
                                .note
                                .as_ref()
                                .is_some_and(|n| n.project_id.is_some_and(|pid| ctx.principal.allows_project(pid)));
                        if allowed {
                            let _ = ctx.out.notify(koko_protocol::methods::NOTES_CHANGED_NOTIFICATION, changed).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(conn = %ctx.id, lagged = n, "client missed note changes");
                    }
                    Err(_) => notes = None,
                }
            }
            changed = async {
                match unread.as_mut() {
                    Some(unread) => unread.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(mut changed) => {
                        if ctx.principal.allowed_projects.is_some() {
                            changed.marks.retain(|mark| {
                                state
                                    .store
                                    .thread_get(mark.thread_id)
                                    .ok()
                                    .flatten()
                                    .is_some_and(|thread| ctx.principal.allows_project(thread.project_id))
                            });
                        }
                        let _ = ctx.out.notify(koko_protocol::methods::THREADS_UNREAD_CHANGED_NOTIFICATION, changed).await;
                    }
                    // Each notification carries the whole list; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => unread = None,
                }
            }
            task = async {
                match tasks.as_mut() {
                    Some(tasks) => tasks.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match task {
                    Ok(changed) => {
                        let allowed = ctx.principal.allowed_projects.is_none()
                            || changed
                                .task
                                .as_ref()
                                .is_some_and(|t| t.project_id.is_some_and(|pid| ctx.principal.allows_project(pid)));
                        if allowed {
                            let _ = ctx.out.notify(koko_protocol::methods::TASK_ITEMS_CHANGED_NOTIFICATION, changed).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(conn = %ctx.id, lagged = n, "client missed task changes");
                    }
                    Err(_) => tasks = None,
                }
            }
            changed = async {
                match pals_changed.as_mut() {
                    Some(pals) => pals.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => {
                        let _ = ctx.out.notify(koko_protocol::PALS_CHANGED_NOTIFICATION, changed).await;
                    }
                    // Clients re-read the whole list; one late notice is enough.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = ctx.out.notify(koko_protocol::PALS_CHANGED_NOTIFICATION, koko_protocol::PalsChangedNotification::default()).await;
                    }
                    Err(_) => pals_changed = None,
                }
            }
            changed = async {
                match pal_groups_changed.as_mut() {
                    Some(groups) => groups.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => {
                        let _ = ctx.out.notify(koko_protocol::PAL_GROUPS_CHANGED_NOTIFICATION, changed).await;
                    }
                    // A missed notice is only a missed refresh; the next one brings the client up to date.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => pal_groups_changed = None,
                }
            }
            changed = async {
                match pal_channels_changed.as_mut() {
                    Some(channels) => channels.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => {
                        let _ = ctx.out.notify(koko_protocol::PAL_CHANNELS_CHANGED_NOTIFICATION, changed).await;
                    }
                    // Clients re-read the whole list; one late notice is enough.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = ctx
                            .out
                            .notify(koko_protocol::PAL_CHANNELS_CHANGED_NOTIFICATION, koko_protocol::PalChannelsChangedNotification::default())
                            .await;
                    }
                    Err(_) => pal_channels_changed = None,
                }
            }
            changed = async {
                match memory_changed.as_mut() {
                    Some(memory) => memory.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => {
                        let _ = ctx.out.notify(koko_protocol::MEMORY_CHANGED_NOTIFICATION, changed).await;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(conn = %ctx.id, lagged = n, "client missed memory changes");
                    }
                    Err(_) => memory_changed = None,
                }
            }
            changed = async {
                match project_memory_changed.as_mut() {
                    Some(memory) => memory.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => {
                        let allowed = matches!(changed.scope, koko_protocol::MemoryScope::Project { project_id } if ctx.principal.allows_project(project_id));
                        if allowed {
                            let _ = ctx.out.notify(koko_protocol::MEMORY_CHANGED_NOTIFICATION, changed).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(conn = %ctx.id, lagged = n, "client missed project memory changes");
                    }
                    Err(_) => project_memory_changed = None,
                }
            }
            schedule = async {
                match schedules.as_mut() {
                    Some(schedules) => schedules.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match schedule {
                    Ok(changed) => {
                        let allowed = ctx.principal.allowed_projects.is_none()
                            || changed.schedule.as_ref().is_some_and(|s| ctx.principal.allows_project(s.project_id));
                        if allowed {
                            let _ = ctx.out.notify(koko_protocol::SCHEDULES_CHANGED_NOTIFICATION, changed).await;
                        }
                    }
                    // Each one carries the whole schedule; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => schedules = None,
                }
            }
            changed = async {
                match projects.as_mut() {
                    Some(projects) => projects.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(mut changed) => {
                        if ctx.principal.allowed_projects.is_some() {
                            changed.projects.retain(|p| ctx.principal.allows_project(p.id));
                        }
                        let _ = ctx.out.notify(koko_protocol::methods::PROJECTS_CHANGED_NOTIFICATION, changed).await;
                    }
                    // Each notification carries the whole list; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => projects = None,
                }
            }
            changed = async {
                match outbox.as_mut() {
                    Some(outbox) => outbox.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(item) => {
                        if ctx.principal.allows_machine(&item.target) {
                            let _ = ctx.out.notify(koko_protocol::OUTBOX_CHANGED_NOTIFICATION, item).await;
                        }
                    }
                    // A missed item shows the next time the list is read.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => outbox = None,
                }
            }
            event = async {
                match utility.as_mut() {
                    Some(utility) => utility.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match event {
                    Ok((method, params)) => {
                        let allowed = if ctx.principal.allowed_projects.is_none() && ctx.principal.allowed_machines.is_none() {
                            true
                        } else if method == koko_protocol::PROVISION_CHANGED_NOTIFICATION {
                            let pid_ok = params
                                .get("project_id")
                                .and_then(|v| v.as_str())
                                .and_then(|s| s.parse::<ProjectId>().ok())
                                .is_some_and(|pid| ctx.principal.allows_project(pid));
                            let mid_ok = params
                                .get("target")
                                .and_then(|v| v.as_str())
                                .is_some_and(|mid| ctx.principal.allows_machine(mid));
                            pid_ok && mid_ok
                        } else {
                            false
                        };
                        if allowed {
                            let _ = ctx.out.notify(method, params).await;
                        }
                    }
                    // Progress repeats and lists carry everything; a missed one is covered by the next.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => utility = None,
                }
            }
            progress = async {
                match workspace_progress.as_mut() {
                    Some(progress) => progress.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match progress {
                    Ok(progress) => {
                        if ctx.thread_allowed(&state, progress.thread_id).await {
                            let _ = ctx.out.notify(koko_protocol::methods::THREADS_WORKSPACE_PROGRESS_NOTIFICATION, progress).await;
                        }
                    }
                    // Progress is transient; the create's result settles it.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => workspace_progress = None,
                }
            }
            progress = async {
                match session_progress.as_mut() {
                    Some(progress) => progress.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match progress {
                    Ok(progress) => {
                        if ctx.thread_allowed(&state, progress.thread_id).await {
                            let _ = ctx.out.notify(koko_protocol::methods::THREADS_SESSION_PROGRESS_NOTIFICATION, progress).await;
                        }
                    }
                    // Progress is transient; the next update or turn end settles it.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => session_progress = None,
                }
            }
            changed = async {
                match spaces.as_mut() {
                    Some(spaces) => spaces.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    Ok(changed) => { let _ = ctx.out.notify(koko_protocol::methods::SPACES_CHANGED_NOTIFICATION, changed).await; }
                    // Each notification carries the whole list; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => spaces = None,
                }
            }
            request = async {
                match preview_requests.as_mut() {
                    Some(requests) => requests.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match request {
                    Ok(request) => {
                        if ctx.thread_allowed(&state, request.thread_id).await {
                            let _ = ctx.out.notify(koko_protocol::methods::PREVIEW_OPEN_REQUESTED_NOTIFICATION, request).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => preview_requests = None,
                }
            }
            updated = async {
                match settings.as_mut() {
                    Some(settings) => settings.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match updated {
                    Ok(updated) => { state.orchestrator.usage().settings_changed(); let _ = ctx.out.notify("settings.changed", serde_json::json!({ "settings": updated })).await; }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => { let _ = ctx.out.notify("settings.changed", serde_json::json!({ "settings": state.settings.get() })).await; }
                    Err(_) => settings = None,
                }
            }
            progress = async {
                match request_progress.as_mut() {
                    Some(progress) => progress.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match progress {
                    Ok(progress) => {
                        if ctx.thread_allowed(&state, progress.thread_id).await {
                            // A paired phone sees a card's step, never the sign-in page, code or terminal.
                            let progress = if ctx.principal.has(Scope::AccountsWrite) { progress } else { redact_progress(progress) };
                            let _ = ctx.out.notify(koko_protocol::methods::REQUESTS_PROGRESS_NOTIFICATION, progress).await;
                        }
                    }
                    // Clients also read `requests.progress`, so a missed step is recovered.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => request_progress = None,
                }
            }
            login = async {
                match account_logins.as_mut() {
                    Some(logins) => logins.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match login {
                    Ok(login) => {
                        // A paired phone sees progress, never the sign-in page or code.
                        let login = if ctx.principal.has(Scope::AccountsWrite) { login } else { crate::account_login::for_observer(login) };
                        let _ = ctx.out.notify(koko_protocol::methods::ACCOUNTS_LOGIN_CHANGED_NOTIFICATION, login).await;
                    }
                    // Clients also poll `providers.accounts.login.get`, so a missed phase is recovered.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => account_logins = None,
                }
            }
            update = async {
                match session_imports.as_mut() {
                    Some(updates) => updates.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                use crate::session_import::SessionsEvent;
                use koko_protocol::methods::*;
                match update {
                    Ok(SessionsEvent::Scan(scan)) => { let _ = ctx.out.notify(SESSIONS_SCAN_CHANGED_NOTIFICATION, scan).await; }
                    Ok(SessionsEvent::Progress(progress)) => { let _ = ctx.out.notify(SESSIONS_IMPORT_PROGRESS_NOTIFICATION, progress).await; }
                    Ok(SessionsEvent::Finished(finished)) => { let _ = ctx.out.notify(SESSIONS_IMPORT_FINISHED_NOTIFICATION, finished).await; }
                    // Clients also read `sessions.scan_get` / `sessions.import_get`, so a missed step is recovered.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => session_imports = None,
                }
            }
            reclaim = async {
                match storage_progress.as_mut() {
                    Some(updates) => updates.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match reclaim {
                    Ok(status) => { let _ = ctx.out.notify(crate::storage::NOTIFICATION, status).await; }
                    // Clients also read `storage.stats`, so a missed step is recovered.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => storage_progress = None,
                }
            }
            child = async {
                match remote_children.as_mut() {
                    Some(children) => children.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match child {
                    Ok(child) => {
                        if ctx.thread_allowed(&state, child.parent_thread_id).await {
                            let _ = ctx.out.notify(koko_protocol::methods::DELEGATIONS_REMOTE_CHANGED_NOTIFICATION, child).await;
                        }
                    }
                    // Records were missed: the client is told to read `delegations.remote_list` again.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = ctx.out.notify(koko_protocol::methods::DELEGATIONS_REMOTE_RESYNC_NOTIFICATION, serde_json::json!({})).await;
                    }
                    Err(_) => remote_children = None,
                }
            }
            limits = async {
                match usage.as_mut() {
                    Some(usage) => usage.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match limits {
                    Ok(changed) => { let _ = ctx.out.notify(koko_protocol::methods::USAGE_LIMITS_CHANGED_NOTIFICATION, changed).await; }
                    // Each notification carries the whole cache; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => usage = None,
                }
            }
            updates = async {
                match harness_updates.as_mut() {
                    Some(updates) => updates.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match updates {
                    Ok(updates) => {
                        let params = koko_protocol::methods::HarnessUpdatesResult { updates };
                        let _ = ctx.out.notify(koko_protocol::methods::HARNESS_UPDATES_CHANGED_NOTIFICATION, params).await;
                    }
                    // Each notification carries the whole list; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => harness_updates = None,
                }
            }
            health = async {
                match helper_health.as_mut() {
                    Some(health) => health.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match health {
                    Ok(health) => {
                        let _ = ctx.out.notify(koko_protocol::methods::HELPER_HEALTH_CHANGED_NOTIFICATION, health).await;
                    }
                    // Each notification carries the whole list; the next one catches up.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => helper_health = None,
                }
            }
            notice = async {
                match app_update_notices.as_mut() {
                    Some(notices) => notices.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match notice {
                    Ok(notice) if notice.connection == ctx.id => {
                        let params = koko_protocol::methods::AppUpdateRequestedNotification { version: notice.version, automatic: notice.automatic };
                        let _ = ctx.out.notify(koko_protocol::methods::APP_UPDATE_REQUESTED_NOTIFICATION, params).await;
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => app_update_notices = None,
                }
            }
            changed = async {
                match screen_changes.as_mut() {
                    Some(changes) => changes.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match changed {
                    // In a task of its own: finding out what the system allows can take a moment.
                    Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let (state, ctx) = (state.clone(), ctx.clone());
                        tokio::spawn(async move {
                            let status = crate::screen::status(&state, ctx.screen_caller()).await;
                            let _ = ctx.out.notify(SCREEN_CHANGED_NOTIFICATION, status).await;
                        });
                    }
                    Err(_) => screen_changes = None,
                }
            }
            activity = async {
                match terminal_activity.as_mut() {
                    Some(activity) => activity.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match activity {
                    Ok(activity) => {
                        // Light background sync (#655): this connection asked
                        // for no terminal reports until its computer is shown.
                        if !ctx.terminal_activity_enabled() {
                            continue;
                        }
                        let allowed = match activity.thread_id {
                            Some(thread_id) => ctx.thread_allowed(&state, thread_id).await,
                            None => ctx.principal.allowed_projects.is_none(),
                        };
                        if allowed {
                            let _ = ctx.out.notify(koko_protocol::methods::TERMINAL_ACTIVITY_NOTIFICATION, activity).await;
                        }
                    }
                    // Heartbeats repeat and a missed exit still shows in the
                    // terminal list; never let a slow client stall the loop.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => terminal_activity = None,
                }
            }
            ev = live.recv() => {
                match ev {
                    Ok(ev) => ctx.deliver_live(&state, &ev).await,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(conn = %ctx.id, lagged = n, "client fell behind; asking it to resubscribe");
                        let _ = ctx.out.send(ServerFrame::Notification(RpcNotification::new("events.lagged", serde_json::json!({ "dropped": n })))).await;
                    }
                    Err(_) => break,
                }
            }
        }
    }
    for (_, h) in ctx.terminal_subs.lock().await.drain() {
        h.abort();
    }
    if let Some(forwarder) = network_changes {
        forwarder.abort();
    }
    state.app_updates.detach(ctx.id);
    // A refused connection lets the writer send the refusal and close frame before tearing down.
    if refused {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut writer).await;
    }
    closed.cancel();
    drop(ctx);
    watchdog.abort();
    writer.abort();
    input_lane.abort();
    tracing::info!("client disconnected");
}

/// Send `network.changed` (the whole [`koko_protocol::NetworkStatus`]) whenever the members, the found list or a link
/// changed: a member coming online, going offline or being added. Clients resync their machine list from it, so a
/// machine that came back is dialed again without an app restart. The status is built once per burst of changes for
/// every connection (`status::subscribe_changes`).
fn forward_network_changes(
    mut feed: tokio::sync::watch::Receiver<Option<Arc<koko_protocol::NetworkStatus>>>,
    out: Outbox,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while feed.changed().await.is_ok() {
            let status = feed.borrow_and_update().clone();
            let Some(status) = status else { continue };
            if out.notify(koko_protocol::NETWORK_CHANGED_NOTIFICATION, &*status).await.is_err() {
                break;
            }
        }
    })
}

/// A frame sink over a connection's outbox and a data lane: what a [`PeerLink`] writes to on the accepting side. Control
/// frames keep the outbox's 30 s limit (a socket that takes nothing for that long is broken); stream data waits in the
/// lane for as long as the route needs.
struct OutboxSink {
    out: Outbox,
    bulk: peers::BulkLane,
}

#[async_trait::async_trait]
impl FrameSink for OutboxSink {
    async fn send(&self, frame: Value) -> bool {
        self.out.send(frame).await.is_ok()
    }

    async fn send_bulk(&self, frame: peers::Outgoing) -> bool {
        self.bulk.send(frame).await
    }
}

/// The message for a member's socket of a frame [`peers::next_frame`] picked, and the budget to release once it is sent.
fn machine_message(frame: Result<QueuedFrame, peers::BulkFrame>) -> (Message, Option<tokio::sync::OwnedSemaphorePermit>) {
    match frame {
        Ok(QueuedFrame { text, _permit, .. }) => (Message::Text(text.into()), Some(_permit)),
        Err(data) => {
            let (message, held) = data.into_parts();
            let message = match message {
                peers::Outgoing::Text(text) => Message::Text(text.into()),
                peers::Outgoing::Binary(bytes) => Message::Binary(bytes.into()),
            };
            (message, Some(held))
        }
    }
}

/// Serve a session socket from another member (design §3.3): one JSON-RPC link used both ways. It
/// is not a client connection: it takes no subscriptions and does not count as activity, so a quiet
/// daemon can still exit while peers hold sessions to it.
async fn run_machine(state: AppState, socket: WebSocket, principal: Principal) {
    let PrincipalKind::Machine { machine_id, .. } = principal.kind.clone() else { return };
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<QueuedFrame>(64);
    let (ping_tx, mut ping_rx) = mpsc::channel::<()>(1);
    let closed = tokio_util::sync::CancellationToken::new();
    let out = Outbox { sender: out_tx, budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)), closed: closed.clone() };
    let (bulk, mut bulk_rx) = peers::BulkLane::new(closed.clone());
    let link = PeerLink::new(
        machine_id,
        Direction::Accepted,
        Some(principal.token_id),
        principal.scopes.clone(),
        Arc::new(OutboxSink { out, bulk }),
    );
    let writer_link = link.clone();
    let writer_closed = closed.clone();
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = writer_link.closed() => break,
                _ = writer_closed.cancelled() => break,
                ping = ping_rx.recv() => match ping {
                    Some(()) => if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break },
                    None => break,
                },
                // Control frames first, then stream data.
                frame = peers::next_frame(&mut out_rx, &mut bulk_rx) => match frame {
                    Some(frame) => {
                        let (message, _held) = machine_message(frame);
                        if sink.send(message).await.is_err() { break }
                    }
                    None => break,
                },
            }
        }
        writer_link.close();
        writer_closed.cancel();
        let _ = sink.close().await;
    });
    let timing = state.network.timing.clone();
    let mut revoked = state.revoked_tokens.subscribe();
    let mut beat = tokio::time::interval(timing.ping_every);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    peers::accept(&state, link.clone());
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = link.closed() => break,
            _ = closed.cancelled() => break,
            notice = revoked.recv() => {
                if matches!(notice, Ok(id) if id == principal.token_id) { break; }
            }
            _ = beat.tick() => {
                // A machine that was removed is told so on this socket, which then closes by itself: the removal's own
                // push may not have reached it, and no member opens another session with it.
                let removed = !state.network.membership().is_some_and(|membership| membership.is_member(&link.machine_id));
                if removed || link.saying_farewell() {
                    state.network.say_farewell(link.clone());
                    continue;
                }
                // Three missed pings, or a grant, membership or policy that no longer allows the session.
                if link.idle_for() > timing.dead_after || !principal_is_active(&state, &principal) {
                    tracing::info!(target: "koko::network::session", machine = %link.machine_id, "closing a session that went quiet or lost its grant");
                    break;
                }
                let _ = ping_tx.try_send(());
            }
            frame = stream.next() => match frame {
                Some(Ok(Message::Text(text))) => peers::inbound(&state, &link, text.as_str()).await,
                Some(Ok(Message::Binary(frame))) => peers::inbound_binary(&state, &link, &frame),
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(_)) => link.touch(),
                Some(Err(error)) => {
                    let clean = crate::auth::redact_tokens(&format!("{error}"));
                    tracing::debug!(error = %clean, "peer socket read error");
                    break;
                }
            }
        }
    }
    closed.cancel();
    peers::accepted_ended(&state, &link);
    writer.abort();
}

/// What a client without `access:write` may see of a card's progress.
pub(crate) fn redact_progress(mut progress: koko_protocol::RequestProgress) -> koko_protocol::RequestProgress {
    progress.url = None;
    progress.user_code = None;
    progress.terminal = None;
    progress
}

/// Frames the ordered input lane carries: how many may wait for the PTY.
const INPUT_LANE_FRAMES: usize = 1024;

/// Whether a text frame carries keystrokes, which must arrive in the order they were made: `terminals.input` or
/// `screen.input` (cheap substring test first; the parse only runs for candidates).
fn is_ordered_input(text: &str) -> bool {
    const METHODS: [&str; 2] = ["terminals.input", "screen.input"];
    METHODS.iter().any(|method| text.contains(method))
        && serde_json::from_str::<Value>(text)
            .is_ok_and(|v| v.get("method").and_then(Value::as_str).is_some_and(|method| METHODS.contains(&method)))
}

/// The answer to a frame that does not parse. Line and column only: the
/// parser's own message can quote frame content (a wrong `jsonrpc` value, a
/// mistyped field), and a malformed frame must not become a way to read
/// content back out of an error. See RESOURCE-BUDGETS.md.
fn parse_error_response(error: &serde_json::Error) -> RpcResponse {
    RpcResponse::err(
        RpcId::Number(0),
        RpcError::new(codes::PARSE_ERROR, format!("Parse error at line {} column {}", error.line(), error.column())).ensure_problem(),
    )
}

async fn handle_text(state: &AppState, ctx: &Arc<ConnectionCtx>, text: &str, order: RequestOrder) {
    // Invalid Unicode (a lone surrogate from a JS client string) is refused
    // before dispatch, answered to the request that sent it: as a parse
    // error it would go to id 0 and the sender would wait out its timeout.
    if let Some((id, error)) = crate::invalid_unicode::reject(text) {
        let resp = RpcResponse::err(id.unwrap_or(RpcId::Number(0)), error);
        let _ = ctx.out.send(ServerFrame::Response(resp)).await;
        return;
    }
    let frame: ClientFrame = match serde_json::from_str(text) {
        Ok(f) => f,
        Err(e) => {
            let _ = ctx.out.send(ServerFrame::Response(parse_error_response(&e))).await;
            return;
        }
    };
    let req = match frame {
        ClientFrame::Request(r) => r,
        ClientFrame::Notification(_) => return,
    };
    if !principal_is_active(state, &ctx.principal) {
        let _ = ctx
            .out
            .send(ServerFrame::Response(RpcResponse::err(
                req.id,
                RpcError::new(codes::UNAUTHORIZED, "Device access expired or was revoked").ensure_problem(),
            )))
            .await;
        ctx.out.closed.cancel();
        return;
    }
    let ticket = match order {
        RequestOrder::Subscribe(ticket) => Some(ticket),
        RequestOrder::AfterSubscribes(issued) => {
            ctx.heads.wait_for_heads_before(issued).await;
            None
        }
        RequestOrder::Unordered => None,
    };
    if req.method == "events.subscribe" && ctx.principal.has(Scope::OrchestrationRead) {
        ctx.establish_subscription(state, req.id, req.params, ticket).await;
        return;
    }
    drop(ticket);
    let result = match crate::policy::authorize(state, &ctx.principal, &req.method) {
        Err(error) => Err(error),
        Ok(()) => crate::rpc::dispatch_with_command(state, ctx, req.command_id.as_deref(), &req.method, req.params).await,
    };
    let resp = match result {
        Ok(v) => RpcResponse::ok(req.id, v),
        // Every error a client sees carries `data.problem`, so it can show plain words and a fix.
        Err(e) => RpcResponse::err(req.id, e.ensure_problem()),
    };
    let _ = ctx.out.send(ServerFrame::Response(resp)).await;
}

#[cfg(test)]
mod memory_tests {
    use super::*;
    #[tokio::test]
    async fn oversized_frame_holds_budget_until_writer_releases_it_and_cancel_wakes_waiters() {
        let (sender, mut receiver) = mpsc::channel(64);
        let out = Outbox {
            sender,
            budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)),
            closed: tokio_util::sync::CancellationToken::new(),
        };
        let frame = || ServerFrame::Notification(RpcNotification::new("test", serde_json::json!({"data": "x".repeat(OUTBOX_BYTES + 1)})));
        out.send(frame()).await.unwrap();
        assert_eq!(out.budget.available_permits(), 0);
        let received = receiver.recv().await.unwrap();
        assert!(received.text.len() > OUTBOX_BYTES);
        assert_eq!(out.budget.available_permits(), 0);
        let waiting = {
            let out = out.clone();
            tokio::spawn(async move { out.send(ServerFrame::Notification(RpcNotification::new("next", Value::Null))).await })
        };
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(received);
        waiting.await.unwrap().unwrap();
        drop(receiver.recv().await.unwrap());
        assert_eq!(out.budget.available_permits(), OUTBOX_BYTES);
        out.send(frame()).await.unwrap();
        let waiting = {
            let out = out.clone();
            tokio::spawn(async move { out.send(ServerFrame::Notification(RpcNotification::new("next", Value::Null))).await })
        };
        out.closed.cancel();
        assert!(waiting.await.unwrap().is_err());
    }

    /// A member's session over a slow route (256 KiB/s) while twelve streams each push 4 MiB in 1 MiB messages: 48 MiB,
    /// about three minutes of sending. With data in the outbox, the 30 s send limit ended the session; now the streams
    /// wait for room, the session stays up, every byte arrives, and an answer queued meanwhile goes out on the next write.
    #[tokio::test(start_paused = true)]
    async fn a_slow_route_backs_stream_data_up_without_ending_the_session_and_answers_go_first() {
        use peers::Outgoing;
        use std::time::Duration;
        const RATE: f64 = 256.0 * 1024.0;
        const STREAMS: usize = 12;
        const MESSAGES: usize = 4;
        const MESSAGE: usize = 1024 * 1024;
        let closed = tokio_util::sync::CancellationToken::new();
        let (sender, mut out_rx) = mpsc::channel(64);
        let out = Outbox { sender, budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)), closed: closed.clone() };
        let (bulk, mut bulk_rx) = peers::BulkLane::new(closed.clone());
        let sink = Arc::new(OutboxSink { out, bulk });
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel::<(String, tokio::time::Instant)>();
        let writer = tokio::spawn(async move {
            let mut data = 0usize;
            while let Some(frame) = peers::next_frame(&mut out_rx, &mut bulk_rx).await {
                let (message, _held) = machine_message(frame);
                match message {
                    Message::Binary(bytes) => {
                        tokio::time::sleep(Duration::from_secs_f64(bytes.len() as f64 / RATE)).await;
                        data += bytes.len();
                        if data == STREAMS * MESSAGES * MESSAGE {
                            return data;
                        }
                    }
                    Message::Text(text) => {
                        let _ = seen_tx.send((text.to_string(), tokio::time::Instant::now()));
                    }
                    _ => {}
                }
            }
            data
        });
        let streams: Vec<_> = (0..STREAMS)
            .map(|stream| {
                let sink = sink.clone();
                tokio::spawn(async move {
                    for _ in 0..MESSAGES {
                        if !sink.send_bulk(Outgoing::Binary(vec![stream as u8; MESSAGE])).await {
                            return false;
                        }
                    }
                    true
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_secs(40)).await;
        let asked = tokio::time::Instant::now();
        assert!(sink.send(serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": {}})).await, "an answer is queued at once");
        let (answer, sent) = seen_rx.recv().await.unwrap();
        assert!(answer.contains("\"id\":1"));
        assert!(sent - asked <= Duration::from_secs_f64(MESSAGE as f64 / RATE + 0.5), "the answer waited behind data: {:?}", sent - asked);
        for stream in streams {
            assert!(stream.await.unwrap(), "every stream completes");
        }
        assert_eq!(writer.await.unwrap(), STREAMS * MESSAGES * MESSAGE);
        assert!(!closed.is_cancelled(), "the session survives the slow route");
    }
}

#[cfg(test)]
mod typed_notification_memory_tests {
    use super::*;

    fn event(output: Value) -> ThreadEvent {
        ThreadEvent {
            seq: 17,
            thread_id: ThreadId::nil(),
            turn_id: Some(TurnId::nil()),
            at: "2026-09-17T00:00:00Z".parse().unwrap(),
            payload: EventPayload::ToolCallCompleted {
                tool_call_id: "a:b\n\0é".into(),
                output,
                output_omitted: false,
                stream_recoverable: false,
                is_error: false,
                result_unknown: false,
            },
        }
    }

    fn assert_typed_wire<T: serde::Serialize>(method: &'static str, params: T) {
        let old = ServerFrame::Notification(RpcNotification::new(method, serde_json::to_value(&params).unwrap()));
        let new = TypedNotification { jsonrpc: JsonRpcVersion, method, params };
        assert_eq!(serde_json::to_string(&new).unwrap(), serde_json::to_string(&old).unwrap());
    }

    #[test]
    fn borrowed_event_matches_owned_notification_wire_bytes() {
        for output in
            [Value::Null, serde_json::json!([null, true, -3, 0.125, "😀\n\"\\\0"]), serde_json::json!({ "long": "x".repeat(1024 * 1024) })]
        {
            let event = event(output);
            for turn_id in [None, Some(TurnId::nil())] {
                let event = ThreadEvent { turn_id, ..event.clone() };
                let params =
                    BorrowedEventNotification { subscription_id: SubscriptionId::nil(), event: &event, additional_subscription_ids: None };
                let old = ServerFrame::Notification(RpcNotification::new(
                    EVENT_NOTIFICATION,
                    serde_json::to_value(EventNotification {
                        subscription_id: SubscriptionId::nil(),
                        event: event.clone(),
                        additional_subscription_ids: Vec::new(),
                    })
                    .unwrap(),
                ));
                let new = TypedNotification { jsonrpc: JsonRpcVersion, method: EVENT_NOTIFICATION, params };
                let wire = serde_json::to_string(&new).unwrap();
                assert_eq!(wire, serde_json::to_string(&old).unwrap());
                assert!(matches!(serde_json::from_str::<ServerFrame>(&wire).unwrap(), ServerFrame::Notification(_)));
            }
        }
    }

    #[test]
    fn compact_subscription_event_replaces_only_large_completion_payload() {
        let original = event(serde_json::json!({ "long": "x".repeat(koko_store::LARGE_TOOL_OUTPUT_BYTES + 1) }));
        let compact = compact_tool_completion(&original).expect("large completion should be compacted");
        let EventPayload::ToolCallCompleted { output, output_omitted, stream_recoverable, tool_call_id, is_error, result_unknown: false } =
            &compact.payload
        else {
            panic!("expected tool completion")
        };
        assert_eq!(tool_call_id, "a:b\n\0é");
        assert_eq!(output, &Value::Null);
        assert!(*output_omitted);
        assert!(*stream_recoverable);
        assert!(!is_error);
        assert!(serde_json::to_string(&compact).unwrap().len() < 512);

        let small = event(serde_json::json!("ok"));
        assert!(compact_tool_completion(&small).is_none());
        let marked = mark_stream_recoverable(&small).expect("small completion remains stream-recoverable");
        assert!(matches!(marked.payload, EventPayload::ToolCallCompleted { stream_recoverable: true, .. }));
        let full_wire = serde_json::to_value(&small.payload).unwrap();
        assert!(full_wire.get("output_omitted").is_none(), "legacy full wire stays unchanged");
    }

    #[test]
    fn typed_ready_and_terminal_notifications_preserve_wire_fields() {
        use koko_protocol::methods::*;
        assert_typed_wire(EVENTS_READY_NOTIFICATION, EventsReadyNotification { subscription_id: SubscriptionId::nil(), head_seq: 123 });
        assert_typed_wire(
            TERMINAL_OUTPUT_NOTIFICATION,
            TerminalOutputNotification { terminal_id: TerminalId::nil(), data: "AAECAw==".into(), replay: false },
        );
        assert_typed_wire(TERMINAL_EXITED_NOTIFICATION, TerminalExitedNotification { terminal_id: TerminalId::nil(), exit_code: None });
        assert_typed_wire(TERMINAL_EXITED_NOTIFICATION, TerminalExitedNotification { terminal_id: TerminalId::nil(), exit_code: Some(2) });
    }

    #[tokio::test]
    async fn queued_wire_owns_data_after_borrowed_source_drops() {
        let (sender, mut receiver) = mpsc::channel(1);
        let out = Outbox {
            sender,
            budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)),
            closed: tokio_util::sync::CancellationToken::new(),
        };
        {
            let event = event(serde_json::json!({ "preserved": "😀\n" }));
            out.notify(
                EVENT_NOTIFICATION,
                BorrowedEventNotification { subscription_id: SubscriptionId::nil(), event: &event, additional_subscription_ids: None },
            )
            .await
            .unwrap();
        }
        let queued = receiver.recv().await.unwrap();
        let wire: Value = serde_json::from_str(&queued.text).unwrap();
        assert_eq!(wire["params"]["event"]["output"]["preserved"], "😀\n");
        assert_eq!(out.budget.available_permits(), OUTBOX_BYTES - queued.text.len());
        drop(queued);
        assert_eq!(out.budget.available_permits(), OUTBOX_BYTES);
    }

    #[tokio::test]
    async fn typed_large_frames_obey_existing_budget_and_cancellation() {
        use koko_protocol::methods::*;
        let (sender, mut receiver) = mpsc::channel(1);
        let out = Outbox {
            sender,
            budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)),
            closed: tokio_util::sync::CancellationToken::new(),
        };
        out.notify(
            TERMINAL_OUTPUT_NOTIFICATION,
            TerminalOutputNotification { terminal_id: TerminalId::nil(), data: "x".repeat(OUTBOX_BYTES + 1), replay: false },
        )
        .await
        .unwrap();
        let queued = receiver.recv().await.unwrap();
        assert!(queued.text.len() > OUTBOX_BYTES);
        assert_eq!(out.budget.available_permits(), 0);
        let waiting = {
            let out = out.clone();
            tokio::spawn(async move {
                out.notify(
                    TERMINAL_OUTPUT_NOTIFICATION,
                    TerminalOutputNotification { terminal_id: TerminalId::nil(), data: "next".into(), replay: false },
                )
                .await
            })
        };
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        out.closed.cancel();
        assert!(waiting.await.unwrap().is_err());
        drop(queued);
        assert_eq!(out.budget.available_permits(), OUTBOX_BYTES);
        assert!(receiver.try_recv().is_err());
    }
}

#[cfg(test)]
mod resource_budget_tests {
    use super::*;

    fn ctx() -> ConnectionCtx {
        let (sender, _receiver) = mpsc::channel(64);
        ConnectionCtx {
            id: Uuid::now_v7(),
            principal: Principal {
                token_id: Uuid::nil(),
                label: "budget test".into(),
                scopes: Vec::new(),
                kind: PrincipalKind::Device,
                role: None,
                expires_at: None,
                allowed_machines: None,
                allowed_projects: None,
            },
            route: crate::screen::Route::Local,
            heads: Arc::new(SubscribeHeads::default()),
            delivery: Mutex::new(()),
            subs: Mutex::new(HashMap::new()),
            thread_projects: Mutex::new(HashMap::new()),
            terminal_subs: Mutex::new(HashMap::new()),
            terminal_activity: AtomicBool::new(true),
            out: Outbox {
                sender,
                budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)),
                closed: tokio_util::sync::CancellationToken::new(),
            },
        }
    }

    fn delta(seq: i64) -> ThreadEvent {
        ThreadEvent {
            seq,
            thread_id: ThreadId::nil(),
            turn_id: Some(TurnId::nil()),
            at: "2026-12-28T00:00:00Z".parse().unwrap(),
            payload: EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "line\n".into() },
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_queue_drops_stream_chunks_then_sends_one_gap_signal_and_stays_open() {
        // #860: two frames of room and a client that reads nothing past the grace. The third chunk is dropped, the
        // subscription gets exactly one `events.lagged`
        // naming it after the queued frames, and it hears nothing live until it resubscribes.
        let (sender, mut receiver) = mpsc::channel(2);
        let mut ctx = ctx();
        ctx.out.sender = sender;
        let ctx = Arc::new(ctx);
        let id = ctx.subscribe(None, 0, true, false).await.unwrap();
        let other = ctx.subscribe(None, 0, true, false).await.unwrap();
        ctx.deliver_lossy(&delta(1), vec![(id, true, false)]).await;
        ctx.deliver_lossy(&delta(2), vec![(id, true, false)]).await;
        let flooding = {
            let ctx = ctx.clone();
            tokio::spawn(async move { ctx.deliver_lossy(&delta(3), vec![(id, true, false)]).await })
        };
        // The queue stays full past the grace: the third chunk is dropped and its gap signal waits for room.
        while !ctx.subs.lock().await[&id].gapped {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let mut methods = Vec::new();
        for _ in 0..3 {
            let frame = receiver.recv().await.unwrap();
            let value: Value = serde_json::from_str(&frame.text).unwrap();
            methods.push((value["method"].as_str().unwrap().to_owned(), value["params"].clone()));
        }
        flooding.await.unwrap();
        assert_eq!(methods[0].1["event"]["seq"], 1);
        assert_eq!(methods[1].1["event"]["seq"], 2);
        assert_eq!(methods[2].0, "events.lagged");
        assert_eq!(methods[2].1["subscription_id"], serde_json::json!(id));
        assert!(receiver.try_recv().is_err(), "exactly one gap signal");
        let subs = ctx.subs.lock().await;
        assert!(subs[&id].gapped, "no more live events for the gapped subscription");
        assert!(!subs[&other].gapped, "a subscription that missed nothing keeps streaming");
        assert!(!ctx.out.closed.is_cancelled(), "the connection stays open");
    }

    #[tokio::test(start_paused = true)]
    async fn a_burst_into_a_client_that_keeps_reading_drops_nothing() {
        // #860: one frame of room, a reader that takes 10 ms per frame. Every chunk waits less than the grace.
        let (sender, mut receiver) = mpsc::channel(1);
        let mut ctx = ctx();
        ctx.out.sender = sender;
        let ctx = Arc::new(ctx);
        let id = ctx.subscribe(None, 0, true, false).await.unwrap();
        let reader = tokio::spawn(async move {
            let mut seqs = Vec::new();
            while seqs.len() < 20 {
                let frame = receiver.recv().await.unwrap();
                let value: Value = serde_json::from_str(&frame.text).unwrap();
                seqs.push(value["params"]["event"]["seq"].as_i64().unwrap());
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            seqs
        });
        for seq in 1..=20 {
            ctx.deliver_lossy(&delta(seq), vec![(id, true, false)]).await;
        }
        assert_eq!(reader.await.unwrap(), (1..=20).collect::<Vec<_>>());
        assert!(!ctx.subs.lock().await[&id].gapped);
    }

    #[test]
    fn terminal_activity_reports_start_on_and_follow_the_connection_opt_out() {
        // #655: every connection starts with reports on (the behavior before
        // Light background sync); the opt-out is this connection's alone.
        let ctx = ctx();
        assert!(ctx.terminal_activity_enabled());
        ctx.set_terminal_activity(false);
        assert!(!ctx.terminal_activity_enabled());
        ctx.set_terminal_activity(true);
        assert!(ctx.terminal_activity_enabled());
    }

    #[test]
    fn only_the_visibility_vote_signals_foreground_state() {
        assert_eq!(
            inbound_signal(r#"{"jsonrpc":"2.0","id":1,"method":"terminals.visibility","params":{"visible":false}}"#),
            InboundSignal::Backgrounded
        );
        assert_eq!(
            inbound_signal(r#"{"jsonrpc":"2.0","id":1,"method":"terminals.visibility","params":{"visible":true}}"#),
            InboundSignal::Foregrounded,
            "only the visible vote signals foreground"
        );
        assert_eq!(inbound_signal(r#"{"jsonrpc":"2.0","id":1,"method":"daemon.info","params":{}}"#), InboundSignal::Normal);
        assert_eq!(
            inbound_signal(r#"{"jsonrpc":"2.0","id":1,"method":"threads.send","params":{"text":"terminals.visibility"}}"#),
            InboundSignal::Normal,
            "the method name inside another frame's params is not a signal"
        );
        assert_eq!(inbound_signal("not json terminals.visibility"), InboundSignal::Normal);
    }

    #[tokio::test(start_paused = true)]
    async fn background_claims_the_longer_ceiling_until_the_foreground_signal() {
        let timing = LivenessTiming::DEFAULT;
        let start = tokio::time::Instant::now();
        let liveness = Liveness::new(true);
        assert_eq!(liveness.deadline(timing), start + timing.silence);
        liveness.stamp(InboundSignal::Backgrounded);
        assert_eq!(liveness.deadline(timing), start + timing.background_silence);
        tokio::time::advance(std::time::Duration::from_secs(10)).await;
        // A keepalive pong or heartbeat probe from the hidden tab moves the
        // silence deadline but does not cancel the background grace.
        liveness.stamp(InboundSignal::Normal);
        assert_eq!(
            liveness.deadline(timing),
            start + std::time::Duration::from_secs(10) + timing.background_silence,
            "a keepalive frame after backgrounding keeps the longer ceiling"
        );
        liveness.stamp(InboundSignal::Foregrounded);
        assert_eq!(
            liveness.deadline(timing),
            start + std::time::Duration::from_secs(10) + timing.silence,
            "the foreground signal restores the normal ceiling from that frame"
        );
        // A connection that may not claim the ceiling (unauthenticated, or
        // without the visibility vote's scope) gains nothing by signalling.
        let unhonored = Liveness::new(false);
        unhonored.stamp(InboundSignal::Backgrounded);
        assert_eq!(unhonored.deadline(timing), start + std::time::Duration::from_secs(10) + timing.silence);
    }

    fn fast_timing() -> LivenessTiming {
        LivenessTiming {
            ping_every: std::time::Duration::from_millis(10),
            silence: std::time::Duration::from_millis(60),
            background_silence: std::time::Duration::from_millis(300),
        }
    }

    #[tokio::test]
    async fn watchdog_reaps_a_silent_client_even_while_the_writer_never_takes_a_ping() {
        // The ping receiver is held but never drained, as when the writer is
        // blocked inside a send to a peer that stopped reading with event
        // traffic queued behind it: expiry must not wait for the writer.
        let liveness = Arc::new(Liveness::new(true));
        let (ping_tx, _ping_rx) = mpsc::channel::<()>(1);
        let closed = tokio_util::sync::CancellationToken::new();
        let watchdog = spawn_watchdog(liveness, fast_timing(), ping_tx, closed.clone(), Uuid::now_v7());
        tokio::time::timeout(std::time::Duration::from_secs(2), closed.cancelled())
            .await
            .expect("a silent client is closed within the bounded silence");
        watchdog.await.unwrap();
    }

    #[tokio::test]
    async fn watchdog_never_reaps_a_client_that_keeps_answering() {
        let liveness = Arc::new(Liveness::new(true));
        let (ping_tx, mut ping_rx) = mpsc::channel::<()>(1);
        let closed = tokio_util::sync::CancellationToken::new();
        let watchdog = spawn_watchdog(liveness.clone(), fast_timing(), ping_tx, closed.clone(), Uuid::now_v7());
        // Answer well past several silence ceilings, as a client receiving a
        // heavy replay answers keepalives between event frames.
        for _ in 0..12 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            liveness.stamp(InboundSignal::Normal);
            assert!(!closed.is_cancelled(), "an answering client is never closed for silence");
        }
        assert!(ping_rx.try_recv().is_ok(), "keepalive pings were asked for while it answered");
        // Once it does go silent, the same watchdog reaps it.
        tokio::time::timeout(std::time::Duration::from_secs(2), closed.cancelled()).await.expect("silence after answering still reaps");
        watchdog.await.unwrap();
    }

    #[tokio::test]
    async fn backgrounded_client_survives_the_normal_ceiling_and_is_reaped_after_the_longer_one() {
        let liveness = Arc::new(Liveness::new(true));
        liveness.stamp(InboundSignal::Backgrounded);
        let (ping_tx, _ping_rx) = mpsc::channel::<()>(1);
        let closed = tokio_util::sync::CancellationToken::new();
        let watchdog = spawn_watchdog(liveness, fast_timing(), ping_tx, closed.clone(), Uuid::now_v7());
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(!closed.is_cancelled(), "past the normal ceiling, inside the background one");
        tokio::time::timeout(std::time::Duration::from_secs(2), closed.cancelled()).await.expect("reaped after the background ceiling");
        watchdog.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_frame_stamped_just_before_the_deadline_moves_it() {
        // No ping ticks to mask the deadline branch: the watchdog wakes at
        // the deadline it computed before the stamp and must re-read it.
        let timing = LivenessTiming {
            ping_every: std::time::Duration::from_secs(3600),
            silence: std::time::Duration::from_secs(60),
            background_silence: std::time::Duration::from_secs(300),
        };
        let liveness = Arc::new(Liveness::new(true));
        let (ping_tx, _ping_rx) = mpsc::channel::<()>(1);
        let closed = tokio_util::sync::CancellationToken::new();
        let watchdog = spawn_watchdog(liveness.clone(), timing, ping_tx, closed.clone(), Uuid::now_v7());
        tokio::time::advance(std::time::Duration::from_secs(59)).await;
        liveness.stamp(InboundSignal::Normal);
        tokio::time::advance(std::time::Duration::from_secs(30)).await;
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert!(!closed.is_cancelled(), "the stamp at 59 s moved the deadline past 89 s");
        tokio::time::advance(std::time::Duration::from_secs(31)).await;
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert!(closed.is_cancelled(), "silence past the moved deadline still reaps");
        watchdog.await.unwrap();
    }

    #[tokio::test]
    async fn writer_sends_keepalive_pings_ahead_of_queued_event_traffic() {
        let budget = Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES));
        let (out_tx, out_rx) = mpsc::channel::<QueuedFrame>(64);
        for text in ["first", "second"] {
            let permit = budget.clone().acquire_many_owned(1).await.unwrap();
            out_tx.send(QueuedFrame { text: text.into(), _permit: permit, close: None }).await.unwrap();
        }
        let (ping_tx, ping_rx) = mpsc::channel::<()>(1);
        ping_tx.send(()).await.unwrap();
        let (sink, mut sent) = futures::channel::mpsc::channel::<Message>(16);
        let closed = tokio_util::sync::CancellationToken::new();
        let writer = tokio::spawn(run_writer(sink, out_rx, ping_rx, closed.clone()));
        assert!(matches!(sent.next().await, Some(Message::Ping(_))), "the ping jumps the queued frames");
        assert!(matches!(sent.next().await, Some(Message::Text(text)) if text.as_str() == "first"));
        assert!(matches!(sent.next().await, Some(Message::Text(text)) if text.as_str() == "second"));
        closed.cancel();
        writer.await.unwrap();
    }

    #[tokio::test]
    async fn subscriptions_stop_at_the_per_connection_budget_and_unsubscribe_frees_a_slot() {
        let ctx = ctx();
        let mut held = Vec::new();
        for _ in 0..MAX_SUBSCRIPTIONS_PER_CONNECTION {
            held.push(ctx.subscribe(None, 0, true, false).await.expect("within budget"));
        }
        assert!(ctx.subscribe(None, 0, true, false).await.is_none(), "past the budget is refused, not queued");
        assert_eq!(ctx.subs.lock().await.len(), MAX_SUBSCRIPTIONS_PER_CONNECTION);
        ctx.unsubscribe(held.pop().unwrap()).await;
        assert!(ctx.subscribe(None, 0, true, false).await.is_some(), "a freed slot can be taken again");
    }

    #[tokio::test]
    async fn replay_session_progress_enforces_allowed_projects() {
        let dir = crate::network::testutil::TempDir::new("ws-session-progress");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        let allowed_dir = dir.path().join("allowed");
        let blocked_dir = dir.path().join("blocked");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&blocked_dir).unwrap();
        let allowed = state.orchestrator.add_project(allowed_dir.to_string_lossy().into_owned(), Some("allowed".into()), None).unwrap();
        let blocked = state.orchestrator.add_project(blocked_dir.to_string_lossy().into_owned(), Some("blocked".into()), None).unwrap();
        let make_thread = |project: &Project| {
            let now = chrono::Utc::now();
            let thread = Thread {
                roots: Vec::new(),
                id: Uuid::now_v7(),
                project_id: project.id,
                title: "Test".into(),
                provider: ProviderInstance::default_for(ProviderKind::Antigravity),
                model: None,
                effort: None,
                permission_mode: PermissionMode::Supervised,
                status: ThreadStatus::Running,
                worktree: None,
                cwd: project.path.clone(),
                provider_session_id: Some("sess".into()),
                pinned: false,
                created_at: now,
                updated_at: now,
                last_seq: 0,
                parent_thread_id: None,
                coordinator_project_id: None,
                origin: None,
                inbound: None,
                moved: None,
                older_at: None,
                keep_out_of_older: false,
                snoozed_until: None,
                snoozed_indefinitely: false,
                snooze_woke_at: None,
                last_turn_attention: None,
                recap: None,
                problem: None,
                archived_with: None,
                diff_layout: None,
                interaction_mode: Default::default(),
                branch: None,
                tags: Vec::new(),
                latest_reply_preview: None,
                next_turn_target: None,
                quoted_from: None,
                comparison_group_id: None,
                read_only: false,
                subagent: None,
                delegation: None,
                members: Vec::new(),
                forked_from: None,
            };
            state.store.thread_upsert(&thread).unwrap();
            thread
        };
        let allowed_thread = make_thread(&allowed);
        let blocked_thread = make_thread(&blocked);
        state.orchestrator.begin_session_startup(&allowed_thread, Uuid::now_v7(), koko_protocol::methods::SessionStartupPhase::Waking);
        state.orchestrator.begin_session_startup(&blocked_thread, Uuid::now_v7(), koko_protocol::methods::SessionStartupPhase::Starting);

        let (sender, mut receiver) = mpsc::channel(16);
        let ctx = ConnectionCtx {
            id: Uuid::now_v7(),
            principal: Principal {
                token_id: Uuid::nil(),
                label: "scoped".into(),
                scopes: vec![Scope::OrchestrationRead],
                kind: PrincipalKind::Device,
                role: None,
                expires_at: None,
                allowed_machines: None,
                allowed_projects: Some(vec![allowed.id.to_string()]),
            },
            route: crate::screen::Route::Local,
            heads: Arc::new(SubscribeHeads::default()),
            delivery: Mutex::new(()),
            subs: Mutex::new(HashMap::new()),
            thread_projects: Mutex::new(HashMap::new()),
            terminal_subs: Mutex::new(HashMap::new()),
            terminal_activity: AtomicBool::new(true),
            out: Outbox {
                sender,
                budget: Arc::new(tokio::sync::Semaphore::new(OUTBOX_BYTES)),
                closed: tokio_util::sync::CancellationToken::new(),
            },
        };

        replay_session_progress(&state, &ctx).await;
        let frame = receiver.try_recv().expect("allowed thread startup should be replayed");
        let parsed: serde_json::Value = serde_json::from_str(&frame.text).unwrap();
        assert_eq!(parsed["method"], koko_protocol::methods::THREADS_SESSION_PROGRESS_NOTIFICATION);
        assert_eq!(parsed["params"]["thread_id"], allowed_thread.id.to_string());
        assert_eq!(parsed["params"]["phase"], "waking");
        assert!(receiver.try_recv().is_err(), "disallowed project startup must not be replayed");
    }

    #[test]
    fn a_wrong_version_frame_is_answered_without_echoing_its_content() {
        const SENTINEL: &str = "sentinel-secret-value-21";
        let frame = format!(r#"{{"jsonrpc":"{SENTINEL}","id":1,"method":"daemon.info","params":{{}}}}"#);
        let error = serde_json::from_str::<ClientFrame>(&frame).expect_err("a wrong version does not parse");
        assert!(!error.to_string().contains(SENTINEL), "the parser error quoted the supplied version");
        let wire = serde_json::to_string(&parse_error_response(&error)).unwrap_or_default();
        assert!(!wire.contains(SENTINEL), "the wire answer quoted frame content");
        assert!(wire.contains("Parse error at line"), "the answer still locates the failure: {wire}");
    }

    /// Deterministic mutation stress over the exact parsers a client frame meets before
    /// authorization (`ws_lanes::place`, the subscribe peek, `ClientFrame`): fixed seed,
    /// no corpus files, so every run covers the same 20k mutated frames. The invariant is
    /// the one fuzzing would check: no panic, and a parse error never echoes frame content
    /// back (a malformed frame must not become a way to read secrets out of an error).
    #[test]
    fn mutated_client_frames_never_panic_or_echo_content_in_parse_errors() {
        const SENTINEL: &str = "sentinel-secret-value-21";
        let seeds: Vec<String> = vec![
            format!(r#"{{"jsonrpc":"2.0","id":1,"method":"threads.list","params":{{"token":"{SENTINEL}"}}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"x","method":"events.subscribe","params":{{"after_seq":9,"note":"{SENTINEL}"}}}}"#),
            format!(r#"{{"jsonrpc":"2.0","method":"terminals.input","params":{{"data":"{SENTINEL}"}}}}"#),
            format!(r#"[{{"id":1,"method":"daemon.info","params":{{"deep":{{"a":[1,2,{{"b":"{SENTINEL}"}}]}}}}}}]"#),
            // The sentinel in the version slot: a wrong-version error used to
            // quote the supplied value back to the sender.
            format!(r#"{{"jsonrpc":"{SENTINEL}","id":1,"method":"daemon.info","params":{{}}}}"#),
            format!(r#"{{"jsonrpc":2.0,"id":1,"method":123,"params":{{"note":"{SENTINEL}"}}}}"#),
        ];
        // xorshift64*: deterministic across runs and platforms.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = move || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state.wrapping_mul(0x2545_f491_4f6c_dd1d)
        };
        let alphabet: &[u8] = b"{}\",:[]0123456789truefalsenull.\\ \x00\x1f";
        for round in 0..20_000u32 {
            let mut frame = seeds[(next() % seeds.len() as u64) as usize].clone().into_bytes();
            for _ in 0..1 + next() % 8 {
                match next() % 4 {
                    0 if !frame.is_empty() => {
                        let at = (next() % frame.len() as u64) as usize;
                        frame[at] = alphabet[(next() % alphabet.len() as u64) as usize];
                    }
                    1 if !frame.is_empty() => {
                        let at = (next() % frame.len() as u64) as usize;
                        frame.remove(at);
                    }
                    2 => {
                        let at = (next() % (frame.len() as u64 + 1)) as usize;
                        frame.insert(at, alphabet[(next() % alphabet.len() as u64) as usize]);
                    }
                    _ => frame.truncate((next() % (frame.len() as u64 + 1)) as usize),
                }
            }
            // Mutations may split a UTF-8 sequence only inside ASCII seeds, so this stays text;
            // lossy conversion mirrors what a text frame guarantees.
            let text = String::from_utf8_lossy(&frame);
            let _ = ws_lanes::place(&text);
            let _ = is_ordered_input(&text);
            if let Err(error) = serde_json::from_str::<ClientFrame>(&text) {
                assert!(!error.to_string().contains(SENTINEL), "round {round}: parse error echoed frame content");
                // The wire answer is built from line and column alone, so it
                // stays clean even if a future parser error quotes content.
                let wire = serde_json::to_string(&parse_error_response(&error)).unwrap_or_default();
                assert!(!wire.contains(SENTINEL), "round {round}: parse error answer echoed frame content");
            }
        }
    }

    #[test]
    fn deeply_nested_and_oversized_frames_are_rejected_by_the_parser_not_the_stack() {
        // serde_json's recursion limit must turn nesting bombs into parse errors.
        let nested = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
        assert!(serde_json::from_str::<ClientFrame>(&nested).is_err());
        let nested_params = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"x","params":{}{}}}"#, "[".repeat(1_000), "]".repeat(1_000));
        assert!(serde_json::from_str::<ClientFrame>(&nested_params).is_err());
        // A frame at the inbound cap is the transport's to refuse; the parser only ever
        // sees frames at or under it, and a large-but-legal string field still parses.
        const { assert!(MAX_INBOUND_FRAME_BYTES <= MAX_INBOUND_MESSAGE_BYTES) };
        let large = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"threads.send","params":{{"text":"{}"}}}}"#, "x".repeat(1024 * 1024));
        assert!(large.len() < MAX_INBOUND_FRAME_BYTES);
        assert!(serde_json::from_str::<ClientFrame>(&large).is_ok());
    }
}
