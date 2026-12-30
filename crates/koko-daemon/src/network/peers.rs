//! The peer manager (design §3.1 to §3.3): discovery ticks, the dial rule, heartbeat and backoff,
//! and the one JSON-RPC link per pair of members.
//!
//! * **Discovery.** Every tick (60 s while a client shows Machines, else 5 min, and once on start
//!   and after any session drops) the worker reads `tailscale status`, probes online peers that are
//!   not members for the well-known endpoint and records the answers as the *found* list.
//! * **Dial rule.** For every pair the member with the smaller machine id dials; the other waits.
//!   A dial verifies the target's well-known proof against the key in the membership set, opens a
//!   session ([`super::session`]) and connects a WebSocket with the grant.
//! * **One link per pair, used both ways.** [`PeerLink`] sends and answers requests on one
//!   socket. The listening side wraps its connection's outbox; the dialing side owns the socket.
//! * **Heartbeat and backoff.** A WebSocket ping every 30 s; a link silent for three missed pings
//!   is dead. Reconnects back off 2, 4, 8 … 300 s and start over when the tailnet's status changes,
//!   when this machine wakes from sleep, or when a member that was away says it is back
//!   ([`super::wake_watch`]).

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use futures::{SinkExt, StreamExt};
use koko_protocol::methods::*;
use koko_protocol::*;
use serde_json::Value;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::relay::{LinkRelays, StreamKind};
use super::session::{self, Target};
use super::tailscale::{TsNode, TsStatus, Whois};
use super::well_known::{self, WellKnown};
use super::{ApplyOutcome, MembershipError, Network, TARGET};
use crate::state::AppState;

const SESSION_TARGET: &str = "koko::network::session";
const DISCOVERY_TARGET: &str = "koko::network::discovery";
/// The ports a peer's network listener may hold (§3.1): the default and the next six.
pub const PORT_RANGE: std::ops::RangeInclusive<u16> = DEFAULT_PORT..=DEFAULT_PORT + 6;
const MAX_CONCURRENT_PROBES: usize = 8;
/// How long the session with a removed machine stays open for it to take the operations that removed it.
/// How long an answer may take before it counts as lost.
const ANSWER_WAIT: Duration = Duration::from_secs(60);
const FAREWELL_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_INBOUND_REQUESTS: usize = 16;
/// Requests that wait for one of the [`MAX_INBOUND_REQUESTS`] places instead of being refused.
const MAX_QUEUED_REQUESTS: usize = 256;

// ---- the link ----

/// Where a link's frames go: the listener's connection outbox, or the dialer's socket writer.
#[async_trait]
pub trait FrameSink: Send + Sync {
    /// Queue one JSON frame; `false` once the socket is gone.
    async fn send(&self, frame: Value) -> bool;

    /// Queue one frame of stream data (relay and port bytes; binary between machines that list `relay.frames.v2`). It
    /// waits for room in the session's [`BulkLane`] as long as the route needs and never ends the session for being
    /// slow; `false` once the socket is gone. A sink without a lane sends JSON through [`FrameSink::send`] and refuses
    /// binary frames.
    async fn send_bulk(&self, frame: Outgoing) -> bool {
        match frame {
            Outgoing::Text(text) => match serde_json::from_str(&text) {
                Ok(value) => self.send(value).await,
                Err(_) => false,
            },
            Outgoing::Binary(_) => false,
        }
    }
}

/// A frame for a session socket.
pub enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
}

impl Outgoing {
    fn size(&self) -> usize {
        match self {
            Outgoing::Text(text) => text.len(),
            Outgoing::Binary(bytes) => bytes.len(),
        }
    }
}

/// Stream data one session socket queues at most, in bytes, apart from its control frames. A stream waits here for room
/// (the route is slow, not broken), so no timeout applies, and the writer sends control frames first ([`next_frame`]):
/// requests, answers and credit grants never queue behind data.
pub const BULK_BYTES: usize = 4 * 1024 * 1024;
const BULK_FRAMES: usize = 1024;

/// The data lane of one session socket.
pub struct BulkLane {
    sender: mpsc::Sender<BulkFrame>,
    budget: Arc<tokio::sync::Semaphore>,
    closed: CancellationToken,
}

/// A queued data frame. Its share of the lane's budget is held until the writer has sent it.
pub struct BulkFrame {
    message: Outgoing,
    permit: tokio::sync::OwnedSemaphorePermit,
}

impl BulkFrame {
    /// The message, and the budget it holds: drop that once the message is on the socket.
    pub fn into_parts(self) -> (Outgoing, tokio::sync::OwnedSemaphorePermit) {
        (self.message, self.permit)
    }
}

impl BulkLane {
    /// A lane whose waits end once `closed` fires, and the receiver its writer drains.
    pub fn new(closed: CancellationToken) -> (Self, mpsc::Receiver<BulkFrame>) {
        let (sender, receiver) = mpsc::channel(BULK_FRAMES);
        (Self { sender, budget: Arc::new(tokio::sync::Semaphore::new(BULK_BYTES)), closed }, receiver)
    }

    /// Queue a frame, waiting for room. `false` once the socket is gone.
    pub async fn send(&self, message: Outgoing) -> bool {
        let size = message.size().clamp(1, BULK_BYTES) as u32;
        let queue = async {
            let permit = self.budget.clone().acquire_many_owned(size).await.ok()?;
            self.sender.send(BulkFrame { message, permit }).await.ok()
        };
        tokio::select! {
            _ = self.closed.cancelled() => false,
            queued = queue => queued.is_some(),
        }
    }
}

/// The next frame for a session socket: a control frame when one waits, else stream data, so a backlog of data on a slow
/// route never delays a request, an answer or a credit grant. `None` once the control channel is closed.
pub async fn next_frame<C>(control: &mut mpsc::Receiver<C>, bulk: &mut mpsc::Receiver<BulkFrame>) -> Option<Result<C, BulkFrame>> {
    tokio::select! {
        biased;
        frame = control.recv() => frame.map(Ok),
        Some(frame) = bulk.recv() => Some(Err(frame)),
    }
}

struct ChannelSink {
    control: mpsc::Sender<Outgoing>,
    bulk: BulkLane,
}

#[async_trait]
impl FrameSink for ChannelSink {
    async fn send(&self, frame: Value) -> bool {
        match serde_json::to_string(&frame) {
            Ok(text) => self.control.send(Outgoing::Text(text)).await.is_ok(),
            Err(_) => false,
        }
    }

    async fn send_bulk(&self, frame: Outgoing) -> bool {
        self.bulk.send(frame).await
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// This machine opened the session.
    Dialed,
    /// The other machine opened it to this one.
    Accepted,
}

/// One session with one member, requests and notifications flowing both ways.
pub struct PeerLink {
    pub machine_id: String,
    pub direction: Direction,
    /// The grant that authenticated an accepted link.
    pub grant_id: Option<Uuid>,
    /// What the session allows: the scopes the target granted us (dialed) or we granted (accepted).
    pub scopes: Vec<Scope>,
    pub opened_at: Instant,
    sink: Arc<dyn FrameSink>,
    pending: Mutex<HashMap<i64, oneshot::Sender<RpcResponse>>>,
    opening_relays: Mutex<HashMap<u64, CancellationToken>>,
    next_id: AtomicI64,
    closed: CancellationToken,
    last_frame: Mutex<Instant>,
    inbound: Arc<tokio::sync::Semaphore>,
    /// Requests waiting for an `inbound` place.
    queued: Arc<std::sync::atomic::AtomicUsize>,
    /// The other machine reads binary relay frames (it listed `relay.frames.v2`).
    binary: std::sync::atomic::AtomicBool,
    /// The machine is no longer a member and is being told so before the link closes ([`Network::say_farewell`]).
    farewell: std::sync::atomic::AtomicBool,
    pub relays: LinkRelays,
}

impl PeerLink {
    pub fn new(
        machine_id: String,
        direction: Direction,
        grant_id: Option<Uuid>,
        scopes: Vec<Scope>,
        sink: Arc<dyn FrameSink>,
    ) -> Arc<Self> {
        Arc::new(Self {
            machine_id,
            direction,
            grant_id,
            scopes,
            opened_at: Instant::now(),
            sink,
            pending: Mutex::new(HashMap::new()),
            opening_relays: Mutex::default(),
            next_id: AtomicI64::new(1),
            closed: CancellationToken::new(),
            last_frame: Mutex::new(Instant::now()),
            inbound: Arc::new(tokio::sync::Semaphore::new(MAX_INBOUND_REQUESTS)),
            queued: Arc::default(),
            binary: std::sync::atomic::AtomicBool::new(false),
            farewell: std::sync::atomic::AtomicBool::new(false),
            relays: LinkRelays::new(direction),
        })
    }

    fn pending(&self) -> MutexGuard<'_, HashMap<i64, oneshot::Sender<RpcResponse>>> {
        self.pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn opening_relays(&self) -> MutexGuard<'_, HashMap<u64, CancellationToken>> {
        self.opening_relays.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn relay_open_cancel(&self, id: u64) -> Option<CancellationToken> {
        self.opening_relays().get(&id).cloned()
    }

    /// Send a request and wait for its answer.
    pub async fn call_raw(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        struct PendingCall<'a> {
            link: &'a PeerLink,
            id: Option<i64>,
        }
        impl Drop for PendingCall<'_> {
            fn drop(&mut self) {
                if let Some(id) = self.id {
                    self.link.pending().remove(&id);
                }
            }
        }

        // A tool that waits for the user says how long the other machine may take.
        let longer = (method == PeerToolCall::NAME).then(|| params.get("deadline_ms").and_then(Value::as_u64)).flatten();
        let limit = longer.map_or(ANSWER_WAIT, |ms| ANSWER_WAIT.max(Duration::from_millis(ms) + Duration::from_secs(5)));
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending().insert(id, tx);
        let mut pending = PendingCall { link: self, id: Some(id) };
        let request = RpcRequest::new(RpcId::Number(id), method, params);
        let exchange = async {
            if !self.sink.send(serde_json::to_value(&request).unwrap_or(Value::Null)).await {
                return Err(RpcError::internal("the session is closed"));
            }
            rx.await.map_err(|_| RpcError::internal("the session closed before it answered"))
        };
        let answer = tokio::select! {
            answer = exchange => answer?,
            _ = self.closed.cancelled() => return Err(RpcError::internal("the session is closed")),
            _ = tokio::time::sleep(limit) => return Err(RpcError::internal("the machine did not answer in time")),
        };
        pending.id = None;
        match (answer.result, answer.error) {
            (_, Some(error)) => Err(error),
            (Some(result), None) => Ok(result),
            (None, None) => Ok(Value::Null),
        }
    }

    pub async fn call<M: Method>(&self, params: M::Params) -> Result<M::Result, RpcError> {
        let value = self.call_raw(M::NAME, serde_json::to_value(params).map_err(RpcError::internal)?).await?;
        serde_json::from_value(value).map_err(RpcError::internal)
    }

    /// What the other machine listed in its presence: binary frames and the larger stream window.
    pub fn set_peer_features(&self, features: &[String]) {
        let v2 = features.iter().any(|feature| feature == features::RELAY_FRAMES_V2);
        self.binary.store(v2, Ordering::Relaxed);
        self.relays.set_large_window(v2);
    }

    pub fn binary_frames(&self) -> bool {
        self.binary.load(Ordering::Relaxed)
    }

    /// Send a binary data frame on the session's data lane. `false` when the session is gone.
    pub async fn send_binary(&self, frame: Vec<u8>) -> bool {
        self.sink.send_bulk(Outgoing::Binary(frame)).await
    }

    /// Send a data notification (`peer.relay.data` / `peer.ports.data` with base64 data, for a machine that reads no
    /// binary frames) on the session's data lane. `false` when the session is gone.
    pub async fn notify_bulk(&self, method: &str, params: Value) -> bool {
        match serde_json::to_string(&RpcNotification::new(method, params)) {
            Ok(text) => self.sink.send_bulk(Outgoing::Text(text)).await,
            Err(_) => false,
        }
    }

    /// Send a notification (no answer expected). `false` when the session is gone.
    pub async fn notify(&self, method: &str, params: Value) -> bool {
        let note = RpcNotification::new(method, params);
        self.sink.send(serde_json::to_value(&note).unwrap_or(Value::Null)).await
    }

    async fn respond(&self, response: RpcResponse) {
        let _ = self.sink.send(serde_json::to_value(&response).unwrap_or(Value::Null)).await;
    }

    /// Hand an answer to the request waiting for it.
    pub fn deliver(&self, response: RpcResponse) {
        if let RpcId::Number(id) = response.id
            && let Some(tx) = self.pending().remove(&id)
        {
            let _ = tx.send(response);
        }
    }

    /// Any frame, pong included, proves the other side is alive.
    pub fn touch(&self) {
        *self.last_frame.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Instant::now();
    }

    pub fn idle_for(&self) -> Duration {
        self.last_frame.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).elapsed()
    }

    /// Give the heartbeat clock back a gap this machine slept or stalled through (#600), so a
    /// link is not declared dead for silence it could not have heard through.
    fn absorb_gap(&self, gap: Duration) {
        let mut last = self.last_frame.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *last += gap;
    }

    pub fn close(&self) {
        self.closed.cancel();
        self.relays.close_all();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    /// Whether the link is telling a removed machine of its removal; it closes itself once done.
    pub fn saying_farewell(&self) -> bool {
        self.farewell.load(Ordering::SeqCst)
    }

    /// Resolves when the link is closed.
    pub async fn closed(&self) {
        self.closed.cancelled().await;
    }

    pub fn token(&self) -> CancellationToken {
        self.closed.clone()
    }
}

// ---- the table ----

/// What the peer manager knows about one member.
#[derive(Debug, Clone, Default)]
pub struct PeerStatus {
    pub online: bool,
    pub direction: Option<Direction>,
    pub scopes: Vec<Scope>,
    pub since: Option<Instant>,
    pub last_seen: Option<DateTime<Utc>>,
    pub presence: Option<PeerPresence>,
    pub last_error: Option<String>,
    /// Consecutive failed attempts; the next wait is `backoff_min * 2^failures`, capped.
    pub failures: u32,
}

/// Admission to probe one member at one address; release it with [`Peers::end_nudge_out`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NudgeClaim {
    address: IpAddr,
    token: u64,
}

/// A machine that answered the well-known endpoint and is not a member.
#[derive(Debug, Clone)]
pub struct FoundEntry {
    pub node: TsNode,
    pub whois: Option<Whois>,
    pub descriptor: WellKnown,
    pub port: u16,
    pub probed_at: Instant,
}

#[derive(Default)]
struct PeersInner {
    links: HashMap<String, Arc<PeerLink>>,
    status: HashMap<String, PeerStatus>,
    next_attempt: HashMap<String, Instant>,
    found: HashMap<String, FoundEntry>,
    /// Nodes probed recently, answered or not.
    probed: HashMap<String, Instant>,
    /// The tailnet's online set when the worker last looked.
    signature: String,
    /// The capabilities a policy widening already renewed an accepted session for, per machine.
    widened: HashMap<String, Vec<Scope>>,
    /// When a node last nudged this machine, so one chatty node cannot wake the worker without end.
    nudges: HashMap<String, Instant>,
    /// Nodes that nudged this machine and did not answer yet: when, and how many times they were retried.
    awaited: HashMap<String, (Instant, u32)>,
    /// When this machine last nudged a member that dials it, and at which address.
    nudged_out: HashMap<String, (IpAddr, Instant)>,
    /// Nudge probes outstanding now, by member and address: the token lets only the probe that
    /// owns the entry clear it.
    nudged_in_flight: HashMap<(String, IpAddr), u64>,
    /// The token of the next nudge probe.
    next_nudge_token: u64,
    /// Nudge attempts skipped because the same member and address were still being probed.
    #[cfg(test)]
    suppressed_nudges: u64,
    /// Cancelled to give up every dial in flight: the pass limit, or the user switching the
    /// network off and on. A wake, a stall and a tailnet change reuse dials instead (#600).
    attempts: CancellationToken,
    /// When the worker's pass that runs now started.
    pass_started: Option<Instant>,
    /// Sleep and stall time absorbed so far (#600): in-flight deadlines extend by however
    /// much of it landed while they ran, so they consume awake time only.
    absorbed: Duration,
    /// Last-known found state is retained until this awake-time deadline after a wake, while
    /// the network is still coming back (#600). Authoritative removals ignore it.
    resume_grace_until: Option<Instant>,
    /// A server retry hint holds this member's next attempt back until then, across wakes
    /// and backoff resets (#600).
    retry_not_before: HashMap<String, Instant>,
}

pub struct Peers {
    inner: Mutex<PeersInner>,
    /// Wakes in-flight deadlines when a gap is absorbed, so they extend at once.
    absorbed_notify: Arc<Notify>,
}

impl Default for Peers {
    fn default() -> Self {
        Peers { inner: Mutex::default(), absorbed_notify: Arc::new(Notify::new()) }
    }
}

impl Peers {
    fn lock(&self) -> MutexGuard<'_, PeersInner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The open link to a member.
    pub fn link(&self, machine_id: &str) -> Option<Arc<PeerLink>> {
        self.lock().links.get(machine_id).filter(|link| !link.is_closed()).cloned()
    }

    pub fn links(&self) -> Vec<Arc<PeerLink>> {
        self.lock().links.values().filter(|link| !link.is_closed()).cloned().collect()
    }

    pub fn status(&self, machine_id: &str) -> PeerStatus {
        let inner = self.lock();
        let mut status = inner.status.get(machine_id).cloned().unwrap_or_default();
        let link = inner.links.get(machine_id).filter(|link| !link.is_closed());
        status.online = link.is_some();
        status.direction = link.map(|link| link.direction);
        status.scopes = link.map(|link| link.scopes.clone()).unwrap_or_default();
        status.since = link.map(|link| link.opened_at);
        status
    }

    /// Machines found on the tailnet that are not members, newest answers only.
    pub fn found(&self) -> Vec<FoundEntry> {
        self.lock().found.values().cloned().collect()
    }

    /// Register a link. A second link to the same member replaces the first, which is closed.
    pub fn register(&self, link: Arc<PeerLink>) {
        let old = {
            let mut inner = self.lock();
            let inner = &mut *inner;
            let status = inner.status.entry(link.machine_id.clone()).or_default();
            status.last_seen = Some(Utc::now());
            status.last_error = None;
            // The machine is here: whatever backoff it earned while it was away is over.
            if link.direction == Direction::Accepted {
                status.failures = 0;
                inner.next_attempt.remove(&link.machine_id);
            }
            inner.links.insert(link.machine_id.clone(), link)
        };
        if let Some(old) = old {
            old.close();
        }
    }

    /// Forget a link that ended. Only the link itself is removed; a newer one stays.
    pub fn unregister(&self, link: &Arc<PeerLink>, error: Option<String>) {
        let mut inner = self.lock();
        if inner.links.get(&link.machine_id).is_some_and(|current| Arc::ptr_eq(current, link)) {
            inner.links.remove(&link.machine_id);
            let lived = link.opened_at.elapsed();
            let status = inner.status.entry(link.machine_id.clone()).or_default();
            status.last_seen = Some(Utc::now());
            status.presence = None;
            if error.is_some() {
                status.last_error = error;
            }
            // A link that survived a couple of heartbeats was a good one: backoff starts over.
            if lived > Duration::from_secs(10) {
                status.failures = 0;
            }
        }
    }

    /// A member with an open link was seen now. `last_seen` moves at most once per
    /// [`SEEN_REFRESH`], so it stays meaningful and costs nothing per heartbeat; returns the new time
    /// when it moved, for the caller to store. A machine without a link is not touched.
    pub fn refresh_seen(&self, machine_id: &str) -> Option<DateTime<Utc>> {
        let mut inner = self.lock();
        if !inner.links.get(machine_id).is_some_and(|link| !link.is_closed()) {
            return None;
        }
        let now = Utc::now();
        let status = inner.status.entry(machine_id.to_string()).or_default();
        if status.last_seen.is_some_and(|seen| now.signed_duration_since(seen) < SEEN_REFRESH) {
            return None;
        }
        status.last_seen = Some(now);
        Some(now)
    }

    pub fn set_presence(&self, machine_id: &str, presence: PeerPresence) {
        let mut inner = self.lock();
        let status = inner.status.entry(machine_id.to_string()).or_default();
        status.presence = Some(presence);
        status.last_seen = Some(Utc::now());
    }

    /// Close the link to a member, if any (removal, a tampered operation, the network turned off).
    pub fn close(&self, machine_id: &str) {
        if let Some(link) = self.take(machine_id) {
            link.close();
        }
    }

    /// Remove a machine's link from the table without closing it.
    fn take(&self, machine_id: &str) -> Option<Arc<PeerLink>> {
        self.lock().links.remove(machine_id)
    }

    pub fn close_all(&self) {
        let links: Vec<_> = self.lock().links.drain().map(|(_, link)| link).collect();
        for link in links {
            link.close();
        }
    }

    /// Push operations to every connected member except `except`, in the background (§2.3).
    pub fn gossip(&self, ops: Vec<OpEnvelope>, except: Option<&str>) {
        if ops.is_empty() {
            return;
        }
        for link in self.links() {
            if Some(link.machine_id.as_str()) == except {
                continue;
            }
            let ops = ops.clone();
            tokio::spawn(async move {
                if let Err(error) = link.call::<PeerOpsPush>(PeerOpsPushParams { ops }).await {
                    tracing::debug!(target: SESSION_TARGET, machine = %link.machine_id, %error.message, "could not push operations");
                }
            });
        }
    }

    fn fail(&self, machine_id: &str, timing: &super::Timing, error: String) {
        let mut inner = self.lock();
        let status = inner.status.entry(machine_id.to_string()).or_default();
        status.failures = status.failures.saturating_add(1);
        status.last_error = Some(error);
        let wait = backoff(timing, status.failures).max(hint_wait(&inner, machine_id));
        inner.next_attempt.insert(machine_id.to_string(), Instant::now() + wait);
    }

    /// A server asked for a pause before the next attempt (a retry hint, #600): hold the
    /// member back that long, capped so a hint can never park it for good. The hold survives
    /// wakes and backoff resets; `due` honors it directly.
    pub(super) fn note_retry_hint(&self, machine_id: &str, hint: Duration) {
        let now = Instant::now();
        let until = now + hint.min(MAX_RETRY_HINT);
        let mut inner = self.lock();
        inner.retry_not_before.retain(|_, at| *at > now);
        let entry = inner.retry_not_before.entry(machine_id.to_string()).or_insert(until);
        *entry = (*entry).max(until);
    }

    /// A failed attempt at a member Tailscale lists offline: the usual backoff, but never sooner than
    /// `offline_retry`, since most of the time it really is off.
    fn fail_slow(&self, machine_id: &str, timing: &super::Timing, error: String) {
        let mut inner = self.lock();
        let status = inner.status.entry(machine_id.to_string()).or_default();
        status.failures = status.failures.saturating_add(1);
        status.last_error = Some(error);
        let wait = backoff(timing, status.failures).max(timing.offline_retry).max(hint_wait(&inner, machine_id));
        inner.next_attempt.insert(machine_id.to_string(), Instant::now() + wait);
    }

    /// How long until a member that failed is dialed again, and how many attempts failed: `None` when it is due.
    fn waiting(&self, machine_id: &str) -> Option<(Duration, u32)> {
        let inner = self.lock();
        let now = Instant::now();
        let left = [inner.next_attempt.get(machine_id), inner.retry_not_before.get(machine_id)]
            .into_iter()
            .flatten()
            .map(|at| at.saturating_duration_since(now))
            .max()?;
        (!left.is_zero()).then(|| (left, inner.status.get(machine_id).map_or(0, |status| status.failures)))
    }

    /// What gives up the dials that start now.
    fn attempts(&self) -> CancellationToken {
        self.lock().attempts.clone()
    }

    /// Give up every dial in flight: it started on a network that changed (a wake, a tailnet change, the switch). The
    /// pass waiting for it goes on at once, and the next one dials again. True when a pass was running.
    pub(super) fn give_up_attempts(&self) -> bool {
        let mut inner = self.lock();
        std::mem::take(&mut inner.attempts).cancel();
        inner.pass_started.is_some()
    }

    /// How long the worker's current pass has run, if one runs.
    pub(super) fn pass_running_for(&self) -> Option<Duration> {
        self.lock().pass_started.map(|at| at.elapsed())
    }

    fn set_pass_started(&self, at: Option<Instant>) {
        self.lock().pass_started = at;
    }

    fn due(&self, machine_id: &str) -> bool {
        let inner = self.lock();
        let now = Instant::now();
        inner.next_attempt.get(machine_id).is_none_or(|at| now >= *at) && inner.retry_not_before.get(machine_id).is_none_or(|at| now >= *at)
    }

    /// When the soonest scheduled attempt is due.
    fn soonest_retry(&self) -> Option<Duration> {
        let now = Instant::now();
        let inner = self.lock();
        inner.next_attempt.values().chain(inner.retry_not_before.values()).filter(|at| **at > now).map(|at| *at - now).min()
    }

    /// Absorb a sleep or stall gap (#600): retention clocks and heartbeat silence move
    /// forward by the gap and in-flight deadlines extend by it, so budgets consume awake
    /// time only. Backoff waits and retry hints are schedules, not budgets, and stay put;
    /// credential and grant expiries are authoritative and are never extended here.
    pub(super) fn absorb_gap(&self, gap: Duration) {
        if gap.is_zero() {
            return;
        }
        let links: Vec<Arc<PeerLink>> = {
            let mut inner = self.lock();
            inner.absorbed = inner.absorbed.saturating_add(gap);
            for at in inner.probed.values_mut() {
                *at += gap;
            }
            for entry in inner.found.values_mut() {
                entry.probed_at += gap;
            }
            for at in inner.nudges.values_mut() {
                *at += gap;
            }
            for (at, _) in inner.awaited.values_mut() {
                *at += gap;
            }
            for (_, at) in inner.nudged_out.values_mut() {
                *at += gap;
            }
            if let Some(at) = &mut inner.pass_started {
                *at += gap;
            }
            if let Some(at) = &mut inner.resume_grace_until {
                *at += gap;
            }
            inner.links.values().cloned().collect()
        };
        for link in links {
            link.absorb_gap(gap);
        }
        self.absorbed_notify.notify_waiters();
    }

    fn absorbed_total(&self) -> Duration {
        self.lock().absorbed
    }

    /// Keep a fresh answer for a node, or forget the node when it no longer answers: the next pass
    /// looks at it again.
    pub(super) fn replace_found(&self, node_id: &str, entry: Option<FoundEntry>) {
        let mut inner = self.lock();
        match entry {
            Some(entry) => {
                inner.found.insert(node_id.to_string(), entry);
            }
            None => {
                inner.found.remove(node_id);
                inner.probed.remove(node_id);
            }
        }
    }

    /// Let the next discovery pass look at one node again (or at every node, with `None`).
    pub(super) fn forget_probes(&self, node_id: Option<&str>) {
        let mut inner = self.lock();
        match node_id {
            Some(node_id) => {
                inner.probed.remove(node_id);
            }
            None => inner.probed.clear(),
        }
    }

    /// Whether a nudge from `key` is news: one per `every` for each, so a member's session checks
    /// do not hide the nudge of a new machine.
    pub(super) fn nudge_due(&self, key: &str, every: Duration) -> bool {
        let mut inner = self.lock();
        let now = Instant::now();
        if inner.nudges.get(key).is_some_and(|at| now.duration_since(*at) < every) {
            return false;
        }
        if inner.nudges.len() >= 256 {
            inner.nudges.retain(|_, at| now.duration_since(*at) < Duration::from_secs(60));
        }
        inner.nudges.insert(key.to_string(), now);
        true
    }

    /// A node nudged us and is about to be probed: if it does not answer yet (its listener may still be
    /// coming up), the probe is tried again a few times.
    pub(super) fn expect_node(&self, node_id: &str) {
        self.lock().awaited.insert(node_id.to_string(), (Instant::now(), 0));
    }

    /// The node answered, or was given up on.
    fn node_answered(&self, node_id: &str) {
        self.lock().awaited.remove(node_id);
    }

    /// The node a nudge announced did not answer: the wait before the next probe, `None` after a few tries.
    fn retry_awaited(&self, node_id: &str, step: Duration) -> Option<Duration> {
        let mut inner = self.lock();
        let (since, tries) = *inner.awaited.get(node_id)?;
        if since.elapsed() > Duration::from_secs(30) || tries >= 3 {
            inner.awaited.remove(node_id);
            return None;
        }
        inner.awaited.insert(node_id.to_string(), (since, tries + 1));
        Some(step.saturating_mul(tries + 1))
    }

    /// A member is back: its failed attempts no longer count and the next pass dials it.
    pub(super) fn reset_pair(&self, machine_id: &str) {
        let mut inner = self.lock();
        inner.next_attempt.remove(machine_id);
        if let Some(status) = inner.status.get_mut(machine_id) {
            status.failures = 0;
        }
    }

    /// Whether to nudge a member that dials this machine: not while it is linked, not within `every`
    /// of the last nudge to that address, and not while a probe of the same member and address is
    /// outstanding. A moved endpoint is a new address and may be probed at once; a wake
    /// (`after_resume`) clears both gates so the member hears at once.
    fn begin_nudge_out(&self, machine_id: &str, address: IpAddr, every: Duration) -> Option<NudgeClaim> {
        let mut inner = self.lock();
        if inner.links.get(machine_id).is_some_and(|link| !link.is_closed()) {
            return None;
        }
        let key = (machine_id.to_string(), address);
        let now = Instant::now();
        if inner.nudged_out.get(machine_id).is_some_and(|(at_address, at)| *at_address == address && now.duration_since(*at) < every) {
            return None;
        }
        if inner.nudged_in_flight.contains_key(&key) {
            #[cfg(test)]
            {
                inner.suppressed_nudges = inner.suppressed_nudges.saturating_add(1);
            }
            return None;
        }
        inner.nudged_out.insert(machine_id.to_string(), (address, now));
        inner.next_nudge_token = inner.next_nudge_token.wrapping_add(1);
        let claim = NudgeClaim { address, token: inner.next_nudge_token };
        inner.nudged_in_flight.insert(key, claim.token);
        Some(claim)
    }

    /// Release a nudge probe's claim once it finished, failed or was cancelled. Only the probe
    /// that owns the entry clears it: a wake or a moved address may have superseded it.
    fn end_nudge_out(&self, machine_id: &str, claim: NudgeClaim) {
        let key = (machine_id.to_string(), claim.address);
        let mut inner = self.lock();
        if inner.nudged_in_flight.get(&key) == Some(&claim.token) {
            inner.nudged_in_flight.remove(&key);
        }
    }

    /// How many nudges were skipped because a probe of the same member and address was still
    /// outstanding.
    #[cfg(test)]
    fn suppressed_nudges(&self) -> u64 {
        self.lock().suppressed_nudges
    }

    /// Record the capabilities this machine now allows `machine_id` beyond its session's grant. `true`
    /// when that is news: the session is then reopened, so the grant carries them.
    fn widening_is_new(&self, machine_id: &str, widened: &[Scope]) -> bool {
        let mut inner = self.lock();
        if widened.is_empty() {
            inner.widened.remove(machine_id);
            return false;
        }
        let seen = inner.widened.entry(machine_id.to_string()).or_default();
        if widened.iter().all(|scope| seen.contains(scope)) {
            return false;
        }
        *seen = widened.to_vec();
        true
    }

    fn reset_backoff(&self) {
        let mut inner = self.lock();
        inner.next_attempt.clear();
        for status in inner.status.values_mut() {
            status.failures = 0;
        }
    }

    /// This machine woke from sleep: every wait its failed attempts earned while it slept is
    /// over, the members that dial it are told it is back at once, and the tailnet is looked
    /// at afresh. Dials in flight are reused with their remaining awake budget (#600), a
    /// server retry hint still holds its member back, and last-known found state is retained
    /// until `grace_until` while the network comes back.
    pub(super) fn after_resume(&self, grace_until: Instant) {
        self.reset_backoff();
        let mut inner = self.lock();
        inner.nudged_out.clear();
        inner.nudged_in_flight.clear();
        inner.probed.clear();
        inner.awaited.clear();
        inner.resume_grace_until = Some(inner.resume_grace_until.map_or(grace_until, |at| at.max(grace_until)));
    }

    /// Whether the post-wake grace is still retaining last-known found state.
    #[cfg(test)]
    fn in_resume_grace(&self) -> bool {
        self.lock().resume_grace_until.is_some_and(|at| Instant::now() < at)
    }

    /// Whether `signature` (of a fresh Tailscale status) differs from the one the last pass saw.
    pub(super) fn signature_changed(&self, signature: &str) -> bool {
        let inner = self.lock();
        !inner.signature.is_empty() && inner.signature != signature
    }

    /// Whether some member other than `me` that is not paused has no open link.
    pub(super) fn any_unlinked(&self, members: &[String]) -> bool {
        let inner = self.lock();
        members.iter().any(|id| inner.links.get(id).is_none_or(|link| link.is_closed()))
    }
}

/// The longest a server retry hint may hold a member back (#600).
const MAX_RETRY_HINT: Duration = Duration::from_secs(600);

/// How much of a member's retry hint is still to run: a failure's wait is at least this
/// long, however short the backoff schedule would be. The hint itself stays recorded until
/// it expires, so a wake resetting the backoff wait cannot drop it.
fn hint_wait(inner: &PeersInner, machine_id: &str) -> Duration {
    inner.retry_not_before.get(machine_id).map_or(Duration::ZERO, |at| at.saturating_duration_since(Instant::now()))
}

/// `backoff_min * 2^(failures - 1)`, capped: 2, 4, 8 … 300 s with the defaults.
pub fn backoff(timing: &super::Timing, failures: u32) -> Duration {
    let exponent = failures.saturating_sub(1).min(16);
    timing.backoff_min.saturating_mul(1u32 << exponent).min(timing.backoff_max)
}

// ---- operations arriving from a peer ----

impl Network {
    /// Take operations a peer sent, close its session if they were forged, drop removed machines,
    /// and re-gossip what was new (§2.3, §2.5).
    pub fn apply_remote(&self, from: Option<&str>, ops: Vec<OpEnvelope>) -> Result<ApplyOutcome, MembershipError> {
        let membership = self.membership().ok_or(MembershipError::NoNetwork)?;
        let outcome = membership.apply_ops(ops)?;
        self.after_apply(from, &outcome);
        Ok(outcome)
    }

    /// The consequences of an applied batch. N4 calls it for operations it applied itself, with
    /// `from: None`.
    /// End the streams this machine serves for members that lost the capability: paused, removed, or a register
    /// that turned relaying or ports off. Opening is refused at use time; this ends what was already open.
    pub(crate) fn close_unpermitted_streams(&self) {
        self.ports.direct.close_unpermitted(self);
        self.ports.hops.close_unpermitted(self);
        for link in self.peers.links() {
            let mut scopes = effective_scopes(self, &link);
            if !self.allows_relay_member(&link.machine_id) {
                scopes.retain(|scope| *scope != Scope::MachineRelay);
            }
            let ended = link.relays.close_unpermitted(&scopes);
            if ended > 0 {
                tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, ended, "ended streams a member may no longer use");
            }
        }
    }

    pub fn after_apply(&self, from: Option<&str>, outcome: &ApplyOutcome) {
        if outcome.tampered() {
            tracing::warn!(target: TARGET, peer = ?from, "a peer sent a membership operation that does not verify; closing its session");
            if let Some(from) = from {
                self.peers.close(from);
            }
        }
        for machine in &outcome.removed {
            self.drop_machine(machine);
        }
        if outcome.self_removed {
            tracing::warn!(target: TARGET, "this machine was removed from its network");
            self.forget_network_state();
        }
        if outcome.changed() {
            self.revoke_revoked_devices();
            self.peers.gossip(outcome.accepted.clone(), from);
            self.close_unpermitted_streams();
            self.notify_changed();
            self.wake();
        }
    }

    /// Close every session with a machine and revoke every grant it holds (§2.5).
    pub fn drop_machine(&self, machine_id: &str) {
        {
            let _guard = super::list_cache::CACHE_LOCK.lock().unwrap();
            let _ = self.store.meta_delete_prefix(&format!("network.list_cache.{machine_id}"));
        }
        if let Some(link) = self.peers.take(machine_id) {
            self.say_farewell(link);
        }
        let revoked = self.grants.revoke_machine(machine_id);
        if !revoked.is_empty() {
            tracing::info!(target: SESSION_TARGET, machine = machine_id, grants = revoked.len(), "revoked the grants of a removed machine");
        }
        // The client tokens it asked this machine to mint die with it (§2.5).
        self.revoke_tokens_issued_via(machine_id);
    }

    /// End the session with a machine that is no longer a member, telling it first. The removed machine learns of its
    /// removal only from a member: once its sessions close, every member refuses it a new one. `remove` pushes the
    /// operation, but a session that was opening at that moment closes here before the push can arrive, so the
    /// operations go once more on the link being closed, and the accepting side's membership check hands a removed
    /// machine's socket here instead of closing it. Its streams end now and its requests are refused (a removed machine
    /// has no scopes); it closes once the machine answers, or after [`FAREWELL_TIMEOUT`]. Saying it again on the same
    /// link does nothing. Only the operations that removed it go, with their signers' chain
    /// ([`super::Membership::removal_proof`]); a machine that was never a member is told nothing.
    pub fn say_farewell(&self, link: Arc<PeerLink>) {
        if link.farewell.swap(true, Ordering::SeqCst) {
            return;
        }
        let ops = self
            .membership()
            .filter(|membership| !membership.is_member(&link.machine_id))
            .map(|membership| membership.removal_proof(&link.machine_id))
            .unwrap_or_default();
        let runtime = tokio::runtime::Handle::try_current();
        let (Ok(runtime), false, false) = (runtime, ops.is_empty(), link.is_closed()) else {
            link.close();
            return;
        };
        link.relays.close_all();
        runtime.spawn(async move {
            let told = tokio::time::timeout(FAREWELL_TIMEOUT, link.call::<PeerOpsPush>(PeerOpsPushParams { ops })).await;
            if !matches!(told, Ok(Ok(_))) {
                // It closes its own sessions on applying the removal, often before it answers.
                tracing::debug!(target: SESSION_TARGET, machine = %link.machine_id, "no answer to the removal on the closing session");
            }
            link.close();
        });
    }

    /// The presence this machine pushes (§4.1): version and features now; harnesses, load and
    /// battery come with the packages that own them.
    pub fn presence(&self) -> PeerPresence {
        PeerPresence {
            update: self.update.borrow().clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            network_protocol: NETWORK_PROTOCOL,
            features: self.features(),
            harnesses: Vec::new(),
            time_zone: Some(crate::schedules::timing::local_zone_name()),
            load: None,
            battery: None,
            at: Utc::now(),
        }
    }
}

// ---- requests arriving on a link ----

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(if params.is_null() { serde_json::json!({}) } else { params }).map_err(RpcError::invalid_params)
}

fn ok<T: serde::Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(RpcError::internal)
}

/// Answer one `peer.*` request. The caller has already checked the method's scope.
pub async fn dispatch(state: &AppState, link: &Arc<PeerLink>, method: &str, params: Value) -> Result<Value, RpcError> {
    let network = &state.network;
    match method {
        PeerPreferencesSync::NAME => ok(super::preferences::serve(state, parse(params)?).await?),
        PeerAccountsSync::NAME => ok(super::accounts_sync::serve(state, parse(params)?).await?),
        // Authorize-only sign-in: the machine with the browser reads the page and hands the redirect back.
        PeerAccountsLoginPeek::NAME => {
            let request: PeerLoginPeekParams = parse(params)?;
            ok(state.account_logins.peek(&request.login_id).map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        PeerAccountsLoginCallback::NAME => {
            let request: PeerLoginCallbackParams = parse(params)?;
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "a member handed back a sign-in redirect");
            let answer = state.account_logins.callback(&request.login_id, &request.path_and_query).await;
            ok(answer.map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        // The same for a sign-in card's CLI (`koko_request_login`).
        PeerRequestsLoginPeek::NAME => {
            let request: PeerRequestsLoginPeekParams = parse(params)?;
            ok(state.orchestrator.login_request_peek(request.approval_id).map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        PeerRequestsLoginCallback::NAME => {
            let request: PeerRequestsLoginCallbackParams = parse(params)?;
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "a member handed back a sign-in card's redirect");
            let answer = state.orchestrator.login_request_callback(request.approval_id, &request.path_and_query).await;
            ok(answer.map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        // A page row (`koko open-url`) whose redirect comes back to a loopback port here.
        PeerBrowserPeek::NAME => {
            let request: PeerBrowserPeekParams = parse(params)?;
            ok(state
                .orchestrator
                .browser_peek(request.thread_id, request.request_id)
                .map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        PeerBrowserCallback::NAME => {
            let request: PeerBrowserCallbackParams = parse(params)?;
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "a member handed back a page's redirect");
            let answer = state.orchestrator.browser_callback(request.thread_id, request.request_id, &request.path_and_query).await;
            ok(answer.map_err(|error| RpcError::invalid_params(error.to_string()))?)
        }
        PeerGroupsSync::NAME => ok(super::group_sync::serve(state, parse(params)?).await?),
        PeerGroupBundle::NAME => ok(super::group_sync::serve_bundle(state, &link.machine_id, parse(params)?).await?),
        PeerItemEdit::NAME => super::item_edits::serve(state, &link.machine_id, parse(params)?),
        PeerListSnapshot::NAME => {
            let mut lists = super::list_cache::local(state)?;
            if !super::harness_updates::reads_muse(state, &link.machine_id) {
                lists.threads.retain(|thread| thread.provider.kind != ProviderKind::Muse);
            }
            ok(lists)
        }
        PeerSpacesSync::NAME => ok(super::spaces::serve(state, link, parse(params)?).await?),
        PeerSpaceLogo::NAME => ok(super::spaces::serve_logo(state, parse(params)?)?),
        PeerOpsSync::NAME => {
            let theirs: PeerOpsSyncParams = parse(params)?;
            let membership = network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
            ok(membership.sync_respond(&theirs))
        }
        PeerOpsPush::NAME => {
            let push: PeerOpsPushParams = parse(params)?;
            let outcome = network
                .apply_remote(Some(&link.machine_id), push.ops)
                .map_err(|error| RpcError::new(codes::CONFLICT, error.to_string()))?;
            ok(PeerOpsPushResult { accepted: outcome.accepted.len() as u32, rejected: outcome.rejected.len() as u32 })
        }
        PeerPresenceMethod::NAME => {
            let presence: PeerPresence = parse(params)?;
            link.set_peer_features(&presence.features);
            network.peers.set_presence(&link.machine_id, presence);
            network.notify_changed();
            ok(Empty {})
        }
        PeerRelayOpen::NAME => super::relay::handle_open(state, link, parse(params)?).await,
        PeerRelayData::NAME => super::relay::handle_data(link, parse(params)?, StreamKind::Relay).await,
        PeerRelayClose::NAME => super::relay::handle_close(link, parse(params)?, StreamKind::Relay),
        // Remote delegation (R1): the child, its state, a stop, and the commits a worktree starts from.
        PeerDelegate::NAME
        | PeerDelegationGet::NAME
        | PeerDelegationCancel::NAME
        | PeerGitBundle::NAME
        | PeerGitImport::NAME
        | PeerThreadCreate::NAME
        | PeerThreadSend::NAME
        | PeerSchedulesStart::NAME
        | PeerSchedulesReport::NAME
        | PeerSchedulesAdopt::NAME
        | PeerSchedulesList::NAME
        | PeerSchedulesAct::NAME
        | PeerSchedulesSessions::NAME
        | PeerFork::NAME
        | PeerMovePrepare::NAME
        | PeerMoveCommit::NAME
        | PeerMoveGet::NAME
        | PeerMoveAbort::NAME
        | PeerAccountsList::NAME
        | PeerUsageSnapshotMethod::NAME => state.orchestrator.peer_dispatch(&link.machine_id, method, params).await,
        // A Pal moved here from another member (#248).
        PeerPalsAdopt::NAME => ok(state.orchestrator.peer_pals_adopt(&link.machine_id, parse(params)?).await?),
        // Attachment bytes staged for a queued send, settled before the send itself is delivered.
        PeerAssetsBegin::NAME | PeerAssetsChunk::NAME | PeerAssetsFinish::NAME => {
            super::assets_push::serve(state, link, method, params).await
        }
        // Adding a project to this machine from another one.
        PeerProvisionProbeMethod::NAME
        | PeerProvisionPrepare::NAME
        | PeerProvisionChunk::NAME
        | PeerProvisionImport::NAME
        | PeerProvisionFinish::NAME => super::provision::serve(state, link, method, params).await,
        // Forwarded agent tools (R2): the tool runs as an inbound thread; its scopes beyond `machine:tools` are checked there.
        PeerToolCall::NAME => {
            let granted = effective_scopes(network, link);
            let result = state.orchestrator.serve_tool_call(&link.machine_id, &granted, parse(params)?).await?;
            ok(result)
        }
        // Files pushed to this machine (U1) and ports forwarded from it (U3).
        PeerFilesBegin::NAME | PeerFilesChunk::NAME | PeerFilesFinish::NAME | PeerFilesAbort::NAME => {
            super::files_push::serve(state, link, method, params).await
        }
        // User skills: this machine's inventory, and a copy of one of them to other machines.
        PeerPluginsInventory::NAME => ok(crate::plugins::inventory(state).await?),
        PeerPluginsCopy::NAME => ok(super::plugin_sync::serve_copy(state, parse(params)?).await?),
        PeerPluginsInstall::NAME => ok(crate::plugins::install(state, &link.machine_id, parse(params)?).await?),
        PeerSkillsInventory::NAME => ok(super::skill_sync::inventory(state).await?),
        PeerSkillsCopy::NAME => ok(super::skill_sync::serve_copy(state, &link.machine_id, parse(params)?).await?),
        // The clipboard (U2): an explicit text, a read, and a change of the universal clipboard.
        PeerClipboardSet::NAME => ok(super::clipboard::peer_set(state, parse(params)?).await?),
        PeerClipboardGet::NAME => ok(super::clipboard::peer_get(state).await?),
        PeerClipboardAuto::NAME => {
            super::clipboard::peer_auto(state, link, parse(params)?).await?;
            ok(Empty {})
        }
        PeerPortsPrepare::NAME => ok(super::ports::direct::prepare(state, link, parse(params)?).await?),
        PeerPortsVia::NAME => ok(super::ports::hop::handle_via(state, link, parse(params)?)?),
        PeerPortsHop::NAME => ok(super::ports::hop::handle_hop(state, link, parse(params)?).await?),
        PeerPortsHopCheck::NAME => ok(super::ports::hop::handle_hop_check(state, link, parse(params)?)?),
        PeerPortsRelease::NAME => {
            let request: PeerPortsReleaseParams = parse(params)?;
            network.ports.direct.release(&link.machine_id, request.forward_id);
            network.ports.hops.release(&link.machine_id, request.forward_id);
            ok(Empty {})
        }
        PeerPortsOpen::NAME => super::ports::handle_open(state, link, parse(params)?).await,
        PeerPortsData::NAME => super::relay::handle_data(link, parse(params)?, StreamKind::Ports).await,
        PeerPortsClose::NAME => super::relay::handle_close(link, parse(params)?, StreamKind::Ports),
        PeerThreadArchiveInbound::NAME => {
            let archive: PeerThreadArchiveInboundParams = parse(params)?;
            state.orchestrator.archive_inbound_threads(&link.machine_id, archive.thread_id).await?;
            ok(Empty {})
        }
        // Shared settings (S1): the shared fields only; the target refuses any path that is not shared.
        PeerSettingsGet::NAME => ok(crate::settings_share::peer_get(state)),
        PeerSettingsPatch::NAME => ok(crate::settings_share::apply_patch(state, parse(params)?)),
        // Federated notes and tasks (S2): read-only, so `machine:tools` is all it needs.
        PeerFederatedRead::NAME => ok(super::federated::serve_read(state, &link.machine_id, parse(params)?).await?),
        // The login broker (S4) and keys pushed by another member. `machine:logins` is checked by the caller; the broker
        // checks for itself that this machine is the one the register names.
        PeerLoginBorrow::NAME
        | PeerLoginPush::NAME
        | PeerLoginRelease::NAME
        | PeerLoginStatusMethod::NAME
        | PeerLoginReleaseAll::NAME
        | PeerLoginUsage::NAME => serve_login(state, link, method, params).await,
        PeerSecretsPut::NAME => {
            super::broker::serve_secrets_put(state, &link.machine_id, parse(params)?)?;
            ok(Empty {})
        }
        PeerUpdateStart::NAME => {
            let request: PeerUpdateStartParams = parse(params)?;
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "a member asked this machine to update");
            ok(super::updates::start_self(state, request.version.as_deref()).await)
        }
        PeerHarnessUpdatesRun::NAME => {
            let request: PeerHarnessUpdatesRunParams = parse(params)?;
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "a member asked this machine to update its harnesses");
            ok(super::harness_updates::serve(state, &link.machine_id, &request.kinds))
        }
        PeerClientTokenMint::NAME => ok(super::client_grant::mint_for_peer(state, link, parse(params)?)?),
        PeerDeviceRevoke::NAME => {
            let revoke: PeerDeviceRevokeParams = parse(params)?;
            let count = super::client_grant::revoke_device_local(state, &revoke.device_id);
            tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, count, "revoked a device on a member's request");
            ok(Empty {})
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

/// The `peer.login.*` methods. Only the machine the register names serves a borrow, a usage read or a
/// release-all; only the broker may push a rotated credential, so a push from any other member is refused.
async fn serve_login(state: &AppState, link: &Arc<PeerLink>, method: &str, params: Value) -> Result<Value, RpcError> {
    let broker = state
        .orchestrator
        .login_broker()
        .cloned()
        .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "That machine can't share sign-ins."))?;
    match method {
        PeerLoginBorrow::NAME => ok(broker.serve_borrow(state, &link.machine_id, parse(params)?).await?),
        PeerLoginRelease::NAME => {
            broker.serve_release(state, &link.machine_id, parse(params)?).await?;
            ok(Empty {})
        }
        PeerLoginStatusMethod::NAME => ok(broker.serve_status(state, &link.machine_id).await),
        PeerLoginUsage::NAME => ok(broker.serve_usage(state, parse(params)?).await?),
        PeerLoginReleaseAll::NAME => {
            // Honoured only once this machine is no longer the broker (checked there), so a member cannot sign out a working one.
            ok(broker.serve_release_all(state, parse(params)?).await)
        }
        _ => {
            broker.apply_push(&link.machine_id, parse(params)?).await?;
            ok(Empty {})
        }
    }
}

/// What a peer may use right now: for a dialed link, this machine's policy for it; for an accepted
/// one, the grant's scopes narrowed by the same policy, so a register turned off after the grant
/// was issued takes effect at once. A removed or paused member keeps `machine:peer` only if paused.
pub fn effective_scopes(network: &Network, link: &PeerLink) -> Vec<Scope> {
    let policy = network.policy_scopes(&link.machine_id);
    match link.direction {
        Direction::Dialed => policy,
        // The universal clipboard is governed by this machine's own opt-in alone, so one made after the session opened
        // applies at once, as every other register does.
        Direction::Accepted => {
            policy.iter().copied().filter(|scope| *scope == Scope::MachineClipboardAuto || link.scopes.contains(scope)).collect()
        }
    }
}

/// The refusal of a call the caller's scopes don't cover. A borrow refused because Logins is off for the caller
/// names both machines and what to do; the code stays `FORBIDDEN`, which older borrowers read.
fn refused(network: &Network, link: &PeerLink, scope: Scope) -> RpcError {
    if scope != Scope::MachineLogins {
        return RpcError::forbidden(scope.as_str());
    }
    let names = network.membership().map(|membership| {
        let projection = membership.projection();
        let name = |id: &str| projection.entry(id).map(|entry| entry.descriptor.name.clone());
        (name(&membership.machine_id()), name(&link.machine_id))
    });
    let (me, caller) = match names {
        Some((Some(me), Some(caller))) => (me, caller),
        _ => ("This machine".to_string(), "that machine".to_string()),
    };
    let message = format!(
        "{me} doesn't let other machines, {caller} included, use its sign-ins. Choose Share this machine’s sign-ins for {me} in Settings → Accounts."
    );
    RpcError::new(codes::FORBIDDEN, message.clone()).with_problem(
        &koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Permission, message).with_subject(super::broker::LOGINS_OFF),
    )
}

/// How long a request may wait for one of a session's [`MAX_INBOUND_REQUESTS`] places: no longer than its caller waits
/// for the answer. A stream open is given up after 15 s ([`super::relay`], [`super::ports`]); any other call after 60 s.
fn queue_deadline(method: &str) -> Duration {
    if [PeerRelayOpen::NAME, PeerPortsOpen::NAME].contains(&method) { Duration::from_secs(15) } else { Duration::from_secs(60) }
}

struct OpeningRelay {
    link: Arc<PeerLink>,
    id: u64,
}

impl Drop for OpeningRelay {
    fn drop(&mut self) {
        self.link.opening_relays().remove(&self.id);
    }
}

/// Handle one text frame from a peer: an answer to our request, a request, or a notification.
pub async fn inbound(state: &AppState, link: &Arc<PeerLink>, text: &str) {
    link.touch();
    // Invalid Unicode is refused with an answer, not silence: an unparseable
    // frame dropped here leaves the peer's request waiting out its timeout.
    if let Some((id, error)) = crate::invalid_unicode::reject(text) {
        if let Some(id) = id {
            link.respond(RpcResponse::err(id, error)).await;
        }
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(text) else { return };
    if value.get("method").is_none() {
        if let Ok(response) = serde_json::from_value::<RpcResponse>(value) {
            link.deliver(response);
        }
        return;
    }
    let id = value.get("id").and_then(|id| serde_json::from_value::<RpcId>(id.clone()).ok());
    let method = value["method"].as_str().unwrap_or_default().to_string();
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    // Reserve the open in wire order so an inline close also finds it while it waits for a permit.
    let opening_relay = if method == PeerRelayOpen::NAME
        && let Some(stream_id) = params["stream_id"].as_u64()
    {
        let reserved = {
            let mut opening = link.opening_relays();
            if let std::collections::hash_map::Entry::Vacant(entry) = opening.entry(stream_id) {
                entry.insert(CancellationToken::new());
                true
            } else {
                false
            }
        };
        if !reserved {
            if let Some(id) = id {
                link.respond(RpcResponse::err(id, RpcError::invalid_params("that relay stream is already opening"))).await;
            }
            return;
        }
        Some(OpeningRelay { link: link.clone(), id: stream_id })
    } else {
        None
    };
    // Relay data is hot and ordered: it is handled inline. Other requests run on their own task,
    // bounded per link.
    // Presence must stay in wire order: a delayed initial snapshot must not erase update progress.
    let ordered = [PeerPresenceMethod::NAME, PeerRelayData::NAME, PeerRelayClose::NAME, PeerPortsData::NAME, PeerPortsClose::NAME]
        .contains(&method.as_str());
    let state = state.clone();
    let link = link.clone();
    let busy_link = link.clone();
    let busy_id = id.clone();
    let method_name = method.clone();
    let inbound = link.inbound.clone();
    let work = async move {
        let _opening_relay = opening_relay;
        let result = match scope_for(&method) {
            Some(Some(scope)) if method.starts_with("peer.") => {
                if effective_scopes(&state.network, &link).contains(&scope) {
                    dispatch(&state, &link, &method, params).await
                } else {
                    Err(refused(&state.network, &link, scope))
                }
            }
            _ => Err(RpcError::method_not_found(&method)),
        };
        if let Some(id) = id {
            link.respond(match result {
                Ok(value) => RpcResponse::ok(id, value),
                Err(error) => RpcResponse::err(id, error),
            })
            .await;
        }
    };
    if ordered {
        work.await;
    } else if let Ok(permit) = inbound.clone().try_acquire_owned() {
        tokio::spawn(async move {
            let _permit = permit;
            work.await;
        });
    } else if busy_link.queued.fetch_add(1, Ordering::SeqCst) < MAX_QUEUED_REQUESTS {
        // A burst (a page opening many relayed requests at once) waits its turn instead of failing, but only while its
        // caller still waits for the answer: a stream opened after that would have no reader.
        let queued = busy_link.queued.clone();
        let deadline = tokio::time::Instant::now() + queue_deadline(&method_name);
        tokio::spawn(async move {
            let permit = tokio::time::timeout_at(deadline, inbound.acquire_owned()).await;
            queued.fetch_sub(1, Ordering::SeqCst);
            match permit {
                Ok(Ok(_permit)) => work.await,
                Ok(Err(_)) => {}
                Err(_) => {
                    tracing::debug!(target: SESSION_TARGET, machine = %busy_link.machine_id, method = %method_name, "dropped a request that waited longer than its caller");
                    if let Some(id) = busy_id {
                        busy_link.respond(RpcResponse::err(id, RpcError::internal("too many concurrent requests on this session"))).await;
                    }
                }
            }
        });
    } else {
        busy_link.queued.fetch_sub(1, Ordering::SeqCst);
        if let Some(id) = busy_id {
            busy_link.respond(RpcResponse::err(id, RpcError::internal("too many concurrent requests on this session"))).await;
        }
    }
}

/// Handle one binary frame from a peer: relay or port data (`relay.frames.v2`), under the same capability as its JSON
/// notification.
pub fn inbound_binary(state: &AppState, link: &Arc<PeerLink>, frame: &[u8]) {
    link.touch();
    let Some((kind, stream_id, text, bytes)) = super::relay::decode_frame(frame) else { return };
    let method = match kind {
        StreamKind::Relay => PeerRelayData::NAME,
        StreamKind::Ports => PeerPortsData::NAME,
    };
    let Some(Some(scope)) = scope_for(method) else { return };
    if effective_scopes(&state.network, link).contains(&scope) {
        super::relay::handle_binary(link, kind, stream_id, text, bytes);
    }
}

/// After a link opens: compare membership and exchange what each side lacks, then say who we are.
async fn after_open(state: &AppState, link: &Arc<PeerLink>, dialer: bool) {
    let network = &state.network;
    let Some(membership) = network.membership() else { return };
    if dialer {
        match link.call::<PeerOpsSync>(membership.sync_request()).await {
            Ok(theirs) => {
                if !theirs.ops.is_empty()
                    && let Err(error) = network.apply_remote(Some(&link.machine_id), theirs.ops)
                {
                    tracing::warn!(target: SESSION_TARGET, machine = %link.machine_id, %error, "could not apply the peer's operations");
                }
                let lacking = membership.ops_since(&theirs.ids);
                if !lacking.is_empty() {
                    let _ = link.call::<PeerOpsPush>(PeerOpsPushParams { ops: lacking }).await;
                }
            }
            Err(error) => tracing::warn!(target: SESSION_TARGET, machine = %link.machine_id, %error.message, "operation sync failed"),
        }
    }
    if dialer {
        super::spaces::sync(state, link, true).await;
    }
    let _ = link.notify(PeerPresenceMethod::NAME, serde_json::to_value(network.presence()).unwrap_or(Value::Null)).await;
}

/// A removal can land while a session is being opened, after `drop_machine` closed the links that
/// existed. Looked at once the link is registered, so either the removal finds the link or the
/// link finds the removal: a removed machine never keeps a session. The link was just registered, so
/// `drop_machine` ends it (or the link that replaced it already did) after telling the machine.
fn removed_while_opening(state: &AppState, link: &Arc<PeerLink>) -> bool {
    if !state.network.membership().is_some_and(|membership| !membership.is_member(&link.machine_id)) {
        return false;
    }
    state.network.drop_machine(&link.machine_id);
    true
}

/// A session the other machine opened to us: register it and send our side of the opening.
/// Called by the WebSocket layer once the grant has authenticated the upgrade.
pub fn accept(state: &AppState, link: Arc<PeerLink>) {
    state.network.peers.register(link.clone());
    if removed_while_opening(state, &link) {
        return;
    }
    state.network.notify_changed();
    tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "accepted a session");
    let state = state.clone();
    tokio::spawn(async move { after_open(&state, &link, false).await });
}

/// An accepted link ended.
pub fn accepted_ended(state: &AppState, link: &Arc<PeerLink>) {
    link.close();
    state.network.peers.unregister(link, None);
    state.network.notify_changed();
    // A session that dropped is looked at once (§3.1).
    state.network.wake();
}

// ---- dialing ----

fn candidate_ports(descriptor_port: Option<u16>) -> Vec<u16> {
    match descriptor_port {
        Some(port) => vec![port],
        None => PORT_RANGE.collect(),
    }
}

pub(super) async fn tcp_connect(network: &Network, addr: SocketAddr) -> std::io::Result<tokio::net::TcpStream> {
    let socket = if addr.is_ipv4() { tokio::net::TcpSocket::new_v4()? } else { tokio::net::TcpSocket::new_v6()? };
    if let Some(source) = network.tailscale.dial_source()
        && source.is_ipv4() == addr.is_ipv4()
    {
        socket.bind(SocketAddr::new(source, 0))?;
    }
    let stream = tokio::time::timeout(Duration::from_secs(10), socket.connect(addr)).await.map_err(|_| std::io::ErrorKind::TimedOut)??;
    // Session frames are small and latency-bound (requests, credit grants): Nagle would hold them for an ACK.
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// How long a session socket's WebSocket upgrade may wait for its answer. A path that dies after the request left (the
/// machine slept, the NAT mapping went away) never answers, and the socket has no keepalive to notice.
pub(super) fn upgrade_timeout(timing: &super::Timing) -> Duration {
    timing.dial_deadline.min(Duration::from_secs(15))
}

/// Open the WebSocket of an established session.
async fn connect_socket(
    network: &Network,
    target: &Target,
    token: &str,
) -> Result<tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>, String> {
    let ip = network.tailscale.dial_target(target.ts_ip);
    let addr = SocketAddr::new(ip, target.port);
    let stream = tcp_connect(network, addr).await.map_err(|error| format!("could not connect the session socket: {error}"))?;
    let mut request = target.ws_url(network).into_client_request().map_err(|error| error.to_string())?;
    let header = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|error| error.to_string())?;
    request.headers_mut().insert(AUTHORIZATION, header);
    let wait = upgrade_timeout(&network.timing);
    let (socket, _) = tokio::time::timeout(wait, tokio_tungstenite::client_async(request, stream))
        .await
        .map_err(|_| format!("the session socket did not answer within {} s", wait.as_secs_f32()))?
        .map_err(|error| format!("the session socket was refused: {error}"))?;
    Ok(socket)
}

/// How one dial of the pass ended.
enum Attempt {
    Done(Result<(), String>),
    /// Given up because the network changed while it ran: not a failure of the member, tried again at once.
    GivenUp,
}

/// Run `future` within `limit` of awake time (#600): sleep or stall time absorbed while it
/// runs extends the limit by that much, so the budget it had left is the budget it finishes
/// with. `None` when the awake budget ran out.
async fn absorb_timeout<T>(peers: &Peers, limit: Duration, future: impl std::future::Future<Output = T>) -> Option<T> {
    let baseline = peers.absorbed_total();
    let notify = peers.absorbed_notify.clone();
    let started = tokio::time::Instant::now();
    tokio::pin!(future);
    loop {
        let absorbed = peers.absorbed_total().saturating_sub(baseline);
        let deadline = started + limit + absorbed;
        tokio::select! {
            result = &mut future => return Some(result),
            _ = tokio::time::sleep_until(deadline) => {
                // An absorb that landed after the deadline was computed extends it; only a
                // deadline still in the past after recounting is a real timeout.
                if tokio::time::Instant::now() >= started + limit + peers.absorbed_total().saturating_sub(baseline) {
                    return None;
                }
            }
            _ = notify.notified() => {}
        }
    }
}

/// Run one dial within the timing's deadline of awake time, giving it up only when the
/// attempts token is cancelled (the pass limit, or the network switched off and on). A wake,
/// a stall and a tailnet change reuse the dial instead of giving it up (#600).
async fn bounded(peers: &Peers, deadline: Duration, dial: impl std::future::Future<Output = Result<(), String>>) -> Attempt {
    let attempts = peers.attempts();
    tokio::select! {
        result = absorb_timeout(peers, deadline, dial) => Attempt::Done(
            result.unwrap_or_else(|| Err(format!("no answer within {} s; the attempt was given up", deadline.as_secs_f32())))
        ),
        _ = attempts.cancelled() => Attempt::GivenUp,
    }
}

/// Dial a member: verify it, open a session, connect and run the link until it ends. Returns when
/// the link is registered (the run continues on its own tasks) or the attempt failed.
/// Dial a member that Tailscale lists offline. A node that lost contact with Tailscale's coordination
/// server is listed offline by its peers yet still passes traffic through DERP relays, so the one cheap
/// well-known probe decides whether a session is worth opening.
async fn dial_listed_offline(state: &AppState, member: &str, node: &TsNode, url: Option<String>) -> Result<(), String> {
    if probe_node(state, node.clone()).await.is_none() {
        // The address it published, if any, is the other way to reach it.
        if let Some(url) = url {
            return super::dial_out::dial(state, member, &url).await;
        }
        return Err("Tailscale lists it offline and nothing answered".into());
    }
    tracing::info!(target: SESSION_TARGET, machine = %member, "Tailscale lists this machine offline, but it answers; dialing it");
    dial(state, member, node).await
}

async fn dial(state: &AppState, member: &str, node: &TsNode) -> Result<(), String> {
    let network = &state.network;
    let membership = network.membership().ok_or("the network is unavailable")?;
    let projection = membership.projection();
    let entry = projection.entry(member).filter(|entry| entry.removed.is_none()).ok_or("not a member")?;
    let ip = node.ip().ok_or("the node has no tailnet address")?;
    let wanted: Vec<Scope> = Scope::MACHINE.to_vec();
    let mut last = String::from("no listener answered");
    for port in candidate_ports(entry.descriptor.port) {
        let target =
            Target { machine_id: member.to_string(), signing_key: entry.descriptor.signing_key.clone(), ts_ip: ip, port, url: None };
        match session::open(network, membership, &target, &wanted, None).await {
            Ok(established) => {
                let socket = connect_socket(network, &target, &established.token).await?;
                run_dialed(state.clone(), target, established, socket);
                return Ok(());
            }
            // Nothing listens on this port: try the next one the peer may have taken (§3.1).
            Err(session::SessionError::Identity(well_known::ProbeError::Unreachable(reason))) => last = reason,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(last)
}

/// How often an online member's `last_seen` moves while its session is up.
const SEEN_REFRESH: chrono::Duration = chrono::Duration::seconds(60);

/// A member with a live session was seen now: its `last_seen` moves (at most once per [`SEEN_REFRESH`]) and is stored.
pub(super) fn touch_seen(state: &AppState, machine_id: &str) {
    if let Some(seen) = state.network.peers.refresh_seen(machine_id) {
        let _ = state.store.network_machine_touch(machine_id, seen);
        super::online::mark(&state.store, machine_id, seen);
    }
}

/// Ping every `ping_every`; a link that has heard nothing for `dead_after` (three missed pings) is
/// closed, which the reader turns into an offline peer and a reconnect with backoff. `alive` runs on
/// every beat of a live link (it keeps the member's `last_seen` current).
pub(super) fn spawn_heartbeat(link: Arc<PeerLink>, timing: super::Timing, ping: mpsc::Sender<()>, alive: impl Fn() + Send + 'static) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = link.closed() => break,
                _ = tokio::time::sleep(timing.ping_every) => {}
            }
            if link.idle_for() > timing.dead_after {
                tracing::warn!(target: SESSION_TARGET, machine = %link.machine_id, "the peer missed its heartbeats; closing the session");
                link.close();
                break;
            }
            alive();
            let _ = ping.try_send(());
        }
    });
}

pub(super) fn run_dialed<S>(
    state: AppState,
    target: Target,
    established: session::Established,
    socket: tokio_tungstenite::WebSocketStream<S>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Outgoing>(256);
    let lane_closed = CancellationToken::new();
    let (bulk, mut bulk_rx) = BulkLane::new(lane_closed.clone());
    let link = PeerLink::new(
        target.machine_id.clone(),
        Direction::Dialed,
        None,
        established.scopes.clone(),
        Arc::new(ChannelSink { control: out_tx, bulk }),
    );
    let timing = state.network.timing.clone();
    let (ping_tx, mut ping_rx) = mpsc::channel::<()>(1);

    // Writer: pings, control frames, then stream data.
    let writer_link = link.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = writer_link.closed() => break,
                ping = ping_rx.recv() => match ping {
                    Some(()) => if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break },
                    None => break,
                },
                frame = next_frame(&mut out_rx, &mut bulk_rx) => {
                    let (message, _held) = match frame {
                        Some(Ok(message)) => (message, None),
                        Some(Err(data)) => {
                            let (message, held) = data.into_parts();
                            (message, Some(held))
                        }
                        None => break,
                    };
                    let message = match message {
                        Outgoing::Text(text) => Message::Text(text.into()),
                        Outgoing::Binary(bytes) => Message::Binary(bytes.into()),
                    };
                    if sink.send(message).await.is_err() { break }
                }
            }
        }
        lane_closed.cancel();
        let _ = sink.close().await;
        writer_link.close();
    });

    // Heartbeat: a ping every interval; three missed ones and the link is dead.
    let seen_state = state.clone();
    let seen_id = link.machine_id.clone();
    spawn_heartbeat(link.clone(), timing.clone(), ping_tx, move || touch_seen(&seen_state, &seen_id));

    // Renewal: a new signed request names the grant, so the socket keeps its authority (§3.3).
    let renew_state = state.clone();
    let renew_link = link.clone();
    let renew_target = target.clone();
    let grant_id = established.grant_id.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = renew_link.closed() => break,
                _ = tokio::time::sleep(renew_state.network.timing.renew_after) => {}
            }
            let Some(membership) = renew_state.network.membership() else { break };
            let wanted = Scope::MACHINE.to_vec();
            if let Err(error) = session::open(&renew_state.network, membership, &renew_target, &wanted, Some(&grant_id)).await {
                tracing::warn!(target: SESSION_TARGET, machine = %renew_link.machine_id, %error, "could not renew the session; reconnecting");
                renew_link.close();
                break;
            }
        }
    });

    // Reader: answers, requests and pongs. When it ends the link is over.
    let reader_state = state.clone();
    let reader_link = link.clone();
    tokio::spawn(async move {
        let mut error = None;
        loop {
            tokio::select! {
                _ = reader_link.closed() => break,
                frame = stream.next() => match frame {
                    Some(Ok(Message::Text(text))) => inbound(&reader_state, &reader_link, text.as_str()).await,
                    Some(Ok(Message::Binary(frame))) => inbound_binary(&reader_state, &reader_link, &frame),
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => reader_link.touch(),
                    Some(Err(failure)) => { error = Some(failure.to_string()); break }
                }
            }
        }
        reader_link.close();
        reader_state.network.peers.unregister(&reader_link, error);
        reader_state.network.notify_changed();
        // A session that dropped is looked at once.
        reader_state.network.wake();
    });

    state.network.peers.register(link.clone());
    if removed_while_opening(&state, &link) {
        return;
    }
    state.network.notify_changed();
    tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "opened a session");
    tokio::spawn(async move { after_open(&state, &link, true).await });
}

// ---- the worker ----

/// A fingerprint of who is online, to notice that the tailnet changed.
pub(super) fn signature(status: &TsStatus) -> String {
    let mut online: Vec<&str> = status.peers.iter().filter(|peer| peer.online).map(|peer| peer.node_id.as_str()).collect();
    online.sort_unstable();
    format!("{}|{}", status.running, online.join(","))
}

/// How soon a network listener that failed to open is tried again.
const LISTEN_RETRY: Duration = Duration::from_secs(10);

/// The longest one pass of the worker may take, dials, discovery and joining together. Each step is bounded on its own;
/// this is the last line, so nothing that hangs can stop the worker for good.
const PASS_LIMIT: Duration = Duration::from_secs(180);
/// The longest the worker waits on the shared spaces of the links after a pass.
const SPACES_LIMIT: Duration = Duration::from_secs(60);

/// The background worker: runs a pass, then waits for the next tick, a retry that is due, or a
/// wake-up. It ends with the daemon.
pub async fn run(state: AppState) {
    let network = state.network.clone();
    // Sleep and tailnet changes cut the backoff short; it ends with the daemon too.
    tokio::spawn(super::wake_watch::run(state.clone()));
    loop {
        network.peers.set_pass_started(Some(Instant::now()));
        let retry = match absorb_timeout(&network.peers, PASS_LIMIT, pass(&state)).await {
            Some(retry) => retry,
            None => {
                tracing::warn!(target: SESSION_TARGET, limit_s = PASS_LIMIT.as_secs(), "a pass of the machine network ran past its limit; giving it up and starting over");
                network.peers.give_up_attempts();
                Some(network.timing.backoff_min)
            }
        };
        network.peers.set_pass_started(None);
        // This machine was online for this slot of the week (`online_ratio_7d`).
        if let Some(me) = network.machine_id() {
            super::online::mark(&state.store, &me, chrono::Utc::now());
        }
        let spaces = async {
            super::list_cache::refresh(&state).await;
            super::spaces::reconcile(&state).await;
            // Group members twice: this machine's own edits go out, then what the others sent is applied.
            super::group_sync::reconcile(&state).await;
            for link in network.peers.links() {
                super::spaces::sync(&state, &link, false).await;
                super::preferences::sync(&state, &link).await;
                super::accounts_sync::sync(&state, &link).await;
                super::group_sync::sync(&state, &link).await;
            }
            super::group_sync::reconcile(&state).await;
        };
        if absorb_timeout(&network.peers, SPACES_LIMIT, spaces).await.is_none() {
            tracing::warn!(target: SESSION_TARGET, "syncing spaces with the other machines ran past its limit; going on");
        }
        let tick = if network.is_watching() { network.timing.tick_watching } else { network.timing.tick_idle };
        // A group repository whose add failed for a passing reason is tried again on its own backoff, not the tick.
        let retry = [retry, super::group_sync::next_retry(&state)].into_iter().flatten().min();
        let mut wait = retry.map_or(tick, |retry| retry.min(tick)).max(Duration::from_millis(20));
        // A listener that could not open (a daemon started at boot before Tailscale was up) is tried
        // again soon, not on the idle tick: until it opens, no other machine can reach this one.
        if network.listen_info().error.is_some() {
            wait = wait.min(LISTEN_RETRY);
        }
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = tokio::time::sleep(wait) => {}
            _ = network.woken() => {}
        }
    }
    state.network.peers.close_all();
}

/// One pass of the worker. Returns when the next scheduled retry is due.
pub async fn pass(state: &AppState) -> Option<Duration> {
    let network = &state.network;
    // Read and applied under the switch's own lock: a read from before `network.set_enabled` saved "off" must not
    // turn the flag back on after that call set it.
    let enabled = {
        let _guard = network.enabled_change.lock().await;
        // A queued pass can resume after shutdown while the saved preference still says on.
        if state.shutdown.is_cancelled() {
            network.set_enabled(false);
            network.peers.close_all();
            return None;
        }
        let enabled = state.settings.get().network.enabled;
        network.set_enabled(enabled);
        enabled
    };
    crate::exposure::apply_network(state, enabled).await;
    let membership = network.membership()?;
    if !enabled {
        network.peers.close_all();
        return None;
    }
    // A machine off the tailnet (or with Tailscale stopped) has no status, but it still dials the
    // members that publish a URL (§3.5).
    let raw_status = network.tailscale.status().await.ok();
    let status = raw_status.clone().filter(|status| status.running);
    // Tailscale that cannot reach its coordination server reports itself offline (`running` is false)
    // while the backend still passes traffic through DERP; its peer list is still good for dialing.
    let dial_status = raw_status.filter(|status| status.running || status.backend_state == "Running");
    if let Some(status) = &status {
        let sig = signature(status);
        let changed = {
            let mut inner = network.peers.lock();
            std::mem::replace(&mut inner.signature, sig.clone()) != sig
        };
        if changed {
            // A tailnet change is the moment an unreachable peer may have become reachable.
            network.peers.reset_backoff();
            network.notify_changed();
        }
    }

    let me = membership.machine_id();
    if membership.self_is_member() {
        reopen_widened_sessions(network);
        super::dial_out::publish_url(state).await;
        let projection = membership.projection();
        let own_url = super::dial_out::url_of(&projection, &me);
        let mut dials = Vec::new();
        let mut url_dials = Vec::new();
        for (id, entry) in projection.members() {
            if *id == me || network.peers.link(id).is_some() {
                continue;
            }
            // A paused member gets no session.
            if entry.paused {
                tracing::debug!(target: SESSION_TARGET, machine = %id, "not dialing: the member is paused");
                continue;
            }
            if !network.peers.due(id) {
                if let Some((left, failures)) = network.peers.waiting(id) {
                    tracing::debug!(target: SESSION_TARGET, machine = %id, failures, wait_s = left.as_secs_f32(), "not dialing yet: waiting after failed attempts");
                }
                continue;
            }
            let node = dial_status.as_ref().zip(entry.descriptor.ts_node_id.as_deref()).and_then(|(status, node_id)| status.peer(node_id));
            if let Some(node) = node.filter(|node| node.ip().is_some()) {
                // The member with the smaller id dials (§3.3). Tailscale may list a member offline that
                // still answers (it lost its coordination server and passes traffic through DERP), so an
                // offline member is dialed too, after a cheap probe and on a slower schedule.
                let url =
                    super::dial_out::url_of(&projection, id).filter(|_| !node.online && (own_url.is_none() || me.as_str() < id.as_str()));
                if me.as_str() < id.as_str() {
                    dials.push((id.clone(), node.clone(), url));
                } else if let Some(url) = url {
                    // A larger id that cannot see the other online dials the address it published.
                    url_dials.push((id.clone(), url));
                } else {
                    nudge_dialer(state, id, node);
                }
                continue;
            }
            // Not on the tailnet from here. A member that published a URL can be dialed there; of two
            // that both can be reached, the smaller id dials, and one that cannot be reached always does.
            if let Some(url) = super::dial_out::url_of(&projection, id).filter(|_| own_url.is_none() || me.as_str() < id.as_str()) {
                url_dials.push((id.clone(), url));
            } else if me.as_str() < id.as_str() {
                network.peers.fail_quiet(id, "not online on the tailnet");
            }
        }
        // Every dial is bounded by the deadline, and all of them are given up when the network changes meanwhile, so one
        // that never answers cannot hold the worker (and every other member with it).
        let deadline = network.timing.dial_deadline;
        let results = futures::stream::iter(dials)
            .map(|(id, node, url)| async move {
                let dialing =
                    async { if node.online { dial(state, &id, &node).await } else { dial_listed_offline(state, &id, &node, url).await } };
                let result = bounded(&network.peers, deadline, dialing).await;
                (id, !node.online, result)
            })
            .buffer_unordered(MAX_CONCURRENT_PROBES)
            .collect::<Vec<_>>()
            .await;
        let url_results = futures::stream::iter(url_dials)
            .map(|(id, url)| async move {
                let result = bounded(&network.peers, deadline, super::dial_out::dial(state, &id, &url)).await;
                (id, false, result)
            })
            .buffer_unordered(MAX_CONCURRENT_PROBES)
            .collect::<Vec<_>>()
            .await;
        for (id, listed_offline, attempt) in results.into_iter().chain(url_results) {
            let result = match attempt {
                Attempt::Done(result) => result,
                Attempt::GivenUp => {
                    tracing::info!(target: SESSION_TARGET, machine = %id, "gave up a dial: the pass was restarted while it ran; dialing again now");
                    network.wake();
                    continue;
                }
            };
            match result {
                Ok(()) if listed_offline => {
                    tracing::info!(target: SESSION_TARGET, machine = %id, "Tailscale lists this machine offline, but it answered; opened a session");
                }
                Ok(()) => {}
                Err(error) => {
                    tracing::debug!(target: SESSION_TARGET, machine = %id, %error, listed_offline, "could not open a session");
                    if listed_offline {
                        network.peers.fail_slow(&id, &network.timing, error);
                    } else {
                        network.peers.fail(&id, &network.timing, error);
                    }
                }
            }
        }
    }

    if let Some(status) = &status {
        discover(state, status).await;
        super::join::auto_join(state, status).await;
    }
    network.peers.soonest_retry()
}

/// A session this machine accepted carries the capabilities its policy allowed when the grant was
/// issued. When the policy later widens (a capability turned on, a pause lifted), the session is
/// reopened: the dialer reconnects at once and its new grant carries them. Narrowing needs nothing,
/// since [`effective_scopes`] applies the policy at use time.
fn reopen_widened_sessions(network: &Network) {
    for link in network.peers.links() {
        if link.direction != Direction::Accepted {
            continue;
        }
        // The clipboard opt-in is checked against this machine's policy alone, never the grant.
        let widened: Vec<Scope> = network
            .policy_scopes(&link.machine_id)
            .into_iter()
            .filter(|scope| *scope != Scope::MachineClipboardAuto && !link.scopes.contains(scope))
            .collect();
        if !network.peers.widening_is_new(&link.machine_id, &widened) {
            continue;
        }
        tracing::info!(target: SESSION_TARGET, machine = %link.machine_id, "this machine's policy widened; reopening the session");
        network.drop_session(&link.machine_id);
    }
}

/// A member with a larger id dials this machine, not the other way round. On its way back (a restart)
/// this machine tells it so, instead of waiting for the wait its failed attempts earned: a well-known
/// check, which the member takes as news (`Network::nudge_discovery`).
fn nudge_dialer(state: &AppState, member: &str, node: &TsNode) {
    let network = &state.network;
    let Some(address) = node.ip() else {
        return;
    };
    let every = if node.online { Duration::from_secs(10).min(network.timing.tick_watching) } else { network.timing.offline_retry };
    let Some(claim) = network.peers.begin_nudge_out(member, address, every) else {
        return;
    };
    let flight = NudgeFlight { network: state.network.clone(), member: member.to_string(), claim };
    let state = state.clone();
    let node = node.clone();
    tokio::spawn(async move {
        let _flight = flight;
        tokio::select! {
            biased;
            _ = state.shutdown.cancelled() => {}
            _ = probe_node(&state, node) => {}
        }
    });
}

/// Releases a nudge probe's single-flight claim on completion, failure or cancellation.
struct NudgeFlight {
    network: Arc<Network>,
    member: String,
    claim: NudgeClaim,
}

impl Drop for NudgeFlight {
    fn drop(&mut self) {
        self.network.peers.end_nudge_out(&self.member, self.claim);
    }
}

impl Peers {
    /// Note why a member cannot be dialed without counting it as a failed attempt: the status
    /// change that brings it back resets the schedule anyway.
    fn fail_quiet(&self, machine_id: &str, reason: &str) {
        let mut inner = self.lock();
        inner.status.entry(machine_id.to_string()).or_default().last_error = Some(reason.to_string());
    }
}

/// Probe online peers that are not members for the well-known endpoint (§3.1).
async fn discover(state: &AppState, status: &TsStatus) {
    let network = &state.network;
    let Some(membership) = network.membership() else { return };
    let projection = membership.projection();
    let ttl = network.timing.found_ttl;
    let candidates: Vec<TsNode> = {
        let mut inner = network.peers.lock();
        // Members are never "found"; nodes that left the tailnet are dropped. A node whose machine
        // was removed is found again (a rejoined machine has a new key); only a click adds it (§2.6).
        let known: Vec<String> = projection.members().filter_map(|(_, entry)| entry.descriptor.ts_node_id.clone()).collect();
        // Last-known found state survives a wake plus a brief network outage (#600): during
        // the post-wake grace a node the tailnet cannot list yet is retained, not discarded
        // as stale. A node that became a member is still dropped here, and one whose machine
        // was removed is dropped just below: authoritative state ignores the grace.
        let in_grace = inner.resume_grace_until.is_some_and(|at| Instant::now() < at);
        inner.found.retain(|node_id, _| !known.contains(node_id) && (in_grace || status.peer(node_id).is_some_and(|peer| peer.online)));
        // What answered as a machine that was removed is stale: that node may have rejoined with a new
        // identity (§2.6), so it is looked at again now.
        let stale: Vec<String> = inner
            .found
            .iter()
            .filter(|(_, entry)| projection.is_removed(&entry.descriptor.machine_id))
            .map(|(node, _)| node.clone())
            .collect();
        for node in stale {
            inner.found.remove(&node);
            inner.probed.remove(&node);
        }
        // A node that answered is not probed again for `ttl`; one that did not (Koko may simply not be
        // running there yet) is looked at again on the next tick.
        let unanswered_ttl = ttl.min(network.timing.tick_watching);
        let answered: Vec<String> = inner.found.keys().cloned().collect();
        inner.probed.retain(|node_id, at| at.elapsed() < if answered.contains(node_id) { ttl } else { unanswered_ttl });
        status
            .peers
            .iter()
            .filter(|peer| peer.online && peer.ip().is_some() && !peer.node_id.is_empty())
            .filter(|peer| !known.contains(&peer.node_id))
            .filter(|peer| !inner.probed.contains_key(&peer.node_id))
            .cloned()
            .collect()
    };
    if candidates.is_empty() {
        return;
    }
    {
        let mut inner = network.peers.lock();
        for peer in &candidates {
            inner.probed.insert(peer.node_id.clone(), Instant::now());
        }
    }
    let candidate_ids: Vec<String> = candidates.iter().map(|node| node.node_id.clone()).collect();
    let found = futures::stream::iter(candidates)
        .map(|node| async move { probe_node(state, node).await })
        .buffer_unordered(MAX_CONCURRENT_PROBES)
        .collect::<Vec<_>>()
        .await;
    // A node that nudged us and does not answer yet (its listener may still be coming up) is probed again
    // in a moment, not at the next tick.
    for node_id in candidate_ids {
        if found.iter().flatten().any(|entry| entry.node.node_id == node_id) {
            network.peers.node_answered(&node_id);
        } else if let Some(wait) = network.peers.retry_awaited(&node_id, network.timing.backoff_min) {
            let network = state.network.clone();
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                network.peers.forget_probes(Some(&node_id));
                network.wake();
            });
        }
    }
    let found: Vec<FoundEntry> = found.into_iter().flatten().collect();
    tell_removed_machines(state, &found);
    let mut changed = false;
    {
        let mut inner = network.peers.lock();
        for entry in found {
            tracing::debug!(target: DISCOVERY_TARGET, machine = %entry.descriptor.machine_id, node = %entry.node.node_id, "found a machine on the tailnet");
            changed |= inner.found.insert(entry.node.node_id.clone(), entry).is_none();
        }
    }
    if changed {
        network.notify_changed();
    }
}

/// A machine that was removed while it was offline, with the larger id, never dials: it nudges the member that should
/// dial it, and members do not dial removed machines. When a removed machine nudged this one (so it does not know)
/// and discovery then finds it answering with the very key the set recorded for it (its well-known proof verified),
/// this member dials it once to say farewell (ADE-120): the removed machine still takes it for a member and grants
/// the session, and the link that opens is handed to [`Network::say_farewell`] by `removed_while_opening`, which
/// pushes the operations that removed it. Once per nudge, and at most once per
/// [`super::Timing::removal_notice_every`] for each machine; a removed machine that knows nudges no one.
fn tell_removed_machines(state: &AppState, found: &[FoundEntry]) {
    let network = &state.network;
    let Some(membership) = network.membership().filter(|membership| membership.self_is_member()) else { return };
    let projection = membership.projection();
    for entry in found {
        let answered = &entry.descriptor;
        let removed = projection
            .entry(&answered.machine_id)
            .is_some_and(|recorded| recorded.removed.is_some() && recorded.descriptor.signing_key == answered.signing_key);
        if !removed
            || network.peers.link(&answered.machine_id).is_some()
            || !network.take_farewell_wanted(&answered.machine_id)
            || !network.removal_notice_due(&answered.machine_id)
        {
            continue;
        }
        let state = state.clone();
        let entry = entry.clone();
        tokio::spawn(async move {
            let machine = entry.descriptor.machine_id.clone();
            match farewell_dial(&state, &entry).await {
                Ok(()) => tracing::info!(target: SESSION_TARGET, %machine, "told a removed machine that it was removed"),
                Err(error) => {
                    tracing::debug!(target: SESSION_TARGET, %machine, %error, "could not tell a removed machine that it was removed")
                }
            }
        });
    }
}

/// Open a session to a removed machine only to close it with the operations that removed it.
async fn farewell_dial(state: &AppState, found: &FoundEntry) -> Result<(), String> {
    let network = &state.network;
    let membership = network.membership().ok_or("the network is unavailable")?;
    let projection = membership.projection();
    let machine_id = found.descriptor.machine_id.as_str();
    let entry = projection.entry(machine_id).filter(|entry| entry.removed.is_some()).ok_or("not a removed machine")?;
    let ip = found.node.ip().ok_or("the node has no tailnet address")?;
    let target = Target {
        machine_id: machine_id.to_string(),
        signing_key: entry.descriptor.signing_key.clone(),
        ts_ip: ip,
        port: found.port,
        url: None,
    };
    let established = session::open(network, membership, &target, &[Scope::MachinePeer], None).await.map_err(|error| error.to_string())?;
    let socket = connect_socket(network, &target, &established.token).await?;
    // Registered, found removed, told and closed: `run_dialed` never treats it as a member's session.
    run_dialed(state.clone(), target, established, socket);
    Ok(())
}

pub(super) async fn probe_node(state: &AppState, node: TsNode) -> Option<FoundEntry> {
    let network = &state.network;
    let ip = node.ip()?;
    let dial_ip = network.tailscale.dial_target(ip);
    // A node that drops packets (a firewall, a phone asleep) costs one timeout, not one per port: the
    // ports are tried together and the first answer wins.
    let timeout = if dial_ip.is_loopback() { Duration::from_secs(3) } else { Duration::from_secs(6) };
    let mut probes = futures::stream::iter(PORT_RANGE)
        .map(|port| async move {
            well_known::probe(&network.http, &well_known::base_url(dial_ip, port), None, timeout, network.timing.clock_window)
                .await
                .map(|descriptor| (port, descriptor))
        })
        .buffer_unordered(PORT_RANGE.count());
    while let Some(result) = probes.next().await {
        // Nothing there, or not Koko: wait for the others.
        if let Ok((port, descriptor)) = result {
            let whois = network.tailscale.whois(ip).await.ok();
            return Some(FoundEntry { node, whois, descriptor, port, probed_at: Instant::now() });
        }
    }
    None
}

/// The address a probe or session actually uses for a tailnet peer, for the doctor and the tests.
pub fn dial_address(network: &Network, ts_ip: IpAddr, port: u16) -> SocketAddr {
    SocketAddr::new(network.tailscale.dial_target(ts_ip), port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::Timing;

    #[test]
    fn a_member_listed_offline_waits_at_least_the_offline_retry_after_a_failed_attempt() {
        let timing = Timing::default();
        let peers = Peers::default();
        peers.fail_slow("m", &timing, "nothing answered".into());
        assert!(!peers.due("m"));
        let wait = peers.soonest_retry().unwrap();
        assert!(wait > Duration::from_secs(25) && wait <= timing.offline_retry, "{wait:?}");
        // The plain schedule would have retried after 2 s.
        peers.fail("n", &timing, "nothing answered".into());
        assert!(peers.soonest_retry().unwrap() <= Duration::from_secs(2));
    }

    #[test]
    fn a_dial_is_bounded_by_its_awake_deadline_and_a_wake_reuses_it() {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap().block_on(async {
            let peers = Peers::default();
            let hung = std::future::pending::<Result<(), String>>();
            let started = Instant::now();
            let Attempt::Done(Err(error)) = bounded(&peers, Duration::from_millis(100), hung).await else { panic!("a failure") };
            assert!(error.contains("no answer"), "{error}");
            assert!(started.elapsed() < Duration::from_secs(2));

            // A pre-check started before a gap completes after it with only its remaining
            // awake budget: the gap is absorbed, so work that needs 300 ms of awake time
            // inside a 200 ms budget plus a 500 ms absorbed gap still completes.
            let peers = Arc::new(Peers::default());
            let dial = async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                Ok(())
            };
            let waiting = {
                let peers = peers.clone();
                tokio::spawn(async move { bounded(&peers, Duration::from_millis(200), dial).await })
            };
            tokio::time::sleep(Duration::from_millis(100)).await;
            peers.after_resume(Instant::now() + Duration::from_secs(60));
            assert!(!waiting.is_finished(), "a wake reuses the dial in flight, it does not give it up");
            peers.absorb_gap(Duration::from_millis(500));
            let done = tokio::time::timeout(Duration::from_secs(2), waiting).await.expect("completes").unwrap();
            assert!(matches!(done, Attempt::Done(Ok(()))), "the remaining awake budget was enough");

            // Only the explicit restart gives a dial up, and it is not a failure.
            let peers = Arc::new(Peers::default());
            let waiting = {
                let peers = peers.clone();
                tokio::spawn(async move { bounded(&peers, Duration::from_secs(60), std::future::pending()).await })
            };
            tokio::task::yield_now().await;
            peers.give_up_attempts();
            let given_up = tokio::time::timeout(Duration::from_secs(2), waiting).await.expect("given up at once").unwrap();
            assert!(matches!(given_up, Attempt::GivenUp));
            assert!(!peers.attempts().is_cancelled(), "the next pass dials with a fresh token");
        });
    }

    #[test]
    fn a_server_retry_hint_holds_across_a_wake_and_is_capped() {
        let timing = Timing::default();
        let peers = Peers::default();
        peers.note_retry_hint("m", Duration::from_secs(120));
        peers.fail("m", &timing, "refused".into());
        assert!(!peers.due("m"));
        assert!(peers.soonest_retry().unwrap() > Duration::from_secs(100), "the hint, not the 2 s backoff");
        // A wake resets backoff waits, never a server retry hint.
        peers.after_resume(Instant::now() + Duration::from_secs(60));
        assert!(!peers.due("m"), "the hint survives the wake");
        // An absurd hint is capped.
        peers.note_retry_hint("n", Duration::from_secs(86_400));
        let wait = peers.waiting("n").unwrap().0;
        assert!(wait <= MAX_RETRY_HINT && wait > Duration::from_secs(500), "{wait:?}");
    }

    #[test]
    fn absorbing_a_gap_moves_retention_clocks_but_not_schedules() {
        let timing = Timing::default();
        let peers = Peers::default();
        peers.fail("m", &timing, "refused".into());
        let retry_before = peers.soonest_retry().unwrap();
        {
            let mut inner = peers.lock();
            inner.probed.insert("node".into(), Instant::now() - Duration::from_secs(500));
            inner.pass_started = Some(Instant::now() - Duration::from_secs(500));
        }
        peers.absorb_gap(Duration::from_secs(400));
        let inner = peers.lock();
        assert!(inner.probed["node"].elapsed() < Duration::from_secs(150), "the probe answer is 100 s old in awake time");
        assert!(inner.pass_started.unwrap().elapsed() < Duration::from_secs(150));
        drop(inner);
        assert!(peers.soonest_retry().unwrap() <= retry_before, "a backoff schedule is not pushed out by a gap");
    }

    #[test]
    fn a_session_socket_that_never_answers_its_upgrade_is_given_up() {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap().block_on(async {
            let dir = crate::network::testutil::TempDir::new("hung-upgrade");
            let store = koko_store::Store::open_in_memory().unwrap();
            let tailscale = Arc::new(crate::network::tailscale::Fake::new(dir.path().join("no-tailnet.json")));
            let network = Network::new(dir.path(), &store, "00000000-0000-7000-8000-000000000001", tailscale, Timing::fast());
            // Accepts the connection and reads the upgrade request, then never answers.
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let holder = tokio::spawn(async move {
                let mut held = Vec::new();
                while let Ok((socket, _)) = listener.accept().await {
                    held.push(socket);
                }
            });
            let target =
                Target { machine_id: "m".into(), signing_key: String::new(), ts_ip: "127.0.0.1".parse().unwrap(), port, url: None };
            let started = Instant::now();
            let error = tokio::time::timeout(Duration::from_secs(10), connect_socket(&network, &target, "token"))
                .await
                .expect("the upgrade is bounded")
                .expect_err("nothing answered");
            assert!(error.contains("did not answer"), "{error}");
            assert!(started.elapsed() <= upgrade_timeout(&Timing::fast()) + Duration::from_secs(2));
            holder.abort();
        });
    }

    struct NoSink;

    #[async_trait::async_trait]
    impl FrameSink for NoSink {
        async fn send(&self, _frame: Value) -> bool {
            true
        }
    }

    struct HeldSink;

    #[async_trait::async_trait]
    impl FrameSink for HeldSink {
        async fn send(&self, _frame: Value) -> bool {
            std::future::pending().await
        }
    }

    #[tokio::test(start_paused = true)]
    async fn peer_call_deadline_includes_the_control_queue_wait() {
        let link = PeerLink::new("m".into(), Direction::Dialed, None, vec![], Arc::new(HeldSink));
        let call = link.call_raw(PeerOpsSync::NAME, Value::Null);
        let error = tokio::time::timeout(Duration::from_secs(61), call).await.unwrap().unwrap_err();
        assert!(error.message.contains("did not answer in time"));
        assert!(link.pending().is_empty());
    }

    struct ReplySink(mpsc::UnboundedSender<RpcResponse>);

    #[async_trait::async_trait]
    impl FrameSink for ReplySink {
        async fn send(&self, frame: Value) -> bool {
            self.0.send(serde_json::from_value(frame).unwrap()).is_ok()
        }
    }

    #[tokio::test]
    async fn ordinary_relay_close_stops_credit_waits_and_preserves_frames_to_drain() {
        use super::super::relay::{Chunk, WINDOW, handle_binary, handle_close};

        let link = PeerLink::new("m".into(), Direction::Dialed, None, vec![], Arc::new(NoSink));
        for reason in [None, Some("the relay was cancelled".into())] {
            let should_cancel = reason.is_some();
            let (stream, mut incoming) = link.relays.create(None, StreamKind::Relay, None).unwrap();
            assert!(stream.credit.take(WINDOW as usize, stream.send_cancel()).await);
            let outbound = stream.credit.take(1, stream.send_cancel());
            tokio::pin!(outbound);
            assert!(futures::poll!(&mut outbound).is_pending());
            handle_binary(&link, StreamKind::Relay, stream.id, false, b"last");
            handle_close(&link, PeerRelayCloseParams { stream_id: stream.id, reason }, StreamKind::Relay).unwrap();
            assert!(!outbound.await);
            assert_eq!(stream.cancel.is_cancelled(), should_cancel);
            if !should_cancel {
                assert!(matches!(incoming.try_recv(), Ok(Chunk::Binary(bytes)) if bytes == b"last"));
                assert!(matches!(incoming.try_recv(), Ok(Chunk::End)));
                link.relays.remove(stream.id);
            }
        }
    }

    #[tokio::test]
    async fn a_close_cancels_a_relay_open_waiting_for_an_inbound_permit() {
        use crate::network::harness::{Cluster, NodeSpec};

        let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
        let (a, b) = (cluster.start("a", false).await, cluster.start("b", false).await);
        cluster.form(&a, &[&b], koko_protocol::JoinVia::Auto).await;
        let (reply, mut answers) = mpsc::unbounded_channel();
        let link = PeerLink::new(a.id(), Direction::Dialed, None, vec![], Arc::new(ReplySink(reply)));
        let permits = link.inbound.acquire_many(MAX_INBOUND_REQUESTS as u32).await.unwrap();
        let open = serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": PeerRelayOpen::NAME, "params": {
            "stream_id": 2, "kind": "http", "path": "/health", "headers": []
        }});
        inbound(&b.state, &link, &open.to_string()).await;
        let close = serde_json::json!({"jsonrpc": "2.0", "method": PeerRelayClose::NAME, "params": {"stream_id": 2}});
        inbound(&b.state, &link, &close.to_string()).await;
        drop(permits);
        let reply = tokio::time::timeout(Duration::from_secs(3), answers.recv()).await.unwrap().unwrap();
        assert_eq!(reply.error.unwrap().code, codes::FORBIDDEN);
        assert_eq!(b.state.network.relays.open_streams(), 0);
    }

    // ADE-121: a member that stays connected is not "last seen" when its session opened.
    #[test]
    fn last_seen_moves_about_once_a_minute_while_a_link_is_up_and_never_without_one() {
        let peers = Peers::default();
        assert_eq!(peers.refresh_seen("m"), None, "no link, no sighting");
        let link = PeerLink::new("m".into(), Direction::Dialed, None, vec![], Arc::new(NoSink));
        peers.register(link.clone());
        let opened = peers.status("m").last_seen.unwrap();
        assert_eq!(peers.refresh_seen("m"), None, "seen moments ago");
        // The session has been up for a while.
        peers.lock().status.get_mut("m").unwrap().last_seen = Some(opened - chrono::Duration::minutes(5));
        let seen = peers.refresh_seen("m").expect("it moves");
        assert!(seen >= opened);
        assert_eq!(peers.status("m").last_seen, Some(seen));
        assert_eq!(peers.refresh_seen("m"), None, "not again within the minute");
        link.close();
        peers.lock().status.get_mut("m").unwrap().last_seen = Some(opened - chrono::Duration::minutes(5));
        assert_eq!(peers.refresh_seen("m"), None, "a closed link is no sighting");
    }

    #[test]
    fn backoff_doubles_from_two_seconds_to_five_minutes() {
        let timing = Timing::default();
        let waits: Vec<u64> = (1..=10).map(|failures| backoff(&timing, failures).as_secs()).collect();
        assert_eq!(waits, [2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
        assert_eq!(backoff(&timing, 0).as_secs(), 2);
        assert_eq!(backoff(&timing, u32::MAX).as_secs(), 300);
    }

    #[test]
    fn a_nudge_is_news_once_per_node_and_a_members_does_not_hide_a_new_machines() {
        let peers = Peers::default();
        let every = Duration::from_secs(10);
        assert!(peers.nudge_due("member:n1", every));
        assert!(!peers.nudge_due("member:n1", every), "the same node again within the wait");
        assert!(peers.nudge_due("n2", every), "another node is news");
        assert!(peers.nudge_due("n3", Duration::ZERO) && peers.nudge_due("n3", Duration::ZERO));
    }

    #[test]
    fn a_nudging_node_that_does_not_answer_is_probed_again_a_few_times() {
        let peers = Peers::default();
        let step = Duration::from_secs(2);
        assert_eq!(peers.retry_awaited("n1", step), None, "a node that never nudged is left to the tick");
        peers.expect_node("n1");
        assert_eq!(peers.retry_awaited("n1", step), Some(step));
        assert_eq!(peers.retry_awaited("n1", step), Some(step * 2));
        assert_eq!(peers.retry_awaited("n1", step), Some(step * 3));
        assert_eq!(peers.retry_awaited("n1", step), None, "then it waits for the tick");
        peers.expect_node("n2");
        peers.node_answered("n2");
        assert_eq!(peers.retry_awaited("n2", step), None);
    }

    #[test]
    fn a_widening_renews_a_session_once_for_the_same_capabilities() {
        let peers = Peers::default();
        assert!(!peers.widening_is_new("m", &[]));
        assert!(peers.widening_is_new("m", &[Scope::MachineFiles]));
        assert!(!peers.widening_is_new("m", &[Scope::MachineFiles]), "a dialer that does not ask for it is not redialed in a loop");
        assert!(peers.widening_is_new("m", &[Scope::MachineFiles, Scope::MachinePorts]));
        assert!(!peers.widening_is_new("m", &[]), "the grant caught up");
        assert!(peers.widening_is_new("m", &[Scope::MachineFiles]), "and a later widening is news again");
    }

    #[test]
    fn a_member_that_is_back_loses_the_wait_its_failed_attempts_earned() {
        let peers = Peers::default();
        let timing = crate::network::Timing::default();
        peers.fail("m", &timing, "refused".into());
        peers.fail("m", &timing, "refused".into());
        assert!(!peers.due("m") && peers.status("m").failures == 2);
        peers.reset_pair("m");
        assert!(peers.due("m") && peers.status("m").failures == 0);
    }

    #[test]
    fn waking_up_ends_every_wait_and_lets_this_machine_nudge_its_dialers_again() {
        let peers = Peers::default();
        let timing = crate::network::Timing::default();
        for _ in 0..8 {
            peers.fail("m", &timing, "refused".into());
        }
        peers.fail_slow("n", &timing, "asleep".into());
        assert!(!peers.due("m") && !peers.due("n"), "long waits were earned while it slept");
        assert!(peers.soonest_retry().unwrap() > Duration::from_secs(25));
        let address: IpAddr = "100.64.0.9".parse().unwrap();
        let first = peers.begin_nudge_out("d", address, Duration::from_secs(30)).expect("the first nudge is due");
        peers.end_nudge_out("d", first);
        assert!(peers.begin_nudge_out("d", address, Duration::from_secs(30)).is_none(), "not again within every");
        peers.after_resume(Instant::now() + Duration::from_secs(60));
        assert!(peers.due("m") && peers.in_resume_grace() && peers.due("n") && peers.status("m").failures == 0);
        let woken = peers.begin_nudge_out("d", address, Duration::from_secs(30)).expect("the member that dials this one hears at once");
        peers.end_nudge_out("d", woken);
    }

    #[test]
    fn a_nudge_single_flights_one_member_and_address_until_released_woken_or_moved() {
        let peers = Peers::default();
        let every = Duration::ZERO;
        let first_addr: IpAddr = "100.64.0.9".parse().unwrap();
        let moved_addr: IpAddr = "100.64.0.10".parse().unwrap();

        let first = peers.begin_nudge_out("m", first_addr, every).expect("first probe");
        assert!(peers.begin_nudge_out("m", first_addr, every).is_none(), "the same member and address are already being probed");
        assert_eq!(peers.suppressed_nudges(), 1);

        // A moved endpoint is a new target and is not blocked by the old address's probe.
        let moved = peers.begin_nudge_out("m", moved_addr, every).expect("a moved endpoint probes at once");
        assert_eq!(peers.suppressed_nudges(), 1, "a moved endpoint is not a suppressed attempt");

        // A wake clears the gate so the dialer hears at once; the pre-wake probe ending cannot
        // release the probe the wake started.
        peers.after_resume(Instant::now() + Duration::from_secs(60));
        let woken = peers.begin_nudge_out("m", moved_addr, every).expect("the wake probes again");
        peers.end_nudge_out("m", moved);
        assert!(peers.begin_nudge_out("m", moved_addr, every).is_none(), "the wake's probe still holds the address");
        assert_eq!(peers.suppressed_nudges(), 2);

        peers.end_nudge_out("m", first);
        peers.end_nudge_out("m", woken);
        let again = peers.begin_nudge_out("m", moved_addr, every).expect("a finished probe releases the address");
        peers.end_nudge_out("m", again);

        // A live link suppresses the nudge regardless.
        let link = PeerLink::new("m".into(), Direction::Dialed, None, vec![], Arc::new(NoSink));
        peers.register(link.clone());
        assert!(peers.begin_nudge_out("m", moved_addr, every).is_none());
        link.close();
    }

    #[test]
    fn a_queued_request_waits_no_longer_than_its_caller() {
        assert_eq!(queue_deadline(PeerPortsOpen::NAME), Duration::from_secs(15));
        assert_eq!(queue_deadline(PeerRelayOpen::NAME), Duration::from_secs(15));
        assert_eq!(queue_deadline(PeerPresenceMethod::NAME), Duration::from_secs(60));
    }

    #[test]
    fn a_signature_change_is_news_only_after_a_pass_saw_one() {
        let peers = Peers::default();
        assert!(!peers.signature_changed("true|a,b"), "no pass yet: the pass itself looks");
        peers.lock().signature = "true|a".into();
        assert!(!peers.signature_changed("true|a"));
        assert!(peers.signature_changed("true|a,b"));
        assert!(peers.any_unlinked(&["m".into()]));
        assert!(!peers.any_unlinked(&[]));
    }

    #[test]
    fn a_peers_ports_are_the_descriptors_or_the_default_range() {
        assert_eq!(candidate_ports(Some(4180)), vec![4180]);
        assert_eq!(candidate_ports(None), vec![4173, 4174, 4175, 4176, 4177, 4178, 4179]);
    }

    #[derive(Clone)]
    struct HeldProbe {
        hits: Arc<std::sync::atomic::AtomicUsize>,
        arrived: Arc<Notify>,
        release: Arc<tokio::sync::Semaphore>,
        keys: Arc<crate::network::keys::MachineKeys>,
    }

    impl HeldProbe {
        fn hits(&self) -> usize {
            self.hits.load(std::sync::atomic::Ordering::SeqCst)
        }

        async fn arrived(&self) {
            tokio::time::timeout(Duration::from_secs(5), self.arrived.notified()).await.expect("the probe reached the held endpoint");
        }
    }

    async fn held_probe_server(addr: SocketAddr) -> (HeldProbe, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
        let probe = HeldProbe {
            hits: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            arrived: Arc::new(Notify::new()),
            release: Arc::new(tokio::sync::Semaphore::new(0)),
            keys: Arc::new(crate::network::keys::MachineKeys::generate()),
        };
        let app = axum::Router::new().route(well_known::PATH, axum::routing::get(held_probe_answer)).with_state(probe.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (probe, server)
    }

    async fn held_probe_answer(
        axum::extract::State(probe): axum::extract::State<HeldProbe>,
        axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
        headers: axum::http::HeaderMap,
    ) -> axum::response::Response {
        use axum::response::IntoResponse;
        use base64::Engine as _;
        let hit = probe.hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        probe.arrived.notify_one();
        if let Ok(permit) = probe.release.acquire().await {
            permit.forget();
        }
        if hit == 1 {
            return (axum::http::StatusCode::NOT_FOUND, "not koko").into_response();
        }
        let nonce = query.get("nonce").map(String::as_str).unwrap_or_default();
        let host = headers.get(axum::http::header::HOST).and_then(|value| value.to_str().ok()).unwrap_or_default();
        let at = well_known::now_rfc3339();
        let signing_key = probe.keys.signing_public_b64();
        let proof =
            base64::engine::general_purpose::STANDARD.encode(probe.keys.sign(&well_known::proof_message(nonce, "probe-b", &at, host)));
        let answer = WellKnown {
            machine_id: "probe-b".into(),
            name: "b".into(),
            os: "test".into(),
            arch: "test".into(),
            version: "0".into(),
            network_protocol: koko_protocol::NETWORK_PROTOCOL,
            features: Vec::new(),
            signing_key,
            sealing_key: probe.keys.sealing_public_b64(),
            network_id: None,
            ts_name: None,
            port: None,
            at,
            proof,
        };
        axum::Json(answer).into_response()
    }

    fn probe_node_at(node_id: &str, ip: IpAddr) -> TsNode {
        TsNode {
            node_id: node_id.into(),
            host_name: node_id.into(),
            dns_name: format!("{node_id}.fake.ts.net"),
            ips: vec![ip],
            online: true,
            tags: Vec::new(),
            user_id: Some(1),
            shared_in: false,
        }
    }

    async fn wait_for_no_in_flight(peers: &Peers) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !peers.lock().nudged_in_flight.is_empty() {
            assert!(Instant::now() < deadline, "timed out waiting for in-flight probes to settle");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn nudges_to_one_member_address_do_not_overlap_a_delayed_probe() {
        use crate::network::harness::{Cluster, NodeSpec};
        let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b"), NodeSpec::owner("c")]) else { return };
        let cluster = cluster.timing(|timing| timing.tick_watching = Duration::ZERO);
        let a = cluster.start("a", false).await;
        let member = "m-remote";
        let b_node = probe_node_at("nb", cluster.fake("b").ip);
        let c_node = probe_node_at("nc", cluster.fake("c").ip);
        let (b_probe, b_server) = held_probe_server(SocketAddr::new(cluster.listen_ip("b"), *PORT_RANGE.start())).await;
        let (c_probe, c_server) = held_probe_server(SocketAddr::new(cluster.listen_ip("c"), *PORT_RANGE.start())).await;

        // Nudges arriving while the first probe is held share that probe.
        for _ in 0..8 {
            nudge_dialer(&a.state, member, &b_node);
        }
        b_probe.arrived().await;
        assert_eq!(b_probe.hits(), 1, "one delayed probe, not one per nudge");
        assert_eq!(a.state.network.peers.suppressed_nudges(), 7);
        for _ in 0..8 {
            nudge_dialer(&a.state, member, &b_node);
        }
        assert_eq!(a.state.network.peers.suppressed_nudges(), 15);
        assert_eq!(a.state.network.peers.lock().nudged_in_flight.len(), 1, "the held probe still owns the only flight");
        assert_eq!(b_probe.hits(), 1, "the blocked nudges started no second probe");

        // A moved endpoint is a different target and is probed at once.
        nudge_dialer(&a.state, member, &c_node);
        c_probe.arrived().await;
        assert_eq!(c_probe.hits(), 1);
        assert_eq!(b_probe.hits(), 1, "the old endpoint did not start another probe");
        assert_eq!(a.state.network.peers.suppressed_nudges(), 15, "a moved endpoint is not blocked by the old one");

        // A wake lets this machine nudge the dialer at once, even with a pre-wake probe held.
        a.state.network.peers.after_resume(Instant::now() + Duration::from_secs(60));
        nudge_dialer(&a.state, member, &b_node);
        b_probe.arrived().await;
        assert_eq!(b_probe.hits(), 2, "the wake's nudge reached the endpoint");
        assert_eq!(a.state.network.peers.suppressed_nudges(), 15, "the wake's nudge was not suppressed");

        // Let the held error and success answers through: every flight is released.
        b_probe.release.add_permits(2);
        c_probe.release.add_permits(1);
        wait_for_no_in_flight(&a.state.network.peers).await;

        // After a release, a later nudge probes again; shutdown cancels it and releases its flight.
        nudge_dialer(&a.state, member, &b_node);
        b_probe.arrived().await;
        assert_eq!(b_probe.hits(), 3);
        assert_eq!(a.state.network.peers.lock().nudged_in_flight.len(), 1, "the third probe is held until shutdown");
        a.state.shutdown.cancel();
        wait_for_no_in_flight(&a.state.network.peers).await;
        b_server.abort();
        c_server.abort();
    }
}
