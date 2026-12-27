//! The user's side of a chat's browser: the picture, taking control, their own mouse and keys, Stop.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, ensure};
use koko_protocol::ThreadId;
use koko_protocol::methods::{
    BrowserCommand, BrowserDialog, BrowserDriver, BrowserFrameParams, BrowserFrameResult, BrowserInput, BrowserPicture, BrowserPointer,
    BrowserTab, BrowserTyping, BrowserView,
};
use serde_json::json;

use super::engine::{Chat, Picture, Tab, locked};
use super::page::Page;
use super::{BrowserUse, Slot, act, policy};

/// A view that polled this recently is watching.
pub(super) const WATCH_WINDOW: Duration = Duration::from_secs(6);
const SMALL_EDGE: u32 = 720;
const EDGES: std::ops::RangeInclusive<u32> = 320..=1600;
const MAX_WAIT: Duration = Duration::from_secs(10);
/// Time between pictures while the agent acts, and while the user does.
const AGENT_PACE: Duration = Duration::from_millis(120);
const USER_PACE: Duration = Duration::from_millis(40);
const MAX_EVENTS: usize = 64;
/// Characters of one paste.
const MAX_TEXT: usize = 100_000;
/// Longer text was pasted, not typed.
const TYPED: usize = 32;

impl super::Live {
    /// Someone watches with pictures of this size.
    fn wants(&mut self, edge: u32) {
        self.edges.retain(|(wanted, at)| *wanted != edge && at.elapsed() < WATCH_WINDOW);
        self.edges.push((edge, Instant::now()));
    }

    /// The size every viewer can use: the largest one asked for, so two viewers don't restart the pictures in turns.
    fn edge(&self) -> u32 {
        self.edges.iter().map(|(edge, _)| *edge).max().unwrap_or(SMALL_EDGE)
    }
}

/// Typed text goes key by key, so a space presses a button and a page's own shortcuts work.
async fn type_text(page: &Page<'_>, text: &str) -> Result<()> {
    for c in text.chars() {
        match policy::key(c.encode_utf8(&mut [0; 4])) {
            Some(key) => page.press_key(0, &key).await?,
            None => page.insert(c.encode_utf8(&mut [0; 4])).await?,
        }
    }
    Ok(())
}

/// Give the user control. The agent's running call ends at its next look. A Stop stays: only handing back, or a new
/// message, lets the agent in again.
pub(super) fn take(slot: &Slot, chat: &Chat) {
    chat.user_drives.store(true, Ordering::Release);
    {
        let mut live = locked(&slot.live);
        live.user_drives = true;
        live.interrupts += 1;
        live.action = None;
        live.point = None;
        // Someone who just took control is there, whether or not their view has polled yet.
        live.watched = Some(Instant::now());
    }
    slot.touch();
}

/// Take control back from the user. `handed_back`: they gave it, and did not just leave.
pub(super) fn release(slot: &Slot, chat: &Chat, handed_back: bool) {
    chat.user_drives.store(false, Ordering::Release);
    let held = {
        let mut live = locked(&slot.live);
        live.user_drives = false;
        live.stopped &= !handed_back;
        live.hand_over = None;
        live.typing = None;
        live.held_button.take()
    };
    let_go(chat, held);
    slot.touch();
}

/// The user left with a mouse button down.
fn let_go(chat: &Chat, held: Option<(f64, f64, &'static str)>) {
    if let (Some((x, y, button)), Some(tab)) = (held, chat.active()) {
        let end = super::page::mouse_event("mouseReleased", x, y, button, 1, 0);
        chat.engine.cdp.send(Some(&tab.session), "Input.dispatchMouseEvent", end);
    }
}

impl BrowserUse {
    /// What the live view shows, once it is newer than what the caller has.
    pub(crate) async fn frame(&self, params: BrowserFrameParams) -> BrowserFrameResult {
        // A chat that never used a browser costs a poll nothing.
        let Some(slot) = self.known_slot(params.thread_id) else {
            if let Some(ms) = params.wait_ms.filter(|_| params.rev.is_none() && params.after.is_none()) {
                tokio::time::sleep(Duration::from_millis(ms.min(1000).into())).await;
            }
            return BrowserFrameResult::default();
        };
        let deadline = Instant::now() + Duration::from_millis(params.wait_ms.unwrap_or(0).into()).min(MAX_WAIT);
        // Without pictures nobody looks at the page: the browser draws none and may go away when idle.
        let looks = params.edge != Some(0);
        let edge = params.edge.unwrap_or(SMALL_EDGE).clamp(*EDGES.start(), *EDGES.end());
        let mut changes = slot.changed.subscribe();
        loop {
            changes.mark_unchanged();
            let chat = slot.chat();
            let (edge, user_drives) = {
                let mut live = locked(&slot.live);
                if looks {
                    live.watched = Some(Instant::now());
                    live.wants(edge);
                }
                (live.edge(), live.user_drives)
            };
            let watched = chat.as_ref().filter(|_| looks);
            if let Some(chat) = watched {
                chat.cast(Some(edge));
            }
            let picture = watched.and_then(|chat| chat.picture()).filter(|picture| params.after.is_none_or(|after| picture.seq > after));
            let rev = *slot.changed.borrow();
            let left = deadline.saturating_duration_since(Instant::now());
            if picture.is_some() || params.rev != Some(rev) || left.is_zero() {
                if let Some(chat) = chat.as_ref().filter(|_| picture.is_some()) {
                    chat.delivered(if user_drives { USER_PACE } else { AGENT_PACE });
                }
                let view = chat.as_ref().map(|chat| view(&slot, chat, rev));
                return BrowserFrameResult { view, picture: picture.map(sent) };
            }
            // Wake now and then to keep counting as watched.
            let _ = tokio::time::timeout(left.min(WATCH_WINDOW / 2), changes.changed()).await;
        }
    }

    /// The view as it is now, for the answer to a command.
    fn view_now(&self, thread_id: ThreadId) -> BrowserFrameResult {
        let Some(slot) = self.known_slot(thread_id) else { return BrowserFrameResult::default() };
        let rev = *slot.changed.borrow();
        let view = slot.chat().map(|chat| view(&slot, &chat, rev));
        BrowserFrameResult { view, picture: None }
    }

    pub(crate) async fn command(&self, thread_id: ThreadId, command: BrowserCommand) -> Result<BrowserFrameResult> {
        if command == BrowserCommand::Close {
            self.close(thread_id).await;
            return Ok(BrowserFrameResult::default());
        }
        let slot = self.known_slot(thread_id).context("This chat has no browser open.")?;
        slot.used();
        if command == BrowserCommand::Stop {
            let held = {
                let mut live = locked(&slot.live);
                live.stopped = true;
                live.user_drives = false;
                live.hand_over = None;
                live.typing = None;
                live.interrupts += 1;
                live.held_button.take()
            };
            if let Some(chat) = slot.chat() {
                let_go(&chat, held);
                chat.user_drives.store(false, Ordering::Release);
                for tab in chat.tabs() {
                    chat.engine.cdp.send(Some(&tab.session), "Page.stopLoading", json!({}));
                }
            }
            slot.touch();
            return Ok(self.view_now(thread_id));
        }
        let (chat, _) = self.chat(&slot).await?;
        match command {
            BrowserCommand::Take => take(&slot, &chat),
            BrowserCommand::Release => release(&slot, &chat, true),
            command => {
                ensure!(locked(&slot.live).user_drives, "Take control first.");
                self.drive(&slot, &chat, command).await?;
            }
        }
        Ok(self.view_now(thread_id))
    }

    /// What the user does with tabs and addresses while they have control.
    async fn drive(&self, slot: &Slot, chat: &Arc<Chat>, command: BrowserCommand) -> Result<()> {
        // Their addresses follow the blocked list and the network guard, but nobody asks them about a site.
        let navigate = async |tab: &Tab, url: &url::Url| -> Result<()> {
            if let super::engine::Verdict::Refuse(reason) = chat.verdict(url) {
                anyhow::bail!("{reason}.");
            }
            if let Some(site) = super::engine::Site::of(url) {
                chat.grant(&site);
                if site.is_local() {
                    chat.local_opened.store(true, Ordering::Release);
                }
            }
            tab.state().failed = None;
            let answer = chat.engine.cdp.call(Some(&tab.session), "Page.navigate", json!({ "url": url.as_str() })).await?;
            if let Some(problem) = answer["errorText"].as_str().filter(|text| !text.is_empty() && *text != "net::ERR_ABORTED") {
                tab.state().failed = Some(act::load_problem(problem));
            }
            Ok(())
        };
        let front = || chat.active().context("No page is open.");
        match command {
            BrowserCommand::Tab { id } => {
                ensure!(chat.tab(id).is_some(), "That tab is closed.");
                chat.set_active(id);
            }
            BrowserCommand::CloseTab { id } => {
                if let Some(tab) = chat.tab(id) {
                    chat.close_tab(&tab).await;
                }
            }
            BrowserCommand::NewTab => {
                chat.new_tab().await?;
            }
            BrowserCommand::Go { url } => {
                let url = act::address(&url)?;
                let tab = match chat.active() {
                    Some(tab) => tab,
                    None => chat.new_tab().await?,
                };
                navigate(&tab, &url).await?;
            }
            BrowserCommand::Back | BrowserCommand::Forward => {
                let tab = front()?;
                let history = chat.engine.cdp.call(Some(&tab.session), "Page.getNavigationHistory", json!({})).await?;
                let step = if command == BrowserCommand::Back { -1 } else { 1 };
                let index = usize::try_from(history["currentIndex"].as_i64().unwrap_or(0) + step).ok();
                if let Some(entry) = index.and_then(|index| history["entries"].get(index)) {
                    chat.engine.cdp.call(Some(&tab.session), "Page.navigateToHistoryEntry", json!({ "entryId": entry["id"] })).await?;
                }
            }
            BrowserCommand::Reload => {
                chat.engine.cdp.call(Some(&front()?.session), "Page.reload", json!({})).await?;
            }
            BrowserCommand::Dialog { accept, text } => {
                let tab = front()?;
                let session = tab.state().dialog.as_ref().map(|dialog| dialog.session.clone());
                if let Some(session) = session {
                    let mut params = json!({ "accept": accept });
                    if let Some(text) = text {
                        params["promptText"] = json!(text);
                    }
                    chat.engine.cdp.call(Some(&session), "Page.handleJavaScriptDialog", params).await?;
                }
            }
            BrowserCommand::Take | BrowserCommand::Release | BrowserCommand::Stop | BrowserCommand::Close => {}
        }
        slot.touch();
        Ok(())
    }

    /// The user's own mouse and keys, in order.
    pub(crate) async fn input(&self, thread_id: ThreadId, events: Vec<BrowserInput>) -> Result<()> {
        let slot = self.known_slot(thread_id).context("This chat has no browser open.")?;
        ensure!(events.len() <= MAX_EVENTS, "Send at most {MAX_EVENTS} events at once.");
        ensure!(locked(&slot.live).user_drives, "Take control first.");
        let chat = slot.chat().context("This chat has no browser open.")?;
        let tab = chat.active().context("No page is open.")?;
        slot.used();
        locked(&slot.live).watched = Some(Instant::now());
        let page = Page { tab: &tab, cdp: &chat.engine.cdp };
        let device = tab.state().device;
        let place = |x: f64, y: f64| (x.clamp(0.0, 1.0) * f64::from(device.width), y.clamp(0.0, 1.0) * f64::from(device.height));
        let mut pressed = false;
        for event in events {
            if tab.state().dialog.is_some() {
                break;
            }
            let done = match event {
                BrowserInput::Pointer { phase, x, y, button, count } => {
                    let (x, y) = place(x, y);
                    let button = match button.as_deref() {
                        Some("right") => "right",
                        Some("middle") => "middle",
                        _ => "left",
                    };
                    let count = count.unwrap_or(1).clamp(1, 3);
                    match phase {
                        BrowserPointer::Move => {
                            let held = locked(&slot.live).held_button.is_some();
                            page.mouse("mouseMoved", x, y, if held { button } else { "none" }, 0, 0).await
                        }
                        BrowserPointer::Down => {
                            locked(&slot.live).held_button = Some((x, y, button));
                            page.mouse("mousePressed", x, y, button, count, 0).await
                        }
                        BrowserPointer::Up => {
                            locked(&slot.live).held_button = None;
                            pressed = true;
                            page.mouse("mouseReleased", x, y, button, count, 0).await
                        }
                    }
                }
                BrowserInput::Wheel { x, y, dx, dy } => {
                    let (x, y) = place(x, y);
                    page.wheel(x, y, dx.clamp(-4000.0, 4000.0), dy.clamp(-4000.0, 4000.0)).await
                }
                BrowserInput::Text { text } => {
                    let length = text.chars().count();
                    ensure!(length <= MAX_TEXT, "That is too much text at once: a paste holds up to 100,000 characters.");
                    // Lines and tabs in one go come from a paste or an input method too.
                    if length > TYPED || text.contains(char::is_control) { page.insert(&text).await } else { type_text(&page, &text).await }
                }
                BrowserInput::Key { key } => {
                    let (modifiers, key) = policy::chord(&key)?;
                    match policy::clipboard(modifiers, &key) {
                        Some(policy::Clipboard::Paste) if !chat.may_paste() => continue,
                        Some(policy::Clipboard::Copy) => chat.copied(),
                        _ => {}
                    }
                    pressed |= key.key == "Tab" || key.key == "Enter";
                    page.press_key(modifiers, &key).await
                }
            };
            if let Err(error) = done {
                // A press that opens a dialog or closes its tab did what it should.
                if tab.state().dialog.is_some() || tab.state().closed {
                    break;
                }
                return Err(error);
            }
        }
        if pressed {
            let typing =
                page.focused().await.ok().flatten().filter(|(_, facts)| facts.editable).map(|(_, facts)| match facts.secret.as_deref() {
                    Some("password") => BrowserTyping::Secret,
                    _ => BrowserTyping::Text,
                });
            let changed = std::mem::replace(&mut locked(&slot.live).typing, typing) != typing;
            if changed {
                slot.touch();
            }
        }
        Ok(())
    }
}

fn view(slot: &Slot, chat: &Chat, rev: u64) -> BrowserView {
    let front = chat.active();
    let tabs = chat
        .tabs()
        .iter()
        .map(|tab| {
            let state = tab.state();
            BrowserTab { id: tab.id, url: state.url.clone(), title: state.title.clone(), loading: state.loading }
        })
        .collect();
    let (device, problem, dialog, (can_go_back, can_go_forward)) = match &front {
        Some(tab) => {
            let state = tab.state();
            let problem = if state.crashed { Some("This page crashed.".to_owned()) } else { state.failed.clone() };
            (
                state.device,
                problem,
                state.dialog.as_ref().map(|dialog| BrowserDialog { kind: dialog.kind.clone(), message: dialog.message.clone() }),
                state.history,
            )
        }
        None => Default::default(),
    };
    let live = locked(&slot.live);
    BrowserView {
        rev,
        tabs,
        active: front.map(|tab| tab.id),
        driver: if live.user_drives { BrowserDriver::User } else { BrowserDriver::Agent },
        busy: live.busy,
        // While the user drives, the agent is out either way.
        stopped: live.stopped && !live.user_drives,
        hand_over: live.hand_over.clone(),
        action: live.action.clone(),
        point: live.point,
        width: device.width,
        height: device.height,
        touch: device.mobile,
        can_go_back,
        can_go_forward,
        problem,
        dialog,
        typing: live.typing,
    }
}

fn sent(picture: Picture) -> BrowserPicture {
    BrowserPicture { seq: picture.seq, media_type: "image/jpeg".into(), data: picture.data, captured_at: picture.at }
}
