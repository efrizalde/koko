//! The agent browser itself: one headless browser process for the daemon, a private context
//! (cookies, storage, cache, proxy) per chat, and the tabs in it.
//!
//! Everything the browser reports arrives on one event loop ([`Engine::handle`]), which only
//! updates state and answers paused requests; it never waits on the browser. Tool calls and the
//! live view read that state and send commands.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use koko_protocol::process::NoWindow;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};
use url::Url;

use super::cdp::{Cdp, Event};
use super::guard::{Guard, Place, SharedReach, entry_covers, place_of_host, site_name};

/// Tabs one chat may hold; a page that keeps opening windows is cut off here.
pub(super) const MAX_TABS: usize = 10;
const MAX_CONSOLE: usize = 200;
const MAX_REQUESTS: usize = 200;
const MAX_NOTES: usize = 40;
const MAX_FRAMES: usize = 64;
const START_TIMEOUT: Duration = Duration::from_secs(20);
/// The isolated world `page.js` runs in.
const WORLD: &str = "koko";
const PAGE_SCRIPT: &str = include_str!("page.js");

pub(super) fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

pub(super) fn clip(text: &str, max: usize) -> String {
    let one = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if koko_store::text::exceeds_graphemes(&one, max) { format!("{}…", koko_store::text::grapheme_prefix(&one, max - 1)) } else { one }
}

// ---- what a chat may open ----

/// The site a page belongs to, as consent names it. Every port and spelling of this computer is one site.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Site {
    pub name: String,
    pub place: Place,
}

pub(super) const THIS_COMPUTER: &str = "localhost";

impl Site {
    pub(super) fn of(url: &Url) -> Option<Self> {
        let host = url.host_str()?;
        let place = place_of_host(host);
        Some(Self { name: if place == Place::Local { THIS_COMPUTER.into() } else { site_name(host) }, place })
    }

    pub(super) fn is_local(&self) -> bool {
        self.place == Place::Local
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Verdict {
    Open,
    Ask(Site),
    Refuse(String),
}

/// Which sites this chat's tabs may open, refreshed at every tool call.
#[derive(Debug, Clone, Default)]
pub(super) struct SiteRules {
    /// The permission mode asks before a public site or this computer's pages.
    pub ask_sites: bool,
    /// It asks before a device on the local network.
    pub ask_private: bool,
    /// Koko's page server for workspace files, which needs no one's word: its port and path.
    pub files: Option<(u16, &'static str)>,
    /// Allowed for this turn or this chat.
    pub granted: HashSet<String>,
    /// "Always allow", from settings.
    pub always: Vec<String>,
    pub blocked: Vec<String>,
    /// Koko's own ports, which are not pages.
    pub own_ports: HashSet<u16>,
}

impl SiteRules {
    pub(super) fn allows(&self, site: &Site) -> bool {
        self.granted.contains(&site.name) || self.always.iter().any(|entry| entry_covers(entry, &site.name, false))
    }

    pub(super) fn verdict(&self, url: &Url) -> Verdict {
        if !matches!(url.scheme(), "http" | "https") {
            return if url.as_str() == "about:blank" || url.as_str() == "about:srcdoc" {
                Verdict::Open
            } else {
                Verdict::Refuse(format!("{}: addresses do not open here", url.scheme()))
            };
        }
        let Some(site) = Site::of(url) else { return Verdict::Refuse("The address has no host".into()) };
        if site.is_local() && self.files.is_some_and(|(port, path)| url.port() == Some(port) && url.path().starts_with(path)) {
            return Verdict::Open;
        }
        let host = url.host_str().unwrap_or_default();
        if self.blocked.iter().any(|entry| entry_covers(entry, host, true) || entry_covers(entry, &site.name, true)) {
            return Verdict::Refuse(format!("{} is on the blocked sites list in Koko Settings", site.name));
        }
        if site.place == Place::Never {
            return Verdict::Refuse(format!("{host} is a reserved or metadata address, which pages may never reach"));
        }
        let port = url.port_or_known_default().unwrap_or(0);
        if site.place != Place::Public && (self.own_ports.contains(&port) || crate::previews::is_restricted_service_port(port)) {
            return Verdict::Refuse(format!("port {port} on {} belongs to a service that is not a web app", site.name));
        }
        let asks = if site.place == Place::Private { self.ask_private } else { self.ask_sites };
        if asks && !self.allows(&site) { Verdict::Ask(site) } else { Verdict::Open }
    }
}

// ---- tabs ----

#[derive(Debug, Clone)]
pub(super) struct Frame {
    /// The session that answers for this frame: a cross-site frame has its own.
    pub session: String,
    pub parent: Option<String>,
    /// `page.js`'s world in the frame's current document.
    pub world: Option<i64>,
    /// The element that holds the frame, as its parent's world numbers it, and that world.
    pub owner: Option<(i64, u64)>,
    pub url: String,
}

#[derive(Debug, Clone)]
pub(super) struct ConsoleLine {
    pub level: &'static str,
    pub text: String,
    pub place: Option<String>,
    pub at: Instant,
}

#[derive(Debug, Clone)]
pub(super) struct Request {
    pub method: String,
    pub url: String,
    pub kind: String,
    pub status: Option<u64>,
    pub failure: Option<String>,
    pub bytes: u64,
    pub started: Instant,
    pub took: Option<Duration>,
}

#[derive(Debug, Clone)]
pub(super) struct Dialog {
    pub kind: String,
    pub message: String,
    pub session: String,
}

/// A document request waiting for the user to allow its site.
#[derive(Debug, Clone)]
pub(super) struct Held {
    pub request: String,
    pub session: String,
    pub url: String,
    pub site: Site,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Device {
    pub width: u32,
    pub height: u32,
    pub mobile: bool,
    pub dark: bool,
}

impl Default for Device {
    fn default() -> Self {
        Self { width: 1280, height: 800, mobile: false, dark: false }
    }
}

#[derive(Default)]
pub(super) struct TabState {
    pub url: String,
    pub title: String,
    /// Whether there is a page to go back to, and forward to.
    pub history: (bool, bool),
    pub loading: bool,
    /// Counts main-frame documents; a snapshot belongs to one of them.
    pub epoch: u64,
    /// The last navigation's failure, shown until the next one.
    pub failed: Option<String>,
    pub frames: BTreeMap<String, Frame>,
    pub console: VecDeque<ConsoleLine>,
    /// Errors ever logged, the ones no longer kept included.
    pub errors: usize,
    pub requests: VecDeque<(String, Request)>,
    pub dialog: Option<Dialog>,
    pub held: Option<Held>,
    /// What the page put on a drag that is under way.
    pub drag: Option<Value>,
    /// A file box the page opened a chooser for.
    pub chooser: Option<i64>,
    /// What happened since the agent last looked, in words.
    pub notes: Vec<String>,
    pub crashed: bool,
    pub closed: bool,
    pub device: Device,
    /// Where the document came from: one from further out may not reach further in.
    from: Place,
}

pub(super) struct Tab {
    pub id: u32,
    pub target: String,
    pub session: String,
    pub opener: Option<u32>,
    state: Mutex<TabState>,
    changed: watch::Sender<u64>,
}

impl Tab {
    pub(super) fn state(&self) -> MutexGuard<'_, TabState> {
        locked(&self.state)
    }

    fn touch(&self) {
        self.changed.send_modify(|count| *count += 1);
    }

    /// Wait until `ready` holds or the time is up. Returns whether it held.
    pub(super) async fn until(&self, limit: Duration, ready: impl Fn(&TabState) -> bool) -> bool {
        let mut changes = self.changed.subscribe();
        tokio::time::timeout(limit, async {
            loop {
                if ready(&self.state()) {
                    return;
                }
                if changes.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        })
        .await
        .is_ok()
    }

    /// Whether the page still waits for data it asked for since `start`.
    pub(super) fn loading_data(state: &TabState, start: Instant) -> bool {
        state
            .requests
            .iter()
            .any(|(_, request)| request.took.is_none() && request.started >= start && matches!(request.kind.as_str(), "XHR" | "Fetch"))
    }

    /// The site a frame's document belongs to. A blank or generated frame belongs to the page that made it.
    pub(super) fn site_of(&self, frame: &str) -> Option<Site> {
        self.address_of(frame).and_then(|url| Site::of(&url))
    }

    /// The address of the document a frame shows, or of the page that made a blank or generated one.
    pub(super) fn address_of(&self, frame: &str) -> Option<Url> {
        let state = self.state();
        let mut id = frame.to_owned();
        for _ in 0..MAX_FRAMES {
            let frame = state.frames.get(&id)?;
            let url = Url::parse(&frame.url).ok().filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some());
            if url.is_some() {
                return url;
            }
            id = frame.parent.clone()?;
        }
        None
    }

    pub(super) fn note(&self, text: String) {
        let mut state = self.state();
        if state.notes.len() < MAX_NOTES && state.notes.last() != Some(&text) {
            state.notes.push(text);
        }
    }

    /// The frame a session starts at: the tab's page, or the cross-site frame the session is for.
    pub(super) fn root_of(&self, session: &str) -> String {
        if session == self.session {
            return self.target.clone();
        }
        let state = self.state();
        state
            .frames
            .iter()
            .find(|(_, frame)| {
                frame.session == session
                    && frame.parent.as_ref().and_then(|parent| state.frames.get(parent)).is_none_or(|parent| parent.session != session)
            })
            .map(|(id, _)| id.clone())
            .unwrap_or_else(|| self.target.clone())
    }
}

// ---- a chat's browser ----

#[derive(Debug, Clone)]
pub(super) struct Picture {
    pub seq: u64,
    pub data: String,
    pub at: chrono::DateTime<chrono::Utc>,
}

#[derive(Default)]
struct ChatTabs {
    tabs: Vec<Arc<Tab>>,
    active: Option<u32>,
    next: u32,
}

/// Pictures the browser waits to hear about before it draws more.
#[derive(Default)]
struct Unanswered {
    /// The session and number of each picture.
    pictures: Vec<(String, Value)>,
    /// When one was last answered.
    asked: Option<Instant>,
}

pub(super) struct Chat {
    pub engine: Arc<Engine>,
    context: String,
    pub reach: SharedReach,
    _guard: Guard,
    tabs: Mutex<ChatTabs>,
    rules: Mutex<SiteRules>,
    /// The user drives: where they go is their choice.
    pub user_drives: AtomicBool,
    /// This computer's pages were opened here on purpose, so a site may lead back to them, as after a sign-in.
    pub local_opened: AtomicBool,
    /// The site the agent is opening now, which is no page's doing.
    pub opening: Mutex<Option<Site>>,
    picture: Mutex<Option<Picture>>,
    /// The tab and size being streamed to a live view.
    casting: Mutex<Option<(u32, u32)>>,
    unanswered: Mutex<Unanswered>,
    /// Bumped by anything a live view would redraw for.
    changed: watch::Sender<u64>,
}

static PICTURES: AtomicU64 = AtomicU64::new(0);

impl Chat {
    pub(super) fn touch(&self) {
        self.changed.send_modify(|count| *count += 1);
    }

    pub(super) fn tabs(&self) -> Vec<Arc<Tab>> {
        locked(&self.tabs).tabs.clone()
    }

    pub(super) fn tab(&self, id: u32) -> Option<Arc<Tab>> {
        locked(&self.tabs).tabs.iter().find(|tab| tab.id == id).cloned()
    }

    pub(super) fn active(&self) -> Option<Arc<Tab>> {
        let tabs = locked(&self.tabs);
        tabs.active.and_then(|id| tabs.tabs.iter().find(|tab| tab.id == id).cloned())
    }

    pub(super) fn set_active(&self, id: u32) {
        let tab = {
            let mut tabs = locked(&self.tabs);
            if tabs.active == Some(id) {
                return;
            }
            let Some(tab) = tabs.tabs.iter().find(|tab| tab.id == id).cloned() else { return };
            tabs.active = Some(id);
            tab
        };
        self.engine.cdp.send(Some(&tab.session), "Page.bringToFront", json!({}));
        *locked(&self.picture) = None;
        self.recast();
        self.touch();
    }

    pub(super) fn set_rules(&self, rules: SiteRules) {
        *locked(&self.rules) = rules;
    }

    pub(super) fn grant(&self, site: &Site) {
        locked(&self.rules).granted.insert(site.name.clone());
        if site.place == Place::Private {
            locked(&self.reach).inside.insert(site.name.clone());
        }
    }

    pub(super) fn verdict(&self, url: &Url) -> Verdict {
        locked(&self.rules).verdict(url)
    }

    /// Something of this chat goes on the clipboard, which every chat's pages share.
    pub(super) fn copied(&self) {
        *locked(&self.engine.clipboard) = Some(self.context.clone());
    }

    /// What is on the clipboard came from this chat.
    pub(super) fn may_paste(&self) -> bool {
        locked(&self.engine.clipboard).as_ref() == Some(&self.context)
    }

    /// The user allowed this site by name.
    pub(super) fn allows(&self, site: &Site) -> bool {
        locked(&self.rules).allows(site)
    }

    fn owned(&self, tab: Arc<Tab>) -> bool {
        let mut tabs = locked(&self.tabs);
        if tabs.tabs.len() >= MAX_TABS {
            return false;
        }
        tabs.tabs.push(tab);
        true
    }

    /// A new blank tab, ready for commands.
    pub(super) async fn new_tab(self: &Arc<Self>) -> Result<Arc<Tab>> {
        ensure!(self.tabs().len() < MAX_TABS, "This chat already has {MAX_TABS} tabs. Close one first.");
        let made =
            self.engine.cdp.call(None, "Target.createTarget", json!({ "url": "about:blank", "browserContextId": self.context })).await?;
        let target = made["targetId"].as_str().context("no tab came back")?.to_owned();
        let mut changes = self.changed.subscribe();
        let tab = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(tab) = self.tabs().into_iter().find(|tab| tab.target == target) {
                    return tab;
                }
                let _ = changes.changed().await;
            }
        })
        .await
        .context("the browser did not open a tab")?;
        // The world exists once the first document reported in.
        ensure!(
            tab.until(Duration::from_secs(10), |state| state.frames.values().any(|frame| frame.world.is_some())).await,
            "the new tab did not answer"
        );
        self.set_active(tab.id);
        Ok(tab)
    }

    pub(super) async fn close_tab(&self, tab: &Tab) {
        let _ = self.engine.cdp.call(None, "Target.closeTarget", json!({ "targetId": tab.target })).await;
        tab.until(Duration::from_secs(3), |state| state.closed).await;
    }

    /// End this chat's browser: its tabs, its storage and every connection it holds.
    pub(super) async fn close(&self) {
        locked(&self.engine.chats).remove(&self.context);
        *locked(&self.engine.busy_at) = Instant::now();
        let _ = self
            .engine
            .cdp
            .call_within(None, "Target.disposeBrowserContext", json!({ "browserContextId": self.context }), Duration::from_secs(5))
            .await;
        self.touch();
    }

    // ---- cookies kept across an idle stop ----

    pub(super) async fn cookies(&self) -> Vec<Value> {
        self.engine
            .cdp
            .call(None, "Storage.getCookies", json!({ "browserContextId": self.context }))
            .await
            .ok()
            .and_then(|result| result["cookies"].as_array().cloned())
            .unwrap_or_default()
    }

    pub(super) async fn set_cookies(&self, cookies: &[Value]) -> Result<()> {
        const KEPT: [&str; 10] =
            ["name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite", "priority", "partitionKey"];
        let cookies: Vec<Value> = cookies
            .iter()
            .map(|cookie| {
                let mut out: serde_json::Map<String, Value> =
                    KEPT.iter().filter_map(|key| Some(((*key).to_owned(), cookie.get(*key)?.clone()))).collect();
                // A host-only cookie stays one: `domain` would widen it to subdomains.
                let domain = cookie["domain"].as_str().unwrap_or_default();
                if !domain.starts_with('.') {
                    let scheme = if cookie["secure"] == true { "https" } else { "http" };
                    out.remove("domain");
                    out.insert("url".into(), json!(format!("{scheme}://{domain}{}", cookie["path"].as_str().unwrap_or("/"))));
                }
                if cookie["session"] == true {
                    out.remove("expires");
                }
                Value::Object(out)
            })
            .collect();
        self.engine.cdp.call(None, "Storage.setCookies", json!({ "cookies": cookies, "browserContextId": self.context })).await?;
        Ok(())
    }

    // ---- the live picture ----

    pub(super) fn picture(&self) -> Option<Picture> {
        locked(&self.picture).clone()
    }

    /// Stream the tab in front at this size, or stop with `None`.
    pub(super) fn cast(&self, edge: Option<u32>) {
        let wanted = edge.and_then(|edge| Some((self.active()?.id, edge)));
        let mut casting = locked(&self.casting);
        if *casting == wanted {
            return;
        }
        if let Some((old, _)) = casting.take()
            && let Some(tab) = self.tab(old)
        {
            self.engine.cdp.send(Some(&tab.session), "Page.stopScreencast", json!({}));
        }
        if let Some((id, edge)) = wanted
            && let Some(tab) = self.tab(id)
        {
            let quality = if edge > 800 { 70 } else { 60 };
            self.engine.cdp.send(
                Some(&tab.session),
                "Page.startScreencast",
                json!({ "format": "jpeg", "quality": quality, "maxWidth": edge, "maxHeight": edge, "everyNthFrame": 1 }),
            );
        }
        *casting = wanted;
    }

    /// A live view has the newest picture: let the browser draw the next one, `pace` apart. A view that
    /// reads slowly gets fewer, newer pictures instead of a queue.
    pub(super) fn delivered(&self, pace: Duration) {
        let (acks, wait) = {
            let mut unanswered = locked(&self.unanswered);
            let wait = unanswered.asked.map_or(Duration::ZERO, |last| pace.saturating_sub(last.elapsed()));
            unanswered.asked = Some(Instant::now() + wait);
            (std::mem::take(&mut unanswered.pictures), wait)
        };
        let engine = self.engine.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            for (session, id) in acks {
                engine.cdp.send(Some(&session), "Page.screencastFrameAck", json!({ "sessionId": id }));
            }
        });
    }

    fn recast(&self) {
        let edge = locked(&self.casting).map(|(_, edge)| edge);
        if edge.is_some() {
            self.cast(None);
            self.cast(edge);
        }
    }

    fn accept_picture(&self, tab: &Tab, params: &mut Value) {
        locked(&self.unanswered).pictures.push((tab.session.clone(), params["sessionId"].take()));
        if locked(&self.casting).is_none_or(|(id, _)| id != tab.id) {
            return;
        }
        let Value::String(data) = params["data"].take() else { return };
        *locked(&self.picture) = Some(Picture { seq: PICTURES.fetch_add(1, Ordering::Relaxed) + 1, data, at: chrono::Utc::now() });
        self.touch();
    }
}

// ---- the process ----

#[derive(Clone)]
struct Owner {
    chat: Arc<Chat>,
    tab: Arc<Tab>,
}

pub(super) struct Engine {
    pub cdp: Arc<Cdp>,
    /// When a chat last opened or closed.
    busy_at: Mutex<Instant>,
    /// The chat whose pages filled the clipboard last. The browser has one for all of them.
    clipboard: Mutex<Option<String>>,
    child: tokio::sync::Mutex<Child>,
    profile: PathBuf,
    /// Where the browser takes commands when that is a port.
    debug_port: Option<u16>,
    chats: Mutex<HashMap<String, Arc<Chat>>>,
    sessions: Mutex<HashMap<String, Owner>>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        // The process dies with its handle (`kill_on_drop`); its scratch profile goes with it.
        let _ = std::fs::remove_dir_all(&self.profile);
    }
}

/// Delete the scratch profiles a daemon that was killed left behind. Only folders this module made are looked at.
pub(super) async fn sweep(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for entry in entries.flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with("profile-")) {
        let path = entry.path();
        // A browser on pipes ended with its daemon. One on a port is asked to close, by the address it wrote there.
        #[cfg(not(unix))]
        if let Ok(text) = std::fs::read_to_string(path.join("DevToolsActivePort"))
            && let Some((port, tail)) = text.split_once('\n')
            && let Ok(port) = port.trim().parse::<u16>()
            && let Ok(Ok((old, _events))) =
                tokio::time::timeout(Duration::from_secs(2), Cdp::connect(&format!("ws://127.0.0.1:{port}{}", tail.trim()))).await
        {
            let _ = old.call_within(None, "Browser.close", json!({}), Duration::from_secs(2)).await;
        }
        let _ = std::fs::remove_dir_all(&path);
    }
}

/// The daemon's ends of the two pipes a browser takes commands from and answers on.
#[cfg(unix)]
type Pipes = (std::io::PipeWriter, std::io::PipeReader);

/// Give the browser its pipes, as descriptors 3 and 4. They close with the daemon, and the browser with them.
#[cfg(unix)]
fn give_pipes(command: &mut Command) -> std::io::Result<(Pipes, (std::io::PipeReader, std::io::PipeWriter))> {
    use std::os::fd::AsRawFd;
    let (theirs_in, ours_out) = std::io::pipe()?;
    let (ours_in, theirs_out) = std::io::pipe()?;
    let (from, to) = (theirs_in.as_raw_fd(), theirs_out.as_raw_fd());
    // SAFETY: the closure runs in the child between fork and exec and only makes async-signal-safe calls
    // (fcntl, dup2) on descriptors its parent keeps open until after the spawn.
    unsafe {
        command.pre_exec(move || {
            // Out of the way first: either could itself be 3 or 4.
            let from = libc::fcntl(from, libc::F_DUPFD_CLOEXEC, 10);
            let to = libc::fcntl(to, libc::F_DUPFD_CLOEXEC, 10);
            if from < 0 || to < 0 || libc::dup2(from, 3) < 0 || libc::dup2(to, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(((ours_out, ours_in), (theirs_in, theirs_out)))
}

#[cfg(unix)]
fn is_root() -> bool {
    // SAFETY: geteuid takes no arguments, touches no memory and cannot fail.
    unsafe { libc::geteuid() == 0 }
}

impl Engine {
    /// Start the browser at `executable` with its scratch profile under `root`.
    pub(super) async fn start(executable: &Path, root: &Path) -> Result<Arc<Self>> {
        sweep(root).await;
        let profile = root.join(format!("profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&profile)?;
        let mut command = Command::new(executable).no_window();
        command
            .args([
                "--headless",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-default-apps",
                "--disable-extensions",
                "--disable-sync",
                "--disable-breakpad",
                "--disable-gpu",
                // Canvas and 3D pages draw in software.
                "--enable-unsafe-swiftshader",
                "--hide-scrollbars",
                "--mute-audio",
                "--password-store=basic",
                "--use-mock-keychain",
                "--force-color-profile=srgb",
                "--disable-features=BackForwardCache,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,HttpsUpgrades",
                // Nothing leaves except through a chat's guard: no default route, no direct DNS, no UDP around the proxy.
                "--proxy-server=http://127.0.0.1:9",
                "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--webrtc-ip-handling-policy=disable_non_proxied_udp",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        if is_root() {
            // The browser refuses to sandbox itself for root, as on a bare server.
            command.arg("--no-sandbox");
        }
        #[cfg(unix)]
        let (pipes, theirs) = give_pipes(command.arg("--remote-debugging-pipe"))?;
        #[cfg(not(unix))]
        command.args(["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"]);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&profile);
                return Err(anyhow!(error).context("The browser could not start"));
            }
        };
        let mut lines = BufReader::new(child.stderr.take().context("no browser output")?).lines();
        let said = Arc::new(Mutex::new(String::new()));
        let (tell, mut address) = watch::channel(None::<String>);
        // Keep reading so a chatty browser never blocks on a full pipe.
        let noted = said.clone();
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(address) = line.strip_prefix("DevTools listening on ") {
                    let _ = tell.send(Some(address.trim().to_owned()));
                } else if locked(&noted).len() < 600 {
                    locked(&noted).push_str(&format!("{} ", line.trim()));
                }
            }
        });
        let connected = tokio::time::timeout(START_TIMEOUT, async {
            #[cfg(unix)]
            let ((cdp, events), port) = {
                use tokio::net::unix::pipe;
                drop((theirs, &mut address));
                let (commands, answers) = pipes;
                (Cdp::over_pipes(pipe::Sender::from_owned_fd(commands.into())?, pipe::Receiver::from_owned_fd(answers.into())?), None)
            };
            #[cfg(not(unix))]
            let ((cdp, events), port) = {
                let address = address.wait_for(Option::is_some).await?.clone().context("no debugging address")?;
                (Cdp::connect(&address).await?, Url::parse(&address)?.port())
            };
            cdp.call_within(None, "Browser.getVersion", json!({}), START_TIMEOUT).await?;
            anyhow::Ok((cdp, events, port))
        })
        .await
        .map_err(anyhow::Error::from)
        .flatten();
        let (cdp, events, debug_port) = match connected {
            Ok(connected) => connected,
            Err(error) => {
                let _ = child.kill().await;
                let _ = std::fs::remove_dir_all(&profile);
                let said = locked(&said).clone();
                tracing::warn!(target: "koko::browser", %error, output = %said, "the agent browser did not start");
                bail!("{}", start_failure(&said));
            }
        };
        let engine = Arc::new(Self {
            cdp,
            busy_at: Mutex::new(Instant::now()),
            clipboard: Mutex::default(),
            child: tokio::sync::Mutex::new(child),
            profile,
            debug_port,
            chats: Mutex::default(),
            sessions: Mutex::default(),
        });
        tokio::spawn(listen(Arc::downgrade(&engine), events));
        engine
            .cdp
            .call(
                None,
                "Target.setAutoAttach",
                json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": [{ "type": "page" }] }),
            )
            .await?;
        Ok(engine)
    }

    pub(super) fn is_closed(&self) -> bool {
        self.cdp.is_closed()
    }

    pub(super) fn idle_for(&self) -> Duration {
        locked(&self.busy_at).elapsed()
    }

    #[cfg(test)]
    pub(super) fn pid(&self) -> Option<u32> {
        self.child.try_lock().ok().and_then(|child| child.id())
    }

    pub(super) async fn stop(&self) {
        let _ = self.cdp.call_within(None, "Browser.close", json!({}), Duration::from_secs(2)).await;
        let mut child = self.child.lock().await;
        if tokio::time::timeout(Duration::from_secs(2), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
        // Chats may still hold this when the daemon exits, so the folder is not left to `drop`.
        let _ = std::fs::remove_dir_all(&self.profile);
    }

    /// A private browser context for one chat, behind its own guard.
    pub(super) async fn chat(self: &Arc<Self>, reach: SharedReach, changed: watch::Sender<u64>, first_tab: u32) -> Result<Arc<Chat>> {
        locked(&reach).own_ports.extend(self.debug_port);
        let guard = Guard::start(reach.clone()).await?;
        let made = self
            .cdp
            .call(
                None,
                "Target.createBrowserContext",
                // `<-loopback>`: this computer's own addresses go through the guard too.
                json!({ "disposeOnDetach": true, "proxyServer": format!("http://127.0.0.1:{}", guard.port), "proxyBypassList": "<-loopback>" }),
            )
            .await?;
        let context = made["browserContextId"].as_str().context("no context came back")?.to_owned();
        self.cdp
            .call(None, "Browser.setDownloadBehavior", json!({ "behavior": "deny", "browserContextId": context, "eventsEnabled": true }))
            .await?;
        let chat = Arc::new(Chat {
            engine: self.clone(),
            context: context.clone(),
            reach,
            _guard: guard,
            tabs: Mutex::new(ChatTabs { next: first_tab, ..Default::default() }),
            rules: Mutex::default(),
            user_drives: Default::default(),
            local_opened: Default::default(),
            opening: Mutex::default(),
            picture: Mutex::default(),
            casting: Mutex::default(),
            unanswered: Mutex::default(),
            changed,
        });
        locked(&self.chats).insert(context, chat.clone());
        *locked(&self.busy_at) = Instant::now();
        Ok(chat)
    }

    // ---- events ----

    fn handle(self: &Arc<Self>, mut event: Event) {
        let params = &mut event.params;
        match event.method.as_str() {
            "Target.attachedToTarget" => return self.attached(event.session.as_deref(), params),
            "Target.detachedFromTarget" => return self.detached(params["sessionId"].as_str().unwrap_or_default()),
            "Browser.downloadWillBegin" => return self.download(params),
            _ => {}
        }
        let Some(session) = event.session else { return };
        let Some(Owner { chat, tab }) = locked(&self.sessions).get(&session).cloned() else { return };
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        match event.method.as_str() {
            "Fetch.requestPaused" => self.paused(&chat, &tab, &session, params),
            "Page.screencastFrame" => return chat.accept_picture(&tab, params),
            "Page.frameAttached" => {
                let mut state = tab.state();
                let id = text(&params["frameId"]);
                // A frame moving to its own process is announced there too; the newer session keeps it.
                if state.frames.len() < MAX_FRAMES && !state.frames.contains_key(&id) {
                    state.frames.insert(
                        id,
                        Frame { session, parent: Some(text(&params["parentFrameId"])), world: None, owner: None, url: String::new() },
                    );
                }
            }
            "Page.frameDetached" => {
                let id = text(&params["frameId"]);
                let mut state = tab.state();
                if params["reason"] != "swap" {
                    state.frames.remove(&id);
                }
            }
            "Page.frameNavigated" => {
                let frame = &params["frame"];
                let id = text(&frame["id"]);
                let main = id == tab.target;
                let mut state = tab.state();
                let parent = frame["parentId"].as_str().map(str::to_owned);
                let address = text(&frame["url"]);
                if let Some(known) = state.frames.get_mut(&id) {
                    known.session = session.clone();
                    known.url = address;
                } else if state.frames.len() < MAX_FRAMES {
                    state.frames.insert(id, Frame { session: session.clone(), parent, world: None, owner: None, url: address });
                }
                if main {
                    let url = format!("{}{}", text(&frame["url"]), text(&frame["urlFragment"]));
                    let failed = frame["unreachableUrl"].as_str().map(str::to_owned);
                    state.from = Url::parse(&url).ok().and_then(|url| Site::of(&url)).map_or(Place::Local, |site| site.place);
                    state.url = failed.unwrap_or(url);
                    state.title.clear();
                    state.epoch += 1;
                    state.loading = true;
                    state.crashed = false;
                    state.chooser = None;
                    state.requests.retain(|(_, request)| request.kind == "Document" && request.started.elapsed() < Duration::from_secs(30));
                    let from = state.from;
                    drop(state);
                    self.filter_requests(&session, from);
                    let open = chat.tabs().iter().filter_map(|tab| tab.site_of(&tab.target)).map(|site| site.place).collect();
                    locked(&chat.reach).open = open;
                    chat.touch();
                }
            }
            "Page.navigatedWithinDocument" if params["frameId"] == tab.target.as_str() => {
                tab.state().url = text(&params["url"]);
                self.learn(&chat, &tab);
            }
            "Page.frameStartedLoading" if params["frameId"] == tab.target.as_str() => {
                tab.state().loading = true;
                chat.touch();
            }
            "Page.frameStoppedLoading" if params["frameId"] == tab.target.as_str() => {
                tab.state().loading = false;
                self.learn(&chat, &tab);
                chat.touch();
            }
            "Runtime.executionContextCreated" => {
                let context = &params["context"];
                if context["name"] == WORLD {
                    let id = text(&context["auxData"]["frameId"]);
                    let mut state = tab.state();
                    let world = context["id"].as_i64();
                    if let Some(frame) = state.frames.get_mut(&id) {
                        frame.world = world;
                        frame.session = session;
                    } else if state.frames.len() < MAX_FRAMES {
                        state.frames.insert(id, Frame { session, parent: None, world, owner: None, url: String::new() });
                    }
                }
            }
            "Runtime.executionContextDestroyed" => {
                let id = params["executionContextId"].as_i64();
                for frame in tab.state().frames.values_mut().filter(|frame| frame.session == session && frame.world == id) {
                    frame.world = None;
                }
            }
            "Runtime.executionContextsCleared" => {
                for frame in tab.state().frames.values_mut().filter(|frame| frame.session == session) {
                    frame.world = None;
                }
            }
            "Runtime.consoleAPICalled" => {
                let level = match params["type"].as_str().unwrap_or("log") {
                    "error" | "assert" => "error",
                    "warning" => "warning",
                    "info" => "info",
                    "debug" => "debug",
                    "endGroup" | "clear" | "profile" | "profileEnd" => return,
                    _ => "log",
                };
                let words: Vec<String> = params["args"].as_array().into_iter().flatten().take(20).map(spoken).collect();
                let place = params.pointer("/stackTrace/callFrames/0").and_then(call_place);
                log(&tab, level, words.join(" "), place);
            }
            "Runtime.exceptionThrown" => {
                let details = &params["exceptionDetails"];
                let words = details
                    .pointer("/exception/description")
                    .or_else(|| details.pointer("/exception/value"))
                    .and_then(Value::as_str)
                    .or_else(|| details["text"].as_str())
                    .unwrap_or("Uncaught exception");
                log(&tab, "error", format!("Uncaught: {words}"), call_place(details));
            }
            "Log.entryAdded" => {
                let entry = &params["entry"];
                // The page's own console lines arrive on their own event; these are the browser's.
                let level = match entry["level"].as_str() {
                    Some("error") => "error",
                    Some("warning") => "warning",
                    _ => return,
                };
                let place = entry["url"].as_str().map(|url| clip(url, 200));
                log(&tab, level, text(&entry["text"]), place);
            }
            "Network.requestWillBeSent" => {
                let id = text(&params["requestId"]);
                let mut state = tab.state();
                let request = Request {
                    method: text(&params["request"]["method"]),
                    url: koko_store::text::grapheme_prefix(params["request"]["url"].as_str().unwrap_or_default(), 500).to_string(),
                    kind: text(&params["type"]),
                    status: None,
                    failure: None,
                    bytes: 0,
                    started: Instant::now(),
                    took: None,
                };
                if let Some((_, hop)) = state.requests.iter_mut().rev().find(|(known, _)| *known == id) {
                    // A redirect reuses the id: the hop it replaces is finished.
                    hop.status = params["redirectResponse"]["status"].as_u64();
                    hop.took = Some(hop.started.elapsed());
                }
                if state.requests.len() == MAX_REQUESTS {
                    state.requests.pop_front();
                }
                state.requests.push_back((id, request));
            }
            "Network.responseReceived" => finish(&tab, params, |request, params| request.status = params["response"]["status"].as_u64()),
            "Network.loadingFinished" => finish(&tab, params, |request, params| {
                request.bytes = params["encodedDataLength"].as_f64().unwrap_or(0.0) as u64;
                request.took = Some(request.started.elapsed());
            }),
            "Network.loadingFailed" => finish(&tab, params, |request, params| {
                request.took = Some(request.started.elapsed());
                // An answer whose body nobody read ends as cancelled too.
                if params["canceled"] != true {
                    request.failure = Some(params["errorText"].as_str().unwrap_or("failed").into());
                } else if request.status.is_none() {
                    request.failure = Some("cancelled".into());
                }
            }),
            "Page.javascriptDialogOpening" => {
                let kind = text(&params["type"]);
                let message = clip(params["message"].as_str().unwrap_or_default(), 400);
                if matches!(kind.as_str(), "alert" | "beforeunload") {
                    // Neither leaves a choice worth stopping for.
                    self.cdp.send(Some(&session), "Page.handleJavaScriptDialog", json!({ "accept": true }));
                    if kind == "alert" {
                        tab.note(format!("The page showed an alert: \"{message}\""));
                    }
                } else {
                    tab.state().dialog = Some(Dialog { kind, message, session });
                    chat.touch();
                }
            }
            "Page.javascriptDialogClosed" => {
                tab.state().dialog = None;
                chat.touch();
            }
            "Input.dragIntercepted" => tab.state().drag = Some(params["data"].take()),
            "Page.fileChooserOpened" => tab.state().chooser = params["backendNodeId"].as_i64(),
            "Inspector.targetCrashed" => {
                let mut state = tab.state();
                state.crashed = true;
                state.loading = false;
                state.dialog = None;
                drop(state);
                chat.touch();
            }
            _ => return,
        }
        tab.touch();
    }

    fn attached(self: &Arc<Self>, parent: Option<&str>, params: &Value) {
        let info = &params["targetInfo"];
        let Some(session) = params["sessionId"].as_str() else { return };
        match (info["type"].as_str(), parent) {
            (Some("page"), None) => {
                let chat = info["browserContextId"].as_str().and_then(|context| locked(&self.chats).get(context).cloned());
                let Some(chat) = chat else {
                    // The process's own blank page, in no chat.
                    self.cdp.send(Some(session), "Runtime.runIfWaitingForDebugger", json!({}));
                    return;
                };
                let target = info["targetId"].as_str().unwrap_or_default().to_owned();
                let opener = info["openerId"].as_str().and_then(|opener| chat.tabs().into_iter().find(|tab| tab.target == opener));
                let id = {
                    let mut tabs = locked(&chat.tabs);
                    tabs.next += 1;
                    tabs.next
                };
                let mut state = TabState { url: "about:blank".into(), ..Default::default() };
                state.frames.insert(
                    target.clone(),
                    Frame { session: session.to_owned(), parent: None, world: None, owner: None, url: String::new() },
                );
                if let Some(opener) = &opener {
                    let opener = opener.state();
                    state.device = opener.device;
                    state.from = opener.from;
                }
                let (device, from) = (state.device, state.from);
                let tab = Arc::new(Tab {
                    id,
                    target: target.clone(),
                    session: session.to_owned(),
                    opener: opener.as_ref().map(|tab| tab.id),
                    state: Mutex::new(state),
                    changed: watch::Sender::new(0),
                });
                if !chat.owned(tab.clone()) {
                    self.cdp.send(None, "Target.closeTarget", json!({ "targetId": target }));
                    if let Some(opener) = opener {
                        opener.note(format!(
                            "The page tried to open another window, but this chat already has {MAX_TABS} tabs. It was not opened."
                        ));
                    }
                    return;
                }
                locked(&self.sessions).insert(session.to_owned(), Owner { chat: chat.clone(), tab: tab.clone() });
                self.prepare(session, from);
                self.cdp.send(Some(session), "Page.setInterceptFileChooserDialog", json!({ "enabled": true }));
                self.cdp.send(Some(session), "Emulation.setFocusEmulationEnabled", json!({ "enabled": true }));
                self.emulate(session, device);
                self.cdp.send(Some(session), "Runtime.runIfWaitingForDebugger", json!({}));
                if let Some(opener) = opener {
                    opener.note(format!("The page opened a new tab, t{id}. It is in front now."));
                    chat.set_active(id);
                }
                chat.touch();
            }
            (Some("iframe"), Some(parent)) => {
                let owner = locked(&self.sessions).get(parent).cloned();
                let Some(owner) = owner else { return };
                let id = info["targetId"].as_str().unwrap_or_default().to_owned();
                {
                    let mut state = owner.tab.state();
                    let known = state.frames.remove(&id);
                    if state.frames.len() < MAX_FRAMES {
                        let parent = known.and_then(|frame| frame.parent).or_else(|| info["parentFrameId"].as_str().map(str::to_owned));
                        state
                            .frames
                            .insert(id, Frame { session: session.to_owned(), parent, world: None, owner: None, url: String::new() });
                    }
                }
                let from = owner.tab.state().from;
                locked(&self.sessions).insert(session.to_owned(), owner);
                self.prepare(session, from);
                self.cdp.send(Some(session), "Runtime.runIfWaitingForDebugger", json!({}));
            }
            _ => self.cdp.send(Some(session), "Runtime.runIfWaitingForDebugger", json!({})),
        }
    }

    /// What every page and cross-site frame gets before its first script runs.
    fn prepare(&self, session: &str, from: Place) {
        let send = |method: &str, params: Value| self.cdp.send(Some(session), method, params);
        send("Page.enable", json!({}));
        send("Page.addScriptToEvaluateOnNewDocument", json!({ "source": PAGE_SCRIPT, "worldName": WORLD, "runImmediately": true }));
        send("Runtime.enable", json!({}));
        send("Log.enable", json!({}));
        send("Network.enable", json!({ "maxTotalBufferSize": 0, "maxResourceBufferSize": 0, "maxPostDataSize": 0 }));
        self.filter_requests(session, from);
        send(
            "Target.setAutoAttach",
            json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": [{ "type": "iframe" }] }),
        );
    }

    /// Which requests stop at [`Self::paused`] first: always documents; from a page that is not this
    /// computer's own, also anything addressed further in. A dev server's own files are never held up.
    fn filter_requests(&self, session: &str, from: Place) {
        const HERE: [&str; 5] = ["*://localhost*", "*://*.localhost*", "*://127.*", "*://0.0.0.0*", "*://[*"];
        const NETWORK: [&str; 8] =
            ["*://10.*", "*://192.168.*", "*://172.*", "*://100.*", "*://169.254.*", "*://*.local/*", "*://*.local:*", "*://*.internal*"];
        let mut patterns = vec![json!({ "resourceType": "Document" })];
        let further_in = match from {
            Place::Local => &[][..],
            Place::Private => &[&HERE[..]][..],
            _ => &[&HERE[..], &NETWORK[..]][..],
        };
        patterns.extend(further_in.iter().copied().flatten().map(|pattern| json!({ "urlPattern": pattern })));
        self.cdp.send(Some(session), "Fetch.enable", json!({ "patterns": patterns }));
    }

    pub(super) fn emulate(&self, session: &str, device: Device) {
        let send = |method: &str, params: Value| self.cdp.send(Some(session), method, params);
        send(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": device.width, "height": device.height, "deviceScaleFactor": 1, "mobile": device.mobile }),
        );
        send(
            "Emulation.setTouchEmulationEnabled",
            json!({ "enabled": device.mobile, "maxTouchPoints": if device.mobile { 5 } else { 1 } }),
        );
        send(
            "Emulation.setEmitTouchEventsForMouse",
            json!({ "enabled": device.mobile, "configuration": if device.mobile { "mobile" } else { "desktop" } }),
        );
        send(
            "Emulation.setEmulatedMedia",
            json!({ "features": [
                { "name": "prefers-color-scheme", "value": if device.dark { "dark" } else { "light" } },
                // Still pages settle sooner and look the same in every picture.
                { "name": "prefers-reduced-motion", "value": "reduce" },
            ] }),
        );
    }

    fn detached(&self, session: &str) {
        let Some(Owner { chat, tab }) = locked(&self.sessions).remove(session) else { return };
        if session != tab.session {
            tab.state().frames.retain(|_, frame| frame.session != session);
            tab.touch();
            return;
        }
        locked(&self.sessions).retain(|_, owner| !Arc::ptr_eq(&owner.tab, &tab));
        let (heirs, orphans) = {
            let mut tabs = locked(&chat.tabs);
            tabs.tabs.retain(|other| other.id != tab.id);
            let orphans: Vec<_> = tabs.tabs.iter().filter(|other| other.opener == Some(tab.id)).cloned().collect();
            let heirs = (tabs.active == Some(tab.id)).then(|| {
                tabs.active = None;
                // Closing a popup goes back to the page that opened it.
                tab.opener.filter(|id| tabs.tabs.iter().any(|other| other.id == *id)).or_else(|| tabs.tabs.last().map(|other| other.id))
            });
            (heirs.flatten(), orphans)
        };
        // Popups live no longer than their opener.
        for orphan in orphans {
            self.cdp.send(None, "Target.closeTarget", json!({ "targetId": orphan.target }));
        }
        match heirs {
            Some(id) => chat.set_active(id),
            // The last tab took its picture with it.
            None if chat.active().is_none() => *locked(&chat.picture) = None,
            None => {}
        }
        // Last, so whoever waits on this tab finds its successor in front.
        tab.state().closed = true;
        tab.touch();
        chat.touch();
    }

    fn download(&self, params: &Value) {
        let frame = params["frameId"].as_str().unwrap_or_default();
        let owner = locked(&self.sessions).values().find(|owner| owner.tab.state().frames.contains_key(frame)).cloned();
        if let Some(Owner { tab, .. }) = owner {
            tab.note(format!(
                "The page tried to download \"{}\". Downloads are blocked in the agent browser.",
                clip(params["suggestedFilename"].as_str().unwrap_or("a file"), 80)
            ));
            tab.touch();
        }
    }

    /// Ask for what the browser does not announce: the page's title and the way back.
    fn learn(self: &Arc<Self>, chat: &Arc<Chat>, tab: &Arc<Tab>) {
        let (engine, chat, tab) = (self.clone(), chat.clone(), tab.clone());
        tokio::spawn(async move {
            let limit = Duration::from_secs(3);
            let (info, history) = tokio::join!(
                engine.cdp.call_within(None, "Target.getTargetInfo", json!({ "targetId": tab.target }), limit),
                engine.cdp.call_within(Some(&tab.session), "Page.getNavigationHistory", json!({}), limit),
            );
            {
                let mut state = tab.state();
                if let Some(title) = info.ok().as_ref().and_then(|info| info.pointer("/targetInfo/title")).and_then(Value::as_str) {
                    state.title = clip(title, 160);
                }
                if let Ok(history) = history {
                    let index = history["currentIndex"].as_u64().unwrap_or(0) as usize;
                    let entries = history["entries"].as_array().map_or(&[][..], Vec::as_slice);
                    // The blank page every tab starts on is no place to go back to.
                    let back = index > 0 && entries.get(index - 1).is_some_and(|entry| entry["url"] != "about:blank");
                    state.history = (back, index + 1 < entries.len());
                }
            }
            tab.touch();
            chat.touch();
        });
    }

    /// Decide on a request the browser holds for us. Never waits: a site that needs the user's word
    /// stays held on the tab for the tool call that is running, or the next one, to ask about.
    fn paused(&self, chat: &Chat, tab: &Tab, session: &str, params: &Value) {
        let request = params["requestId"].as_str().unwrap_or_default();
        let address = params["request"]["url"].as_str().unwrap_or_default();
        let go = || self.cdp.send(Some(session), "Fetch.continueRequest", json!({ "requestId": request }));
        let stop = |reason: &str| self.cdp.send(Some(session), "Fetch.failRequest", json!({ "requestId": request, "errorReason": reason }));
        let Ok(url) = Url::parse(address) else { return stop("BlockedByClient") };
        let place = Site::of(&url).map_or(Place::Never, |site| site.place);
        let main = params["resourceType"] == "Document" && params["frameId"] == tab.target.as_str();
        if !main {
            if tab.state().from.is_outside_of(place) {
                tab.note(format!(
                    "The page asked for {}, an address on this computer or its network. That was blocked.",
                    clip(address, 120)
                ));
                return stop("BlockedByClient");
            }
            return match chat.verdict(&url) {
                Verdict::Refuse(reason) => {
                    tab.note(format!("A frame was blocked: {reason}."));
                    stop("BlockedByClient");
                }
                // A frame shows what its page chose to embed; only the page itself needs the user's word.
                Verdict::Open | Verdict::Ask(_) => go(),
            };
        }
        let user = chat.user_drives.load(Ordering::Acquire);
        let verdict = chat.verdict(&url);
        // A site out there leading into this computer or its network is an attack more often than an app. The way back
        // from a sign-in is the exception: to a page of this computer that was open already, and never with a form.
        if !user && !matches!(verdict, Verdict::Refuse(_)) && tab.state().from.is_outside_of(place) {
            let way_back = place == Place::Local && chat.local_opened.load(Ordering::Acquire) && params["request"]["method"] == "GET";
            let agent = Site::of(&url).is_some_and(|site| locked(&chat.opening).as_ref() == Some(&site));
            if !way_back && !agent {
                tab.note(format!(
                    "The page tried to go to {}, on this computer or its network. That was blocked; open it yourself if you meant to.",
                    clip(address, 120)
                ));
                return stop("Aborted");
            }
        }
        match verdict {
            Verdict::Refuse(reason) => {
                tab.note(format!("The page tried to go to {}, which was blocked: {reason}.", clip(address, 120)));
                // Aborted leaves the page that is there; any other reason would replace it with an error page.
                stop("Aborted");
            }
            Verdict::Ask(site) if user => {
                chat.grant(&site);
                self.open_document(chat, session, place, go);
            }
            Verdict::Ask(site) => {
                let earlier = tab.state().held.replace(Held {
                    request: request.to_owned(),
                    session: session.to_owned(),
                    url: address.to_owned(),
                    site,
                });
                if let Some(earlier) = earlier {
                    self.cdp.send(
                        Some(&earlier.session),
                        "Fetch.failRequest",
                        json!({ "requestId": earlier.request, "errorReason": "Aborted" }),
                    );
                }
            }
            Verdict::Open => self.open_document(chat, session, place, go),
        }
    }

    /// Let a main document through, watching its requests from the first one when it is not local.
    fn open_document(&self, chat: &Chat, session: &str, place: Place, go: impl FnOnce()) {
        locked(&chat.reach).open.insert(place);
        if place != Place::Local {
            locked(&chat.reach).outside = true;
            self.filter_requests(session, place);
        }
        go();
    }

    /// Answer a held navigation: open it, or leave the page where it is.
    pub(super) fn release(&self, chat: &Chat, held: &Held, open: bool) {
        if open {
            self.open_document(chat, &held.session, held.site.place, || {
                self.cdp.send(Some(&held.session), "Fetch.continueRequest", json!({ "requestId": held.request }))
            });
        } else {
            self.cdp.send(Some(&held.session), "Fetch.failRequest", json!({ "requestId": held.request, "errorReason": "Aborted" }));
        }
    }
}

async fn listen(engine: Weak<Engine>, mut events: mpsc::Receiver<Event>) {
    while let Some(event) = events.recv().await {
        let Some(engine) = engine.upgrade() else { return };
        engine.handle(event);
    }
    // The process ended. Its tabs keep their addresses, so they can be opened again.
    if let Some(engine) = engine.upgrade() {
        let chats: Vec<_> = locked(&engine.chats).drain().map(|(_, chat)| chat).collect();
        locked(&engine.sessions).clear();
        for chat in chats {
            for tab in chat.tabs() {
                tab.state().closed = true;
                tab.touch();
            }
            chat.touch();
        }
    }
}

/// Why the browser did not start, with the one fix that applies.
fn start_failure(said: &str) -> String {
    if said.contains("error while loading shared libraries") {
        let library = said.split("libraries: ").nth(1).and_then(|rest| rest.split(':').next()).unwrap_or("a system library");
        format!(
            "The agent browser could not start: this computer is missing {library}. Install the libraries Chrome needs, then try again."
        )
    } else if said.contains("sandbox") {
        "The agent browser could not start: this system does not let it sandbox itself. Allow unprivileged user namespaces for it, then try again.".into()
    } else {
        "The agent browser could not start. Try again, or restart Koko if it keeps failing.".into()
    }
}

/// A console argument as text, bounded.
fn spoken(arg: &Value) -> String {
    let words = match &arg["value"] {
        Value::String(text) => text.clone(),
        Value::Null => arg["unserializableValue"]
            .as_str()
            .or_else(|| arg["description"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| arg["subtype"].as_str().or_else(|| arg["type"].as_str()).unwrap_or("").to_owned()),
        value => value.to_string(),
    };
    let preview = arg.pointer("/preview/properties").and_then(Value::as_array).map(|properties| {
        let shown: Vec<String> = properties
            .iter()
            .take(12)
            .map(|property| format!("{}: {}", property["name"].as_str().unwrap_or("?"), property["value"].as_str().unwrap_or("…")))
            .collect();
        format!("{{{}}}", shown.join(", "))
    });
    koko_store::text::grapheme_prefix(&preview.unwrap_or(words), 1000).to_string()
}

fn call_place(frame: &Value) -> Option<String> {
    let url = frame["url"].as_str().filter(|url| !url.is_empty())?;
    Some(format!("{}:{}", clip(url, 160), frame["lineNumber"].as_u64().unwrap_or(0) + 1))
}

fn log(tab: &Tab, level: &'static str, text: String, place: Option<String>) {
    let mut state = tab.state();
    if state.console.len() == MAX_CONSOLE {
        state.console.pop_front();
    }
    state.errors += usize::from(level == "error");
    let text = koko_store::text::grapheme_prefix(text.trim(), 1000).to_string();
    state.console.push_back(ConsoleLine { level, text, place, at: Instant::now() });
}

fn finish(tab: &Tab, params: &Value, change: impl FnOnce(&mut Request, &Value)) {
    let id = params["requestId"].as_str().unwrap_or_default();
    if let Some((_, request)) = tab.state().requests.iter_mut().rev().find(|(known, _)| known == id) {
        change(request, params);
    }
}
