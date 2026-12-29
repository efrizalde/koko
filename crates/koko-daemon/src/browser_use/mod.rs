//! Browser use: agents open pages, read them and act on them in a private browser Koko runs, and
//! the user watches, steps in or stops it.
//!
//! One pinned headless browser serves the daemon; each chat has its own private context in it, with
//! its own cookies, storage and network guard. The layers, from the wire up:
//!
//! - `cdp`: one DevTools connection. `engine`: the process, chats, tabs, and what the browser reports.
//! - `guard`: the proxy every request goes through; keeps pages away from metadata services, Koko and
//!   the local network.
//! - `page` and `page.js`: reading a page and sending it real input. `digest`: pages as short text.
//! - `secret`: passwords the user types for a page, and keeping them from the agent.
//! - `policy`: what a press may set off. `act`: the steps of an agent's call. `live`: the user's side.
//! - `keep`: the tabs that open again after a restart. Here: the tools, consent, the lifetime of each chat's browser.

mod act;
mod cdp;
mod digest;
mod engine;
mod guard;
mod keep;
mod leaks;
mod live;
#[cfg(test)]
mod live_tests;
mod page;
mod policy;
mod secret;
#[cfg(test)]
mod testing;
mod tools;
mod words;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail, ensure};
use futures::future::BoxFuture;
use koko_protocol::methods::BrowserTyping;
use koko_protocol::{BrowserUseSettings, PermissionMode, ThreadId, TurnId};
use serde_json::{Value, json};
use tokio::sync::watch;
use url::Url;

use crate::computer::{CALL_BUDGET, CONTENT_KEY, ConsentAnswer};
use crate::settings::SettingsStore;
use digest::{Refs, Snapshot};
use engine::{Chat, Engine, Site, SiteRules, Tab, locked};
use guard::Place;
pub(crate) use secret::{SecretAnswer, SecretAsk, SecretKind};

pub(crate) const TOOL_PREFIX: &str = "koko_browser_";
/// Consent is requested through a normal approval card with this tool name.
pub(crate) const APPROVAL_TOOL: &str = "koko_browser_use";
/// `@Browser` in a message: a Koko plugin mention, not a provider one.
pub(crate) const MENTION_PATH: &str = "koko://browser";
const MENTION_INSTRUCTION: &str = "[@Browser] For this request, use Koko's browser tools (koko_browser_*), not shell commands, a browser of your own or other browser skills. koko_browser_open {\"url\":\"localhost:3000\"} opens a page and lists its controls as @refs. koko_browser_act {\"steps\":[{\"type\":\"hi\",\"into\":\"@5\"},{\"press\":\"@3\"}]} runs steps and reports what changed. koko_browser_read reads text, the console and requests, koko_browser_screenshot shows the page. To sign in, {\"ask_password\":\"@6\",\"submit\":true} has the user type the password or code into Koko's private card. Only the user pays: hand over with koko_browser_open {\"hand_over\":\"what to do\"}.";
const MENTION_REMOTE_ONLY: &str = " Browser use is not set up on this machine, so pass machine (see koko_machines) to every koko_browser_* call to use the browser of a machine where it is.";
const MENTION_UNAVAILABLE: &str = "[@Browser] The user asked you to use a browser, but Koko's browser tools are not in this session. Do not substitute shell commands or other automation. Tell the user to turn on Koko Settings → Browser use (if you are a Pal, also Browser in your own settings), then send the request again.";

/// Chats with a live browser context at once. The one used longest ago is put away first.
const MAX_CHATS: usize = 6;
/// Chats whose tabs are remembered, live or put away.
const MAX_REMEMBERED: usize = 64;
const IDLE_CHAT: Duration = Duration::from_secs(10 * 60);
const TICK: Duration = Duration::from_secs(5);
/// Password steps of one call: a password and the code after it.
const MAX_PASSWORDS: usize = 3;
/// How long the card for a password stays open.
pub(crate) const PASSWORD_WAIT: Duration = Duration::from_secs(5 * 60);
/// How long an agent's call waits for the user to hand control back, or for the install.
const USER_WAIT: Duration = Duration::from_secs(45);

/// What the user is asked to approve.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum Ask {
    /// Open this site at all.
    Site,
    /// A press that sends, changes or deletes something on it.
    Act,
    /// Give it files from this machine.
    Upload,
    /// Do a step in the browser themselves.
    HandOver,
}

#[derive(Debug, Clone)]
pub(crate) struct ConsentRequest {
    pub ask: Ask,
    /// `example.com`, or `localhost` for this machine's own pages.
    pub site: String,
    /// The site is a device on the local network.
    pub on_network: bool,
    /// What the agent wants to do, e.g. `Press “Send”`.
    pub action: String,
    /// Tells this ask from others of the turn; a retry of the same call has the same one.
    pub key: String,
}

/// The orchestrator's approval card, seen from a tool call.
pub(crate) trait ConsentGate: Send + Sync {
    fn ask(&self, request: ConsentRequest) -> BoxFuture<'_, Result<ConsentAnswer>>;
    /// Show the private card for a password or code. Never answered automatically, in any permission mode.
    fn ask_secret(&self, request: SecretAsk) -> BoxFuture<'_, Result<SecretAnswer>>;
    /// The owning turn was interrupted or finished.
    fn cancelled(&self) -> BoxFuture<'_, bool>;
}

/// The thread's workspace, as far as pages may use it.
pub(crate) trait Workspace: Send + Sync {
    /// The address a workspace page opens at.
    fn page(&self, path: &str) -> Result<String>;
    /// A workspace file that may be given to a site.
    fn file(&self, path: &str) -> Result<PathBuf>;
}

pub(crate) struct CallContext<'a> {
    pub thread_id: ThreadId,
    pub permission_mode: PermissionMode,
    pub session_instance_id: uuid::Uuid,
    pub turn_id: TurnId,
    pub consent: &'a dyn ConsentGate,
    pub workspace: &'a dyn Workspace,
    /// Machines of the network where browser use is ready, for the answer when it is not set up here.
    pub ready_elsewhere: Vec<String>,
}

/// Loopback ports that belong to Koko, and the page server's path for workspace files.
#[derive(Debug, Clone, Default)]
pub(crate) struct OwnPorts {
    pub ports: Vec<u16>,
    pub files: Option<(u16, &'static str)>,
}

type OwnPortsNow = Arc<dyn Fn() -> OwnPorts + Send + Sync>;

/// How consent names this machine's own pages.
pub(crate) const LOCAL_SITE: &str = engine::THIS_COMPUTER;

#[derive(Clone)]
pub(crate) struct BrowserUse {
    inner: Arc<Inner>,
}

struct Inner {
    settings: SettingsStore,
    root: PathBuf,
    engine: tokio::sync::Mutex<Option<Arc<Engine>>>,
    slots: Mutex<HashMap<ThreadId, Arc<Slot>>>,
    own_ports: Mutex<Option<OwnPortsNow>>,
    ticking: AtomicBool,
    idle_chat: Duration,
    offer_sink: Mutex<Option<crate::computer::OfferSink>>,
    offered: Mutex<Option<bool>>,
    keep: keep::Keep,
}

/// A chat's browser across everything that can end it: idling, a crash, a new provider session.
struct Slot {
    /// One agent call at a time; a subagent's waits for its parent's.
    agent: tokio::sync::Mutex<Agent>,
    chat: Mutex<Option<Arc<Chat>>>,
    /// Held while the chat's browser is opened: an agent's call and the user can both want it.
    opening: tokio::sync::Mutex<()>,
    away: Mutex<Option<Away>>,
    /// What the user typed for its pages, to keep it from the agent.
    typed: secret::Typed,
    live: Mutex<Live>,
    /// Bumped by anything a live view shows.
    changed: watch::Sender<u64>,
    last_used: Mutex<Instant>,
}

/// What is kept of a browser that was closed to save memory. In memory only: cookies are sign-ins.
#[derive(Default)]
struct Away {
    cookies: Vec<Value>,
    urls: Vec<String>,
    front: usize,
    next_tab: u32,
    /// Closed for being idle, with its cookies. Otherwise the browser or Koko itself ended.
    idle: bool,
}

impl Away {
    fn of(chat: &Chat) -> Self {
        let all = chat.tabs();
        let tabs: Vec<_> = all.iter().filter(|tab| tab.state().url != "about:blank").collect();
        let front = chat.active().and_then(|active| tabs.iter().position(|tab| tab.id == active.id)).unwrap_or(0);
        Self {
            urls: tabs.iter().map(|tab| tab.state().url.clone()).collect(),
            front,
            next_tab: all.iter().map(|tab| tab.id).max().unwrap_or(0),
            ..Default::default()
        }
    }
}

/// The user's side of a chat's browser.
#[derive(Default)]
struct Live {
    user_drives: bool,
    /// Set by Stop, cleared by the user's next message.
    stopped: bool,
    /// The chat's browser was closed for good; what still holds this must not open it again.
    closed: bool,
    /// Counts Take, Stop and Close: a call that began before one ends at it.
    interrupts: u64,
    busy: bool,
    hand_over: Option<String>,
    action: Option<String>,
    point: Option<[f64; 2]>,
    typing: Option<BrowserTyping>,
    watched: Option<Instant>,
    /// Picture sizes the views watching now asked for, and when.
    edges: Vec<(u32, Instant)>,
    /// A mouse button the user holds down: where, and which.
    held_button: Option<(f64, f64, &'static str)>,
}

#[derive(Default)]
struct Agent {
    session_instance_id: Option<uuid::Uuid>,
    refs: Refs,
    /// The last read of each tab.
    seen: HashMap<u32, Snapshot>,
    /// How the last screenshot of each tab maps to its page.
    shots: HashMap<u32, act::Shot>,
    turn_grants: HashSet<(TurnId, Ask, String)>,
    session_grants: HashSet<(Ask, String)>,
    /// Asks about single steps that were answered: the next one is a question of its own.
    answered: usize,
    /// Console errors of each tab already reported.
    errors_told: HashMap<u32, usize>,
    /// The step the user is doing by hand, while they are.
    handed_over: Option<String>,
    /// Steps of the running call that finished, for a call that is cut short.
    progress: Vec<String>,
    /// The last results were not confirmed: the same step again and again gets an end.
    repeats: Vec<String>,
    /// What was read where, and what may not be carried on from there unasked.
    learned: leaks::Learned,
    /// Passwords and codes the user typed: where, how often in a row, and when last.
    typed: HashMap<(String, SecretKind, String), (u32, Instant)>,
}

impl Slot {
    fn new() -> Self {
        Self {
            agent: Default::default(),
            chat: Mutex::default(),
            opening: Default::default(),
            away: Mutex::default(),
            typed: Default::default(),
            live: Mutex::default(),
            changed: watch::Sender::new(1),
            last_used: Mutex::new(Instant::now()),
        }
    }

    fn touch(&self) {
        self.changed.send_modify(|count| *count += 1);
    }

    fn chat(&self) -> Option<Arc<Chat>> {
        locked(&self.chat).clone().filter(|chat| !chat.engine.is_closed())
    }

    fn watched(&self) -> bool {
        locked(&self.live).watched.is_some_and(|at| at.elapsed() < live::WATCH_WINDOW)
    }

    fn used(&self) {
        *locked(&self.last_used) = Instant::now();
    }

    /// Resolves once the user takes control or stops the agent.
    async fn interrupted(&self, since: u64) {
        let mut changes = self.changed.subscribe();
        while locked(&self.live).interrupts == since {
            if changes.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// Resolves once the user stops the agent or the browser closes, with what to tell the agent.
    async fn ended(&self) -> &'static str {
        let mut changes = self.changed.subscribe();
        loop {
            {
                let live = locked(&self.live);
                if live.closed {
                    return CLOSED;
                }
                if live.stopped {
                    return STOPPED;
                }
            }
            if changes.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// Show the agent's step in the live view.
    fn show(&self, action: String, point: Option<[f64; 2]>) {
        {
            let mut live = locked(&self.live);
            live.action = Some(action);
            live.point = point;
        }
        self.touch();
    }
}

/// Marks a call as running for the live view.
struct Busy(Arc<Slot>);

impl Busy {
    fn new(slot: &Arc<Slot>) -> Self {
        locked(&slot.live).busy = true;
        slot.touch();
        Self(slot.clone())
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        locked(&self.0.live).busy = false;
        self.0.used();
        self.0.touch();
    }
}

/// One agent call while it runs.
struct Run<'a> {
    browser: &'a BrowserUse,
    ctx: &'a CallContext<'a>,
    slot: Arc<Slot>,
    agent: &'a mut Agent,
    chat: Arc<Chat>,
    started: Instant,
}

const STOPPED: &str = "The user stopped browser use in this chat. Do not use the browser again until they ask for it; continue without it or ask how to proceed.";

const CLOSED: &str = "This chat's browser was closed, by the user or with the chat. Open a page again only if the task still needs one.";

impl BrowserUse {
    pub(crate) fn new(settings: SettingsStore, root: &Path) -> Self {
        Self::with_idle(settings, root, IDLE_CHAT)
    }

    fn with_idle(settings: SettingsStore, root: &Path, idle_chat: Duration) -> Self {
        let keep = keep::Keep::new(root);
        let slots = keep
            .all()
            .into_iter()
            .map(|(thread, tabs)| {
                let slot = Slot::new();
                *locked(&slot.away) = Some(Away { urls: tabs.urls, front: tabs.front, next_tab: tabs.next_tab, ..Default::default() });
                (thread, Arc::new(slot))
            })
            .collect();
        Self {
            inner: Arc::new(Inner {
                settings,
                root: root.to_owned(),
                engine: Default::default(),
                slots: Mutex::new(slots),
                own_ports: Mutex::default(),
                ticking: AtomicBool::new(false),
                idle_chat,
                offer_sink: Mutex::default(),
                offered: Mutex::default(),
                keep,
            }),
        }
    }

    fn settings(&self) -> BrowserUseSettings {
        self.inner.settings.get().browser_use
    }

    /// The daemon's own addresses, which pages may not reach except for workspace files.
    pub(crate) fn set_own_ports(&self, now: impl Fn() -> OwnPorts + Send + Sync + 'static) {
        *locked(&self.inner.own_ports) = Some(Arc::new(now));
    }

    fn own_ports(&self) -> OwnPorts {
        let now = locked(&self.inner.own_ports).clone();
        now.map(|now| now()).unwrap_or_default()
    }

    // ---- the mention ----

    /// The catalog entry that lets people write `@Browser` in the composer.
    pub(crate) fn mention_skill() -> koko_protocol::SkillInfo {
        koko_protocol::SkillInfo {
            name: "browser".into(),
            display_name: Some("Browser".into()),
            description: Some("Use a browser for this request".into()),
            path: MENTION_PATH.into(),
            scope: koko_protocol::SkillScope::Plugin,
            enabled: true,
            home: None,
            plugin: None,
        }
    }

    pub(crate) fn mentions(message: &koko_protocol::UserMessage) -> bool {
        message.parts.iter().any(is_mention)
    }

    /// The provider's copy of a message: `@Browser` becomes a short instruction for this turn, or says the tools are
    /// missing when the session has none.
    pub(crate) fn expand_mention(
        message: &koko_protocol::UserMessage,
        available: bool,
        remote_only: bool,
    ) -> Option<koko_protocol::UserMessage> {
        if !Self::mentions(message) {
            return None;
        }
        let text = match (available, remote_only) {
            (false, _) => MENTION_UNAVAILABLE.to_owned(),
            (true, true) => format!("{MENTION_INSTRUCTION}{MENTION_REMOTE_ONLY}"),
            (true, false) => MENTION_INSTRUCTION.to_owned(),
        };
        let parts = message
            .parts
            .iter()
            .map(|part| if is_mention(part) { koko_protocol::ContentPart::Text { text: text.clone() } } else { part.clone() })
            .collect();
        Some(koko_protocol::UserMessage { parts })
    }

    /// Start the browser while the model reads an `@Browser` request, so its first call does not pay for it.
    pub(crate) fn prewarm(&self) {
        let browser = self.clone();
        tokio::spawn(async move {
            if let Err(error) = browser.engine().await {
                tracing::debug!(target: "koko::browser", %error, "could not start the browser ahead of time");
            }
        });
    }

    // ---- offering ----

    /// Whether this machine's own tools could run now or in a moment: turned on, with the browser installed or on its way.
    pub(crate) fn locally_offerable(&self) -> bool {
        self.settings().enabled && crate::headless_browser::state(&self.inner.root).usable()
    }

    pub(crate) fn set_offer_sink(&self, sink: crate::computer::OfferSink) {
        *locked(&self.inner.offer_sink) = Some(sink);
        *locked(&self.inner.offered) = None;
        self.settings_changed();
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        // A Koko that was ended outright left its browser's folder behind.
        let browser = self.clone();
        tokio::spawn(async move {
            let engine = browser.inner.engine.lock().await;
            if engine.is_none() {
                engine::sweep(&browser.folder()).await;
            }
        });
        let weak = Arc::downgrade(&self.inner);
        let mut changes = self.inner.settings.subscribe();
        tokio::spawn(async move {
            loop {
                match changes.recv().await {
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
                let Some(inner) = weak.upgrade() else { return };
                BrowserUse { inner }.settings_changed();
            }
        });
    }

    /// Turning browser use on installs the browser; turning it off closes every chat's. Presence hears about either.
    fn settings_changed(&self) {
        let enabled = self.settings().enabled;
        if tokio::runtime::Handle::try_current().is_ok() {
            if enabled {
                crate::headless_browser::ensure(&self.inner.root);
            } else {
                let browser = self.clone();
                tokio::spawn(async move { browser.close_all().await });
            }
        }
        let offerable = self.locally_offerable();
        let sink = locked(&self.inner.offer_sink).clone();
        let mut last = locked(&self.inner.offered);
        if *last != Some(offerable)
            && let Some(sink) = sink
        {
            *last = Some(offerable);
            drop(last);
            sink(offerable);
        }
    }

    pub(crate) fn is_tool(name: &str) -> bool {
        name.starts_with(TOOL_PREFIX)
    }

    pub(crate) fn tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
        tools::definitions()
    }

    /// Why a local call cannot run, in words for the agent, with the machines where it can.
    fn unavailable(&self, ctx: &CallContext<'_>) -> Option<anyhow::Error> {
        let reason = if !self.settings().enabled {
            "Browser use is turned off in Koko Settings."
        } else if !crate::headless_browser::state(&self.inner.root).supported() {
            "Koko has no browser for this computer."
        } else {
            return None;
        };
        Some(match ctx.ready_elsewhere.as_slice() {
            [] => anyhow!("{reason}"),
            machines => anyhow!(
                "{reason} Pass machine: {} to use the browser there.",
                machines.iter().map(|name| format!("\"{name}\"")).collect::<Vec<_>>().join(" or ")
            ),
        })
    }

    // ---- the browser and its chats ----

    fn folder(&self) -> PathBuf {
        self.inner.root.join("cache/agent-browser")
    }

    async fn engine(&self) -> Result<Arc<Engine>> {
        let executable = crate::headless_browser::wait(&self.inner.root, USER_WAIT).await?;
        let mut slot = self.inner.engine.lock().await;
        if let Some(engine) = slot.as_ref().filter(|engine| !engine.is_closed()) {
            return Ok(engine.clone());
        }
        let started = Instant::now();
        let folder = self.folder();
        std::fs::create_dir_all(&folder)?;
        let engine = Engine::start(&executable, &folder).await?;
        tracing::info!(target: "koko::browser", elapsed_ms = started.elapsed().as_millis() as u64, "started the agent browser");
        *slot = Some(engine.clone());
        self.tick();
        Ok(engine)
    }

    /// How long a call may run when it is longer than an ordinary one: the user types a password meanwhile.
    pub(crate) fn call_budget(name: &str, arguments: &Value) -> Option<Duration> {
        if name != "koko_browser_act" {
            return None;
        }
        let asks = match arguments.get("steps") {
            Some(Value::Array(steps)) => steps.iter().filter(|step| step.get("ask_password").is_some()).count(),
            Some(step) => usize::from(step.get("ask_password").is_some()),
            None => usize::from(arguments.get("ask_password").is_some()),
        };
        (asks > 0).then(|| PASSWORD_WAIT * asks.min(MAX_PASSWORDS) as u32 + CALL_BUDGET + Duration::from_secs(10))
    }

    fn slot(&self, thread_id: ThreadId) -> Arc<Slot> {
        let mut slots = locked(&self.inner.slots);
        if let Some(slot) = slots.get(&thread_id) {
            return slot.clone();
        }
        if slots.len() >= MAX_REMEMBERED {
            // Only chats with nothing open are forgotten; the rest are few.
            let oldest =
                slots.iter().filter(|(_, slot)| slot.chat().is_none()).min_by_key(|(_, slot)| *locked(&slot.last_used)).map(|(id, _)| *id);
            if let Some(oldest) = oldest {
                slots.remove(&oldest);
            }
        }
        slots.entry(thread_id).or_insert_with(|| Arc::new(Slot::new())).clone()
    }

    fn known_slot(&self, thread_id: ThreadId) -> Option<Arc<Slot>> {
        locked(&self.inner.slots).get(&thread_id).cloned()
    }

    /// The chat's browser, opened when it has none. Returns what the agent should know about a browser that had to be
    /// opened again.
    async fn chat(&self, slot: &Arc<Slot>) -> Result<(Arc<Chat>, Option<String>)> {
        if let Some(chat) = slot.chat() {
            return Ok((chat, None));
        }
        let _opening = slot.opening.lock().await;
        // Someone else may have opened it meanwhile.
        if let Some(chat) = slot.chat() {
            return Ok((chat, None));
        }
        if let Some(lost) = locked(&slot.chat).take() {
            *locked(&slot.away) = Some(Away::of(&lost));
        }
        let engine = self.engine().await?;
        self.make_room(slot).await;
        let reach = Arc::new(Mutex::new(guard::Reach::default()));
        let next_tab = locked(&slot.away).as_ref().map_or(0, |away| away.next_tab);
        let chat = engine.chat(reach, slot.changed.clone(), next_tab).await?;
        let away = locked(&slot.away).take().unwrap_or_default();
        *locked(&slot.chat) = Some(chat.clone());
        self.apply_reach(&chat, false);
        let mut told = None;
        if !away.urls.is_empty() {
            // The pages were allowed when they were opened; the rules are set again before the agent acts.
            for site in away.urls.iter().filter_map(|url| Site::of(&Url::parse(url).ok()?)) {
                locked(&chat.reach).inside.insert(site.name.clone());
                chat.grant(&site);
            }
            if !away.cookies.is_empty()
                && let Err(error) = chat.set_cookies(&away.cookies).await
            {
                tracing::debug!(target: "koko::browser", %error, "could not put cookies back");
            }
            // Every tab is there before the wait for the one in front, so a call that ends early loses none.
            let mut front = None;
            for (index, url) in away.urls.iter().enumerate() {
                let Ok(tab) = chat.new_tab().await else { break };
                tab.state().url = url.clone();
                if index == away.front {
                    front = Some((tab, url));
                } else {
                    chat.engine.cdp.send(Some(&tab.session), "Page.navigate", json!({ "url": url }));
                }
            }
            if let Some((tab, url)) = front {
                chat.set_active(tab.id);
                let page = page::Page { tab: &tab, cdp: &chat.engine.cdp };
                let _ = page.call("Page.navigate", json!({ "url": url })).await;
                tab.until(Duration::from_secs(8), |state| state.epoch > 0 && !state.loading).await;
                // The browser tells the title a moment later.
                tab.until(Duration::from_millis(300), |state| !state.title.is_empty()).await;
            }
            told = Some(if away.idle {
                "The browser was closed while idle: its tabs were opened again, still signed in, but anything typed is gone.".into()
            } else {
                "The browser had to be restarted: its tabs were opened again, but sign-ins and anything typed are gone.".into()
            });
        }
        Ok((chat, told))
    }

    /// Put the chat used longest ago away when there are too many.
    async fn make_room(&self, keep: &Arc<Slot>) {
        loop {
            let open: Vec<Arc<Slot>> =
                locked(&self.inner.slots).values().filter(|slot| slot.chat().is_some() && !Arc::ptr_eq(slot, keep)).cloned().collect();
            if open.len() < MAX_CHATS {
                return;
            }
            let idle =
                open.iter().filter(|slot| !slot.watched() && slot.agent.try_lock().is_ok()).min_by_key(|slot| *locked(&slot.last_used));
            let Some(slot) = idle else { return };
            self.put_away(slot).await;
        }
    }

    /// Close a chat's browser and remember its tabs and sign-ins for when it is used again.
    async fn put_away(&self, slot: &Arc<Slot>) {
        let Some(chat) = slot.chat() else { return };
        let away = Away { cookies: chat.cookies().await, idle: true, ..Away::of(&chat) };
        *locked(&slot.chat) = None;
        *locked(&slot.away) = Some(away);
        chat.close().await;
        slot.touch();
    }

    /// Close a chat's browser for good: the user asked, or the chat was archived or deleted.
    pub(crate) async fn close(&self, thread_id: ThreadId) {
        let slot = locked(&self.inner.slots).remove(&thread_id);
        let Some(slot) = slot else { return };
        {
            let mut live = locked(&slot.live);
            live.interrupts += 1;
            live.user_drives = false;
            live.closed = true;
        }
        *locked(&slot.away) = None;
        slot.typed.clear();
        let chat = locked(&slot.chat).take();
        slot.touch();
        self.save_tabs();
        if let Some(chat) = chat {
            chat.close().await;
        }
    }

    /// Note which tabs are open, for after a restart. Workspace pages are left out: their addresses end with this process.
    fn save_tabs(&self) {
        let files = self.own_ports().files;
        let slots: Vec<(ThreadId, Arc<Slot>)> = locked(&self.inner.slots).iter().map(|(id, slot)| (*id, slot.clone())).collect();
        let now = slots
            .into_iter()
            .filter_map(|(thread, slot)| {
                let open = locked(&slot.chat).as_ref().map(|chat| Away::of(chat));
                let (urls, front, next_tab) = match open {
                    Some(open) => (open.urls, open.front, open.next_tab),
                    None => locked(&slot.away).as_ref().map(|away| (away.urls.clone(), away.front, away.next_tab))?,
                };
                let lasts = |url: &String| {
                    Url::parse(url)
                        .is_ok_and(|url| files.is_none_or(|(port, path)| url.port() != Some(port) || !url.path().starts_with(path)))
                };
                let lasts = |url: &String| lasts(url) && !slot.typed.holds(url);
                let front = urls.iter().take(front).filter(|url| lasts(url)).count();
                let urls: Vec<String> = urls.into_iter().filter(lasts).collect();
                (!urls.is_empty()).then_some((thread, keep::Tabs { front: front.min(urls.len().saturating_sub(1)), urls, next_tab }))
            })
            .collect();
        self.inner.keep.save(now);
    }

    async fn close_all(&self) {
        let threads: Vec<ThreadId> = locked(&self.inner.slots).keys().copied().collect();
        for thread in threads {
            self.close(thread).await;
        }
        self.shutdown().await;
    }

    /// Stop the browser as the daemon exits.
    pub(crate) async fn shutdown(&self) {
        self.save_tabs();
        let engine = self.inner.engine.lock().await.take();
        if let Some(engine) = engine {
            engine.stop().await;
        }
    }

    pub(crate) async fn status(&self) -> koko_protocol::methods::BrowserStatus {
        let install = crate::headless_browser::state(&self.inner.root);
        let enabled = self.settings().enabled;
        let open = locked(&self.inner.slots).values().filter(|slot| slot.chat().is_some()).count();
        install.status(enabled, open as u32)
    }

    /// Download the browser now, or try again after a failure.
    pub(crate) async fn install(&self) -> koko_protocol::methods::BrowserStatus {
        crate::headless_browser::ensure(&self.inner.root);
        self.status().await
    }

    /// While the browser runs: stop pictures nobody watches, take control back from a user who left, put idle chats
    /// away, and stop the browser once none is left.
    fn tick(&self) {
        if self.inner.ticking.swap(true, Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(TICK).await;
                let Some(inner) = weak.upgrade() else { return };
                let browser = BrowserUse { inner };
                let slots: Vec<Arc<Slot>> = locked(&browser.inner.slots).values().cloned().collect();
                let mut open = 0;
                for slot in slots {
                    let Some(chat) = slot.chat() else { continue };
                    if slot.watched() {
                        open += 1;
                        continue;
                    }
                    chat.cast(None);
                    let left = {
                        let live = locked(&slot.live);
                        live.user_drives && live.watched.is_none_or(|at| at.elapsed() > browser.inner.idle_chat)
                    };
                    if left {
                        // Leaving is not handing back: a Stop from before stays.
                        live::release(&slot, &chat, false);
                    }
                    let idle = locked(&slot.last_used).elapsed() > browser.inner.idle_chat && slot.agent.try_lock().is_ok();
                    if idle { browser.put_away(&slot).await } else { open += 1 }
                }
                browser.save_tabs();
                if open > 0 {
                    continue;
                }
                let mut engine = browser.inner.engine.lock().await;
                // A chat may have opened since the count.
                if locked(&browser.inner.slots).values().any(|slot| slot.chat().is_some()) {
                    continue;
                }
                let idle = engine
                    .as_ref()
                    .is_none_or(|engine| engine.is_closed() || engine.idle_for() > browser.inner.idle_chat.min(Duration::from_secs(60)));
                if !idle {
                    continue;
                }
                browser.inner.ticking.store(false, Ordering::Release);
                if let Some(engine) = engine.take() {
                    engine.stop().await;
                    tracing::debug!(target: "koko::browser", "stopped the idle agent browser");
                }
                return;
            }
        });
    }

    /// The network limits for this chat: the daemon's own ports, and the settings as they are now.
    fn apply_reach(&self, chat: &Chat, everything: bool) {
        let own = self.own_ports();
        let mut reach = locked(&chat.reach);
        reach.own_ports.extend(own.ports);
        reach.files = own.files;
        reach.everything = everything;
        reach.blocked = self.settings().blocked_sites;
    }

    // ---- tool calls ----

    /// The user sent a message: a Stop from before it no longer holds.
    pub(crate) fn user_spoke(&self, thread_id: ThreadId) {
        if let Some(slot) = self.known_slot(thread_id) {
            let was = std::mem::take(&mut locked(&slot.live).stopped);
            if was {
                slot.touch();
            }
        }
    }

    pub(crate) async fn execute(&self, ctx: CallContext<'_>, name: &str, arguments: Value) -> Result<Value> {
        if let Some(error) = self.unavailable(&ctx) {
            return Err(error);
        }
        let started = Instant::now();
        let slot = self.slot(ctx.thread_id);
        slot.used();
        let mut agent = tokio::time::timeout(USER_WAIT, slot.agent.lock())
            .await
            .map_err(|_| anyhow!("Another call is still using this chat's browser. Try again when it is done."))?;
        ensure!(!locked(&slot.live).closed, "{CLOSED}");
        if agent.session_instance_id != Some(ctx.session_instance_id) {
            // A new provider session starts with no references or grants. The pages stay.
            *agent = Agent { session_instance_id: Some(ctx.session_instance_id), ..Default::default() };
        }
        agent.turn_grants.retain(|(turn, _, _)| *turn == ctx.turn_id);
        agent.progress.clear();
        let handing_over = name == "koko_browser_open" && arguments.get("hand_over").is_some();
        if !handing_over {
            self.wait_for_control(&slot, started).await?;
        } else {
            ensure!(!locked(&slot.live).stopped, "{STOPPED}");
        }
        let since = locked(&slot.live).interrupts;
        let _busy = (!handing_over).then(|| Busy::new(&slot));
        let result = {
            let work = async {
                let (chat, told) = self.chat(&slot).await?;
                let mut run = Run { browser: self, ctx: &ctx, slot: slot.clone(), agent: &mut agent, chat, started };
                run.refresh_rules();
                let mut output = run.dispatch(name, arguments).await?;
                if let Some(told) = told {
                    output.blocks.insert(0, json!({ "type": "text", "text": told }));
                }
                Ok(output)
            };
            if handing_over {
                work.await
            } else {
                tokio::select! {
                    biased;
                    () = slot.interrupted(since) => Err(anyhow!("interrupted")),
                    done = work => done,
                }
            }
        };
        // Whatever a page or the browser repeats, the agent does not get to read what the user typed.
        let result = match result {
            Ok(mut output) => {
                output.hide(&slot.typed);
                Ok(output)
            }
            Err(error) => Err(match slot.typed.hide(&error.to_string()) {
                std::borrow::Cow::Borrowed(_) => error,
                std::borrow::Cow::Owned(hidden) => anyhow!(hidden),
            }),
        };
        for line in &mut agent.progress {
            *line = slot.typed.hide(line).into_owned();
        }
        if locked(&slot.live).interrupts != since && !handing_over {
            let done = if agent.progress.is_empty() { String::new() } else { format!(" Before that:\n{}", agent.progress.join("\n")) };
            let (stopped, closed) = {
                let live = locked(&slot.live);
                (live.stopped, live.closed)
            };
            // What the user does meanwhile is not a change the agent made.
            agent.seen.clear();
            bail!(
                "{}{done}",
                if closed {
                    CLOSED
                } else if stopped {
                    STOPPED
                } else {
                    "The user took control of the browser, so this call ended early. Call koko_browser_read to go on once they hand it back."
                }
            );
        }
        result.map(tools::Output::into_value)
    }

    /// Agents wait while the user drives, and stay out after Stop.
    async fn wait_for_control(&self, slot: &Arc<Slot>, started: Instant) -> Result<()> {
        let mut changes = slot.changed.subscribe();
        loop {
            {
                let live = locked(&slot.live);
                ensure!(!live.stopped, "{STOPPED}");
                if !live.user_drives {
                    return Ok(());
                }
            }
            let left = USER_WAIT.saturating_sub(started.elapsed());
            if left.is_zero() || tokio::time::timeout(left, changes.changed()).await.is_err() {
                bail!(
                    "The user has control of the browser. Wait for them: make this call again, or continue with something else and tell them you are waiting."
                );
            }
        }
    }
}

impl Run<'_> {
    fn time_left(&self) -> Duration {
        (CALL_BUDGET - Duration::from_secs(5)).saturating_sub(self.started.elapsed())
    }

    fn page<'t>(&'t self, tab: &'t Tab) -> page::Page<'t> {
        page::Page { tab, cdp: &self.chat.engine.cdp }
    }

    /// The rules for this call: the permission mode, the settings and what was granted.
    fn refresh_rules(&self) {
        let mode = self.ctx.permission_mode;
        let settings = self.browser.settings();
        let full = mode == PermissionMode::FullAccess;
        let mut granted: HashSet<String> =
            self.agent.session_grants.iter().filter(|(ask, _)| *ask == Ask::Site).map(|(_, site)| site.clone()).collect();
        granted.extend(self.agent.turn_grants.iter().filter(|(_, ask, _)| *ask == Ask::Site).map(|(_, _, site)| site.clone()));
        self.browser.apply_reach(&self.chat, full);
        {
            let mut reach = locked(&self.chat.reach);
            reach.inside = granted.iter().cloned().chain(settings.allowed_sites.iter().map(|entry| guard::site_name(entry))).collect();
        }
        let own = self.browser.own_ports();
        self.chat.set_rules(SiteRules {
            ask_sites: matches!(mode, PermissionMode::Supervised | PermissionMode::AcceptEdits),
            ask_private: !full,
            files: own.files,
            own_ports: own.ports.into_iter().collect(),
            granted,
            always: settings.allowed_sites,
            blocked: settings.blocked_sites,
        });
    }

    fn granted(&self, ask: &Ask, site: &str) -> bool {
        self.agent.session_grants.contains(&(ask.clone(), site.to_owned()))
            || self.agent.turn_grants.contains(&(self.ctx.turn_id, ask.clone(), site.to_owned()))
    }

    /// Ask the user unless they already said yes to this. Never called for what the mode allows by itself.
    async fn permit(&mut self, ask: Ask, site: &Site, action: String) -> Result<()> {
        if self.granted(&ask, &site.name) {
            return Ok(());
        }
        // A site is asked about once a turn; a step that leaves a mark, each time.
        let single = matches!(ask, Ask::Act | Ask::Upload | Ask::HandOver);
        let key = if single { format!("{ask:?}:{}:{action}:{}", site.name, self.agent.answered) } else { format!("{ask:?}:{}", site.name) };
        let request = ConsentRequest {
            ask: ask.clone(),
            site: site.name.clone(),
            on_network: site.place == Place::Private,
            action: action.clone(),
            key,
        };
        let answer = self.ctx.consent.ask(request).await?;
        if single && answer != ConsentAnswer::Pending {
            self.agent.answered += 1;
        }
        let name = if site.is_local() { "this computer's pages" } else { &site.name };
        let what = match ask {
            Ask::Site => format!("open {name}"),
            Ask::Act => format!("{} on {name}", lower_first(&action)),
            Ask::Upload => format!("give files to {name}"),
            Ask::HandOver => "take over".into(),
        };
        match answer {
            ConsentAnswer::Turn if single => {}
            ConsentAnswer::Turn => {
                self.agent.turn_grants.insert((self.ctx.turn_id, ask.clone(), site.name.clone()));
            }
            ConsentAnswer::Session => {
                self.agent.session_grants.insert((ask.clone(), site.name.clone()));
            }
            ConsentAnswer::Always => {
                self.agent.session_grants.insert((ask.clone(), site.name.clone()));
                if ask == Ask::Site {
                    self.browser.inner.settings.update(|current| {
                        if current.browser_use.allowed_sites.iter().any(|entry| guard::entry_covers(entry, &site.name, false)) {
                            return None;
                        }
                        let mut next = current.clone();
                        next.browser_use.allowed_sites.push(site.name.clone());
                        next.browser_use.allowed_sites.sort();
                        Some((next, ()))
                    })?;
                }
            }
            ConsentAnswer::Denied(reason) => bail!(
                "The user declined to {what}{}. Do not retry; continue without it or ask the user how to proceed.",
                reason.map(|reason| format!(" ({reason})")).unwrap_or_default()
            ),
            ConsentAnswer::Ended(message) => bail!("{message} Continue without it or ask the user how to proceed."),
            ConsentAnswer::Pending => bail!(
                "Waiting for the user to allow this: {what}. The approval is still open; make this call again with the same arguments after they answer."
            ),
        }
        if ask == Ask::Site {
            self.chat.grant(site);
        }
        Ok(())
    }

    /// The user said yes to this site for more than one step, so it may be told things too.
    fn trusts(&self, site: &Site) -> bool {
        self.ctx.permission_mode == PermissionMode::FullAccess || self.chat.allows(site)
    }

    /// An address the agent made up can carry what it read elsewhere: the user sees it first.
    async fn permit_address(&mut self, url: &Url) -> Result<()> {
        let Some(site) = Site::of(url).filter(|site| !site.is_local() && !self.trusts(site)) else { return Ok(()) };
        let Some(carried) = self.agent.learned.in_address(&site.name, url) else { return Ok(()) };
        self.permit(Ask::Act, &site, format!("Open an address that carries “{}”", engine::clip(&carried, 120))).await?;
        self.agent.learned.trust(&site.name);
        Ok(())
    }

    /// Whether an address may be opened, asking when the rules say so.
    async fn permit_url(&mut self, url: &Url) -> Result<()> {
        match self.chat.verdict(url) {
            engine::Verdict::Open => {}
            engine::Verdict::Ask(site) => self.permit(Ask::Site, &site, format!("Open {}", engine::clip(url.as_str(), 160))).await?,
            engine::Verdict::Refuse(reason) => bail!("{reason}."),
        }
        let site = Site::of(url);
        if site.as_ref().is_some_and(Site::is_local) {
            self.chat.local_opened.store(true, Ordering::Release);
        }
        *locked(&self.chat.opening) = site;
        Ok(())
    }
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map(|first| first.to_lowercase().chain(chars).collect()).unwrap_or_default()
}

fn is_mention(part: &koko_protocol::ContentPart) -> bool {
    matches!(part, koko_protocol::ContentPart::Mention { path, .. } if path == MENTION_PATH)
}
