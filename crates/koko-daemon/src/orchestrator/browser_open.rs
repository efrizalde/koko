//! The page rows behind `koko open-url` (see `crate::browser_open`): a page a command in the
//! session asked to open waits in the thread until someone opens it on their computer or dismisses
//! it. Rows are append-only events (`BrowserOpenRequested`, `BrowserOpenResolved`), so they outlive
//! the turn, a reload and a daemon restart. Nothing here opens a page: the client the user pressed
//! **Open** on does that with its own browser.
//!
//! A page whose OAuth `redirect_uri` comes back to a loopback port on this machine carries
//! `callback`. A client on another computer then asks its own daemon to catch that redirect there
//! (`browser.handoff`, `crate::login_handoff::Source::Browser`) before it opens the page, and that
//! daemon hands it back with `peer.browser.callback`; nothing listens for a row nobody opened.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use anyhow::{Result, anyhow, bail, ensure};
use chrono::Utc;
use koko_protocol::methods::{PeerLoginCallbackResult, PeerLoginPeek};
use koko_protocol::*;
use uuid::Uuid;

use super::Orchestrator;

/// The most pages a thread may have waiting at once; more are dropped until some are answered.
pub(crate) const MAX_PENDING_PER_THREAD: usize = 5;
/// How long after it was opened a page's loopback redirect is still taken.
const CALLBACK_FOR: chrono::Duration = chrono::Duration::minutes(10);

/// What `koko open-url` hears back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BrowserOpenReply {
    /// The page is waiting in the thread.
    Shown,
    /// The same page is already waiting.
    Duplicate,
    /// Too many pages are waiting.
    Limited,
    Refused(String),
}

impl BrowserOpenReply {
    pub(crate) fn to_json(&self) -> serde_json::Value {
        let (status, message) = match self {
            Self::Shown => ("shown", "The page is waiting in Koko for the user to open it."),
            Self::Duplicate => ("duplicate", "The same page is already waiting in Koko."),
            Self::Limited => ("limited", "Five pages are already waiting in Koko, so this one was dropped."),
            Self::Refused(message) => ("refused", message.as_str()),
        };
        serde_json::json!({ "status": status, "message": message })
    }
}

/// The pages waiting in each thread (id and address), filled from the thread's events the first time.
type Pending = HashMap<ThreadId, Vec<(Uuid, String)>>;

fn pending() -> &'static Mutex<Pending> {
    static PENDING: OnceLock<Mutex<Pending>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, Pending> {
    pending().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Orchestrator {
    /// Every page row of a thread, with how it ended.
    pub(crate) fn browser_rows(&self, thread_id: ThreadId) -> Result<Vec<(BrowserOpenRequest, Option<BrowserOpenResolution>)>> {
        let mut rows: Vec<(BrowserOpenRequest, Option<BrowserOpenResolution>)> = Vec::new();
        for event in self.inner.store.events_for_thread(thread_id)? {
            match event.payload {
                EventPayload::BrowserOpenRequested { request } => rows.push((request, None)),
                EventPayload::BrowserOpenResolved { request_id, resolution } => {
                    if let Some((_, slot)) = rows.iter_mut().find(|(request, _)| request.id == request_id) {
                        slot.get_or_insert(resolution);
                    }
                }
                _ => {}
            }
        }
        Ok(rows)
    }

    fn browser_row(&self, thread_id: ThreadId, request_id: Uuid) -> Result<(BrowserOpenRequest, Option<BrowserOpenResolution>)> {
        self.browser_rows(thread_id)?
            .into_iter()
            .find(|(request, _)| request.id == request_id)
            .ok_or_else(|| anyhow!("This page isn't in the chat anymore."))
    }

    /// `koko open-url` in this session asked to open `url`. Raises the row and returns at once.
    pub(crate) async fn request_browser_open(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        url: String,
        opener: Option<String>,
    ) -> BrowserOpenReply {
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        let Some(live) = live.filter(|live| live.session_instance_id == session_instance_id) else {
            return BrowserOpenReply::Refused("This agent session has ended. Open the page yourself.".into());
        };
        let Some((url, host)) = crate::browser_open::page(&url) else {
            return BrowserOpenReply::Refused("Koko only shows http and https pages. Open this one yourself.".into());
        };
        let source = self.consultation_source(thread_id);
        let thread_id = source.map_or(thread_id, |s| s.thread_id);
        match self.inner.store.thread_get(thread_id) {
            Ok(Some(thread)) if thread.status != ThreadStatus::Archived => {}
            _ => return BrowserOpenReply::Refused("This chat no longer exists.".into()),
        }
        // Seeded once from the thread's events, so a restart keeps the limit and the duplicates.
        let seeded = lock().contains_key(&thread_id);
        if !seeded {
            let Ok(rows) = self.browser_rows(thread_id) else {
                return BrowserOpenReply::Refused("Koko could not show the page. Open it yourself.".into());
            };
            let waiting = rows.into_iter().filter(|(_, resolution)| resolution.is_none()).map(|(request, _)| (request.id, request.url));
            lock().entry(thread_id).or_insert_with(|| waiting.collect());
        }
        let id = Uuid::now_v7();
        {
            let mut map = lock();
            let waiting = map.entry(thread_id).or_default();
            if waiting.iter().any(|(_, existing)| *existing == url) {
                return BrowserOpenReply::Duplicate;
            }
            if waiting.len() >= MAX_PENDING_PER_THREAD {
                return BrowserOpenReply::Limited;
            }
            waiting.push((id, url.clone()));
        }
        let (machine_id, machine_name) = match self.remote_hub() {
            Some(hub) => (Some(hub.self_id()), Some(hub.self_name()).filter(|name| !name.trim().is_empty())),
            None => (None, None),
        };
        let callback = crate::login_handoff::loopback_callback(&url).map(|(handoff, _)| handoff);
        let opener =
            opener.map(|name| name.chars().filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c)).take(32).collect::<String>());
        let request =
            BrowserOpenRequest { id, url, host, machine_id, machine_name, opener: opener.filter(|name| !name.is_empty()), callback };
        let turn_id = live.turn.lock().await.as_ref().filter(|turn| !turn.completed && turn.internal.is_none()).map(|turn| turn.id);
        let turn_id = source.map(|s| s.message_id).or(turn_id);
        // Same serialized check as assistant text: a page request still in
        // flight when its turn was rewound must not return after it (#556).
        let _gate = self.inner.rewind_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.turn_was_removed(thread_id, turn_id) {
            lock().entry(thread_id).or_default().retain(|(pending, _)| *pending != id);
            return BrowserOpenReply::Refused("This agent session has ended. Open the page yourself.".into());
        }
        if self.emit(thread_id, turn_id, EventPayload::BrowserOpenRequested { request }).is_err() {
            lock().entry(thread_id).or_default().retain(|(pending, _)| *pending != id);
            return BrowserOpenReply::Refused("Koko could not show the page. Open it yourself.".into());
        }
        BrowserOpenReply::Shown
    }

    /// `threads.browser.resolve`: the user opened the page on a client, or dismissed it.
    pub(crate) fn resolve_browser_open(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        outcome: BrowserOpenOutcome,
        opened_on: Option<String>,
    ) -> Result<()> {
        let (_, resolution) = self.browser_row(thread_id, request_id)?;
        if let Some(resolution) = resolution {
            // A second client pressing the same button is not an error.
            ensure!(
                resolution.outcome == outcome,
                match resolution.outcome {
                    BrowserOpenOutcome::Opened => "This page was already opened.",
                    BrowserOpenOutcome::Dismissed => "This page was dismissed. Ask the agent to open it again.",
                }
            );
            return Ok(());
        }
        let opened_on = opened_on.map(|name| name.trim().chars().take(64).collect::<String>()).filter(|name| !name.is_empty());
        let resolution = BrowserOpenResolution { outcome, opened_on, at: Utc::now() };
        self.emit(thread_id, None, EventPayload::BrowserOpenResolved { request_id, resolution })?;
        if let Some(waiting) = lock().get_mut(&thread_id) {
            waiting.retain(|(pending, _)| *pending != request_id);
        }
        Ok(())
    }

    /// `peer.browser.peek`: the page and loopback redirect of a row the user is opening, or opened in the
    /// last 10 minutes, on another computer.
    pub(crate) fn browser_peek(&self, thread_id: ThreadId, request_id: Uuid) -> Result<PeerLoginPeek> {
        let (request, resolution) = self.browser_row(thread_id, request_id)?;
        let expires_at = match resolution {
            None => Utc::now() + CALLBACK_FOR,
            Some(BrowserOpenResolution { outcome: BrowserOpenOutcome::Opened, at, .. }) if at + CALLBACK_FOR > Utc::now() => {
                at + CALLBACK_FOR
            }
            Some(BrowserOpenResolution { outcome: BrowserOpenOutcome::Dismissed, .. }) => bail!("This page was dismissed."),
            Some(_) => bail!("This page stopped waiting for the browser. Ask the agent to open it again."),
        };
        let (handoff, state) =
            crate::login_handoff::loopback_callback(&request.url).ok_or_else(|| anyhow!("This page doesn't come back to its machine."))?;
        Ok(PeerLoginPeek { url: request.url, handoff, state: state.unwrap_or_default(), expires_at })
    }

    /// `peer.browser.callback`: replay the browser's redirect to the program waiting on this machine.
    pub(crate) async fn browser_callback(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        path_and_query: &str,
    ) -> Result<PeerLoginCallbackResult> {
        let peek = self.browser_peek(thread_id, request_id)?;
        crate::login_handoff::check_redirect(&peek.handoff, &peek.state, path_and_query)?;
        crate::login_handoff::replay(peek.handoff.port, path_and_query).await
    }

    /// `threads.browser.callback`: the address the page ended on, pasted by the user.
    pub(crate) async fn browser_pasted_callback(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        address: &str,
    ) -> Result<PeerLoginCallbackResult> {
        let peek = self.browser_peek(thread_id, request_id)?;
        let path_and_query = crate::login_handoff::pasted_redirect(&peek.handoff, &peek.state, address)?;
        crate::login_handoff::replay(peek.handoff.port, &path_and_query).await
    }
}
