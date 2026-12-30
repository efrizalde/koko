//! One agent call: opening, reading, acting, pictures and scripts.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use url::Url;

use super::digest::{self, FrameKey, Known, Snapshot, View};
use super::engine::{Device, Site, THIS_COMPUTER, Tab, clip, locked};
use super::guard::{Place, place_of_host};
use super::page::{Aim, Aimed, DialogOpen};
use super::policy::{self, Facts, Stakes};
use super::secret::{SecretAnswer, SecretAsk, SecretKind};
use super::tools::{
    self, ActArgs, Answer, Go, OpenArgs, Output, ReadArgs, ScriptArgs, Scroll, ShotArgs, Step, TabRef, Theme, What, from_page,
};
use super::words::Says;
use super::{Ask, MAX_PASSWORDS, Run, STOPPED};

const MAX_STEPS: usize = 20;
const REPEAT_LIMIT: usize = 3;
/// A page that asks for the same thing again this soon did not take the answer.
const ASKED_AGAIN: Duration = Duration::from_secs(3 * 60);
const LOAD_WAIT: Duration = Duration::from_secs(15);
const SCREENSHOT_EDGE: f64 = 1280.0;
const FULL_PAGE_EDGE: f64 = 2400.0;
const FULL_PAGE_HEIGHT: f64 = 12_000.0;
const TEXT_CHARS: usize = 20_000;

/// How a screenshot maps to the page: its corner in the document and its scale.
#[derive(Debug, Clone)]
pub(super) struct Shot {
    left: f64,
    top: f64,
    scale: f64,
    epoch: u64,
    hash: [u8; 32],
}

#[derive(Deserialize)]
struct Screen {
    view: [f64; 2],
    scroll: [f64; 4],
}

/// What pressing an element can set off, by itself or by what lies in its middle.
fn press_stakes(aim: &Aim, local: bool) -> Stakes {
    policy::stakes(&aim.facts, local).max(policy::stakes(&aim.under, local))
}

/// A press in the words of its question: what the user would see there, not only what the page calls it.
fn deed(aim: &Aim, name: &str, local: bool) -> String {
    let inner = policy::stakes(&aim.under, local) > policy::stakes(&aim.facts, local);
    let facts = if inner { &aim.under } else { &aim.facts };
    let seen = if facts.words.is_empty() { &facts.drawn } else { &facts.words };
    let shown = if seen.is_empty() || facts.name.contains(seen.as_str()) { quoted(&facts.name) } else { quoted(seen) };
    if facts.role == "switch" && !inner {
        return format!("Turn {} {name}", if facts.checked { "off" } else { "on" });
    }
    if facts.name.is_empty() && seen.is_empty() {
        return "Press a button that has no name".into();
    }
    match (inner, shown == name) {
        (true, _) => format!("Press {shown} in {name}"),
        (false, true) => format!("Press {name}"),
        (false, false) => format!("Press {shown}, which the page calls {name}"),
    }
}

const CHANGED: &str = "the page changed while waiting for the user. Read it again";

/// Whether a press still does what the user was asked about.
fn same_deed(now: &Facts, then: &Facts) -> bool {
    now.name == then.name
        && now.words == then.words
        && now.checked == then.checked
        && now.default == then.default
        && policy::stakes(now, false) == policy::stakes(then, false)
}

impl Run<'_> {
    pub(super) async fn dispatch(&mut self, name: &str, arguments: Value) -> Result<Output> {
        match name {
            "koko_browser_open" => self.open(tools::parse(arguments, tools::OPEN_USAGE)?).await,
            "koko_browser_read" => self.read(tools::parse(arguments, tools::READ_USAGE)?).await,
            "koko_browser_act" => self.act(tools::parse(tools::forgiving(arguments), tools::ACT_USAGE)?).await,
            "koko_browser_screenshot" => self.screenshot(tools::parse(arguments, tools::SHOT_USAGE)?).await,
            "koko_browser_script" => self.script(tools::parse(arguments, tools::SCRIPT_USAGE)?).await,
            _ => bail!("unknown browser tool: {name}"),
        }
    }

    /// The tab a call is about, brought to the front.
    fn tab(&self, wanted: Option<&TabRef>) -> Result<Arc<Tab>> {
        let tab = match wanted {
            Some(wanted) => {
                wanted.id().and_then(|id| self.chat.tab(id)).ok_or_else(|| anyhow!("There is no such tab. {}", self.tab_list()))?
            }
            None => self.chat.active().context("No page is open. Open one with koko_browser_open {\"url\":\"…\"}.")?,
        };
        self.chat.set_active(tab.id);
        Ok(tab)
    }

    fn tab_list(&self) -> String {
        let front = self.chat.active().map(|tab| tab.id);
        let lines: Vec<String> = self
            .chat
            .tabs()
            .iter()
            .map(|tab| {
                let state = tab.state();
                format!(
                    "t{}{} \"{}\" {}",
                    tab.id,
                    if Some(tab.id) == front { " (in front)" } else { "" },
                    clip(&state.title, 80),
                    clip(&state.url, 160)
                )
            })
            .collect();
        if lines.is_empty() { "No tabs are open.".into() } else { format!("Open tabs:\n{}", lines.join("\n")) }
    }

    // ---- open ----

    async fn open(&mut self, args: OpenArgs) -> Result<Output> {
        if let Some(reason) = args.hand_over.as_deref().map(str::trim).filter(|reason| !reason.is_empty()) {
            return self.hand_over(&clip(reason, 200)).await;
        }
        if let Some(close) = &args.close {
            let tabs = if close.is_all() { self.chat.tabs() } else { vec![self.tab(Some(close))?] };
            for tab in &tabs {
                self.chat.close_tab(tab).await;
                self.agent.refs.forget_tab(tab.id);
                self.agent.seen.remove(&tab.id);
            }
            self.slot.show(if tabs.len() == 1 { "Closed a tab".into() } else { "Closed the tabs".into() }, None);
            return Ok(Output::text(format!("Closed. {}", self.tab_list())));
        }
        let address = match (&args.url, &args.file) {
            (Some(_), Some(_)) => bail!("Pass url or file, not both."),
            (Some(url), None) => Some(address(url)?),
            (None, Some(file)) => Some(Url::parse(&self.ctx.workspace.page(file)?)?),
            (None, None) => None,
        };
        if let Some(url) = &address {
            // Asked before anything loads: a refused site sees no request at all.
            self.permit_url(url).await?;
            self.permit_address(url).await?;
        }
        ensure!(
            address.is_some() || args.tab.is_some() || args.go.is_some() || args.size.is_some() || args.theme.is_some() || args.new_tab,
            "Say what to open.\n\n{}",
            tools::OPEN_USAGE
        );
        let device = self.chat.active().map(|tab| tab.state().device);
        let tab = match (&args.tab, args.new_tab || self.chat.active().is_none()) {
            (Some(_), false) => self.tab(args.tab.as_ref())?,
            (_, true) => {
                let tab = self.chat.new_tab().await?;
                if let Some(device) = device {
                    tab.state().device = device;
                    self.chat.engine.emulate(&tab.session, device);
                }
                tab
            }
            (None, false) => self.tab(None)?,
        };
        if args.size.is_some() || args.theme.is_some() {
            let device = resized(tab.state().device, args.size.as_deref(), args.theme)?;
            tab.state().device = device;
            self.chat.engine.emulate(&tab.session, device);
        }
        let started = Instant::now();
        if let Some(url) = &address {
            self.slot.show(format!("Opened {}", clip(&shown(url), 80)), None);
            self.navigate(&tab, "Page.navigate", json!({ "url": url.as_str() })).await?;
        } else if let Some(go) = args.go {
            self.go(&tab, go).await?;
        }
        let tab = self.settle(tab, started, LOAD_WAIT, 120).await?;
        self.glance(&tab, digest::GLANCE_ROWS).await
    }

    async fn go(&mut self, tab: &Arc<Tab>, go: Go) -> Result<()> {
        if go == Go::Reload {
            self.slot.show("Reloaded the page".into(), None);
            return self.navigate(tab, "Page.reload", json!({ "ignoreCache": true })).await;
        }
        let history = self.page(tab).call("Page.getNavigationHistory", json!({})).await?;
        let index = history["currentIndex"].as_i64().unwrap_or(0) + if go == Go::Back { -1 } else { 1 };
        let entry = usize::try_from(index).ok().and_then(|index| history["entries"].get(index)).cloned();
        let entry = entry
            .filter(|entry| entry["url"] != "about:blank")
            .with_context(|| if go == Go::Back { "There is no page to go back to." } else { "There is no page to go forward to." })?;
        if let Ok(url) = Url::parse(entry["url"].as_str().unwrap_or_default()) {
            self.permit_url(&url).await?;
        }
        self.slot.show(if go == Go::Back { "Went back".into() } else { "Went forward".into() }, None);
        self.navigate(tab, "Page.navigateToHistoryEntry", json!({ "entryId": entry["id"] })).await
    }

    /// Start a navigation and answer what comes up before its page arrives: a redirect to a site the user has to allow.
    async fn navigate(&mut self, tab: &Arc<Tab>, method: &str, params: Value) -> Result<()> {
        let done = self.arrive(tab, method, params).await;
        *locked(&self.chat.opening) = None;
        done
    }

    async fn arrive(&mut self, tab: &Arc<Tab>, method: &str, params: Value) -> Result<()> {
        tab.state().failed = None;
        let engine = self.chat.engine.clone();
        let mut call = Box::pin(engine.cdp.call_within(Some(&tab.session), method, params, Duration::from_secs(120)));
        let deadline = Instant::now() + LOAD_WAIT.min(self.time_left());
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            tokio::select! {
                biased;
                answer = &mut call => {
                    let answer = answer?;
                    let Some(problem) = answer["errorText"].as_str().filter(|text| !text.is_empty()) else { return Ok(()) };
                    let refused = self.refusals(tab);
                    if !refused.is_empty() {
                        bail!("{}", refused.join("\n"));
                    }
                    bail!("{}", load_problem(problem));
                }
                true = tab.until(left, |state| state.held.is_some() || state.closed || state.dialog.is_some()) => {
                    if tab.state().held.is_none() {
                        return Ok(());
                    }
                    self.answer_held(tab).await?;
                }
                () = tokio::time::sleep(left) => bail!("The site did not answer in {} s.", LOAD_WAIT.as_secs()),
            }
        }
    }

    /// The page wants to go to a site the user has not allowed yet: ask, and open it or stay.
    async fn answer_held(&mut self, tab: &Arc<Tab>) -> Result<()> {
        let Some(held) = tab.state().held.take() else { return Ok(()) };
        let asked = self.permit(Ask::Site, &held.site, format!("Follow the page to {}", clip(&held.url, 160))).await;
        self.chat.engine.release(&self.chat, &held, asked.is_ok());
        asked
    }

    /// Wait until the page is done with what just happened: a navigation, data it fetched, its redraws. Returns the tab
    /// in front, which is another one when the page opened a window or closed itself.
    async fn settle(&mut self, tab: Arc<Tab>, since: Instant, limit: Duration, still: u64) -> Result<Arc<Tab>> {
        let deadline = Instant::now() + limit.min(self.time_left());
        let mut tab = tab;
        loop {
            if let Some(front) = self.chat.active()
                && front.id != tab.id
                && (tab.state().closed || front.opener == Some(tab.id))
            {
                tab = front;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if tab.state().held.is_some() {
                self.answer_held(&tab).await?;
                continue;
            }
            {
                let state = tab.state();
                let closed = state.closed;
                if left.is_zero() || closed || state.dialog.is_some() || state.crashed {
                    drop(state);
                    if closed && self.chat.active().is_some_and(|front| front.id != tab.id) {
                        continue;
                    }
                    return Ok(tab);
                }
            }
            if tab.state().loading {
                tab.until(left, |state| !state.loading || state.held.is_some() || state.closed || state.dialog.is_some() || state.crashed)
                    .await;
                continue;
            }
            let epoch = tab.state().epoch;
            // Data the page asked for usually changes it; give that a moment, not forever.
            tab.until(left.min(Duration::from_millis(2500)), |state| {
                !Tab::loading_data(state, since) || state.loading || state.held.is_some() || state.dialog.is_some() || state.closed
            })
            .await;
            let quiet = async {
                let main = self.page(&tab).main_ready().await?;
                self.page(&tab).run::<bool>(&main, "quiet", &[json!(still), json!(still * 8)]).await
            };
            let quiet = tokio::time::timeout(left.min(Duration::from_secs(3)), quiet).await;
            let state = tab.state();
            let moved = state.epoch != epoch || state.loading || state.held.is_some();
            // Answers that came in during the pause may have set off more.
            if !moved && (!matches!(quiet, Ok(Ok(true))) || !Tab::loading_data(&state, since)) {
                drop(state);
                if self.chat.active().is_none_or(|front| front.id == tab.id || front.opener != Some(tab.id)) {
                    return Ok(tab);
                }
            }
        }
    }

    // ---- what the page says ----

    /// Read the tab and keep the read, dropping references of a page that is gone.
    async fn look(&mut self, tab: &Tab) -> Result<Snapshot> {
        let page = self.page(tab).snapshot().await?;
        if self.agent.seen.get(&tab.id).is_some_and(|seen| seen.epoch != page.epoch) {
            self.agent.refs.forget_tab(tab.id);
        }
        self.agent.seen.insert(tab.id, page.clone());
        self.agent.learned.page(tab.site_of(&tab.target).map(|site| site.name), page.rows.iter().filter_map(|row| row.href.as_deref()));
        tab.state().title = clip(&page.title, 160);
        Ok(page)
    }

    fn header(&self, tab: &Tab, page: &Snapshot) -> String {
        let state = tab.state();
        let status = state.requests.iter().rev().find(|(_, request)| request.kind == "Document").and_then(|(_, request)| request.status);
        let mut line = format!("t{} \"{}\" {}", tab.id, clip(&page.title, 100), clip(&page.url, 200));
        if let Some(status) = status.filter(|status| *status >= 400) {
            line.push_str(&format!(" · the server answered {status}"));
        }
        if state.loading {
            line.push_str(" · still loading");
        }
        line.push_str(&page.position());
        if page.human_check() {
            line.push_str("\nHuman verification requested. Ask the user with koko_browser_open {\"hand_over\":\"Complete the human check, then select Hand back.\"}. Do not solve it yourself.");
        }
        line
    }

    /// The page after it was opened: where it is, what happened, and its first lines.
    async fn glance(&mut self, tab: &Arc<Tab>, rows: usize) -> Result<Output> {
        let mut output = Output::default();
        if self.push_dialog(tab, &mut output) {
            return Ok(output);
        }
        let page = self.look(tab).await?;
        output.push(self.header(tab, &page));
        output.push(self.events(tab));
        let (lines, matched) = digest::render(tab.id, &page, &mut self.agent.refs, &View { query: None, limit: rows, offset: 0 });
        self.push_lines(&mut output, &page, lines, matched, 0);
        Ok(output)
    }

    fn push_lines(&self, output: &mut Output, page: &Snapshot, lines: Vec<String>, matched: usize, offset: usize) {
        if lines.is_empty() {
            output.push(if matched > 0 {
                format!("There are {matched} lines; offset is past the last.")
            } else if page.rows.is_empty() {
                "The page shows no controls or text. It may draw on a canvas: take a koko_browser_screenshot.".into()
            } else {
                "Nothing on the page matches.".into()
            });
            return;
        }
        let end = offset + lines.len();
        output.push(from_page(&lines.join("\n")));
        if end < matched {
            output.push(format!(
                "Lines {}-{end} of {matched}. Read on with koko_browser_read {{\"offset\":{end}}}, or narrow it with query.",
                offset + 1
            ));
        }
        if page.truncated {
            output.push("The page is very long; its end is not listed. Use koko_browser_read {\"what\":\"text\",\"query\":\"…\"} to find something in it.");
        }
    }

    /// Say that a dialog is up. Nothing else on the page answers until it is dealt with.
    fn push_dialog(&self, tab: &Tab, output: &mut Output) -> bool {
        let state = tab.state();
        let Some(dialog) = &state.dialog else { return false };
        output.push(format!(
            "t{} shows a {} dialog and waits. Answer it with koko_browser_act {{\"steps\":[{{\"dialog\":\"accept\"}}]}} or \"dismiss\".",
            tab.id, dialog.kind
        ));
        output.push(from_page(&dialog.message));
        true
    }

    fn refusals(&self, tab: &Tab) -> Vec<String> {
        let mut said = std::mem::take(&mut tab.state().notes);
        said.extend(locked(&self.chat.reach).take_refusals().into_iter().map(|reason| format!("A request was blocked: {reason}.")));
        said.truncate(8);
        said
    }

    /// What happened since the last look that the page's lines do not show.
    fn events(&mut self, tab: &Tab) -> String {
        let mut said = self.refusals(tab);
        let state = tab.state();
        if state.crashed {
            said.push("The page crashed. Open it again.".into());
        }
        let errors: Vec<_> = state.console.iter().filter(|line| line.level == "error").collect();
        let total = state.errors;
        let told = self.agent.errors_told.insert(tab.id, total).unwrap_or(0).min(total);
        let new = (total - told).min(errors.len());
        if new > 0 {
            let shown: Vec<String> = errors[errors.len() - new..]
                .iter()
                .take(3)
                .map(|line| {
                    format!("{}{}", clip(&line.text, 240), line.place.as_ref().map(|place| format!(" ({place})")).unwrap_or_default())
                })
                .collect();
            said.push(format!("{new} new console error{}:", if new == 1 { "" } else { "s" }));
            said.push(from_page(&shown.join("\n")));
            if new > shown.len() {
                said.push("koko_browser_read {\"what\":\"console\"} shows them all.".into());
            }
        }
        said.join("\n")
    }

    // ---- read ----

    async fn read(&mut self, args: ReadArgs) -> Result<Output> {
        if args.what == What::Tabs {
            return Ok(Output::text(self.tab_list()));
        }
        let tab = self.tab(args.tab.as_ref())?;
        let limit = args.limit.unwrap_or(digest::DEFAULT_ROWS).clamp(1, digest::MAX_ROWS);
        let query = args.query.as_deref().map(str::trim).filter(|query| !query.is_empty());
        match args.what {
            What::Console => return Ok(self.console(&tab, query, limit)),
            What::Network => return Ok(network(&tab, query, limit)),
            _ => {}
        }
        let tab = self.settle(tab, Instant::now(), Duration::from_secs(5), 60).await?;
        let mut output = Output::default();
        if self.push_dialog(&tab, &mut output) {
            return Ok(output);
        }
        self.slot.show("Read the page".into(), None);
        if args.what == What::Text {
            return self.article(&tab, query, args.offset).await;
        }
        let page = self.look(&tab).await?;
        output.push(self.header(&tab, &page));
        output.push(self.events(&tab));
        let (lines, matched) = digest::render(tab.id, &page, &mut self.agent.refs, &View { query, limit, offset: args.offset });
        self.push_lines(&mut output, &page, lines, matched, args.offset);
        Ok(output)
    }

    /// The page as running text, or the lines of it that match.
    async fn article(&mut self, tab: &Tab, query: Option<&str>, offset: usize) -> Result<Output> {
        self.agent.learned.page(tab.site_of(&tab.target).map(|site| site.name), []);
        let page = self.page(tab);
        let main = page.main_ready().await?;
        let mut text: String = page.run::<Option<String>>(&main, "text", &[json!({ "links": query.is_none() })]).await?.unwrap_or_default();
        for frame in self.agent.seen.get(&tab.id).map(|seen| seen.frames.clone()).unwrap_or_default().into_iter().skip(1) {
            if page.holds(&frame)
                && let Ok(Some(inner)) = page.run::<Option<String>>(&frame, "text", &[]).await
                && !inner.is_empty()
            {
                text.push_str("\n\n[frame]\n");
                text.push_str(&inner);
            }
        }
        if let Some(query) = query {
            let words: Vec<String> = query.to_lowercase().split_whitespace().map(str::to_owned).collect();
            let lines: Vec<&str> = text.lines().filter(|line| !line.trim().is_empty()).collect();
            let mut keep = vec![false; lines.len()];
            for (index, line) in lines.iter().enumerate() {
                let line = line.to_lowercase();
                if words.iter().all(|word| line.contains(word)) {
                    keep[index.saturating_sub(1)..(index + 2).min(lines.len())].fill(true);
                }
            }
            let mut found = String::new();
            for (index, line) in lines.iter().enumerate() {
                if keep[index] {
                    if index > 0 && !keep[index - 1] && !found.is_empty() {
                        found.push_str("…\n");
                    }
                    found.push_str(&clip(line, 600));
                    found.push('\n');
                }
            }
            text = found;
        }
        let title = tab.state().title.clone();
        let mut output = Output::text(format!("t{} \"{}\" {}", tab.id, clip(&title, 100), clip(&tab.state().url, 200)));
        let total = text.chars().count();
        if total == 0 {
            output.push(if query.is_some() { "Nothing in the page's text matches." } else { "The page has no text." });
            return Ok(output);
        }
        ensure!(offset < total, "The text has {total} characters; offset is past its end.");
        let part: String = text.chars().skip(offset).take(TEXT_CHARS).collect();
        output.push(from_page(&part));
        let end = offset + part.chars().count();
        if end < total {
            output.push(format!("Characters {offset}-{end} of {total}. Read on with \"offset\":{end}."));
        }
        Ok(output)
    }

    fn console(&mut self, tab: &Tab, query: Option<&str>, limit: usize) -> Output {
        let state = tab.state();
        let query = query.map(str::to_lowercase);
        let lines: Vec<String> = state
            .console
            .iter()
            .map(|line| {
                let place = line.place.as_ref().map(|place| format!(" ({place})")).unwrap_or_default();
                format!("{} {}{place} · {} ago", line.level, line.text, ago(line.at.elapsed()))
            })
            .filter(|line| query.as_ref().is_none_or(|query| line.to_lowercase().contains(query)))
            .collect();
        self.agent.errors_told.insert(tab.id, state.errors);
        if lines.is_empty() {
            return Output::text(if query.is_some() { "No console line matches." } else { "The console is empty." });
        }
        let skipped = lines.len().saturating_sub(limit);
        let mut output = Output::text(format!(
            "Console of t{}, oldest first{}",
            tab.id,
            if skipped > 0 { format!(", last {limit} of {}", lines.len()) } else { String::new() }
        ));
        output.push(from_page(&bounded(&lines[skipped..])));
        output
    }

    // ---- act ----

    async fn act(&mut self, args: ActArgs) -> Result<Output> {
        ensure!(!args.steps.is_empty(), "steps is empty.\n\n{}", tools::ACT_USAGE);
        ensure!(args.steps.len() <= MAX_STEPS, "Use at most {MAX_STEPS} steps per call.");
        for step in &args.steps {
            validate(step)?;
        }
        let asks = args.steps.iter().filter(|step| step.ask_password.is_some()).count();
        ensure!(asks <= MAX_PASSWORDS, "Use at most {MAX_PASSWORDS} ask_password steps per call.");
        let first = self.tab(args.tab.as_ref())?;
        let mut tab = first.clone();
        let needs_read = self.agent.seen.get(&tab.id).is_none_or(|seen| seen.epoch != tab.state().epoch);
        if needs_read && tab.state().dialog.is_none() {
            // The report compares with what the page was. References from before are dropped with their page.
            self.look(&tab).await?;
        }
        let before = self.agent.seen.get(&tab.id).cloned();
        let mut failed = false;
        for (index, step) in args.steps.iter().enumerate() {
            let number = index + 1;
            let signature = format!("{}:{}", tab.id, serde_json::to_string(step).unwrap_or_default());
            let result = if self.ctx.consent.cancelled().await {
                Err(anyhow!("the turn was interrupted"))
            } else if self.time_left() < Duration::from_secs(3) {
                Err(anyhow!("this call used its time; continue in a new one"))
            } else if self.agent.repeats.iter().filter(|past| **past == signature).count() >= REPEAT_LIMIT {
                Err(anyhow!(
                    "it already ran {REPEAT_LIMIT} times and changed nothing. Read the page or take a screenshot, and try another way"
                ))
            } else {
                self.step(&mut tab, step).await
            };
            match result {
                Ok(done) => self.agent.progress.push(format!("{number} {done}")),
                Err(error) => {
                    let left = args.steps.len() - number;
                    let rest = if left > 0 {
                        format!(" The {left} step{} after it did not run.", if left == 1 { "" } else { "s" })
                    } else {
                        String::new()
                    };
                    let error = error.to_string();
                    self.agent.progress.push(format!("{number} {} ✗ {}.{rest}", label(step), error.trim_end_matches('.')));
                    failed = true;
                    break;
                }
            }
        }
        if !failed && tab.state().dialog.is_none() {
            tab = self.linger(tab, before.as_ref()).await?;
        }
        // The page may close itself at any moment up to here; go on with the one behind it.
        let mut page = self.look(&tab).await;
        if page.is_err() && tab.state().closed {
            tab = self.settle(tab, Instant::now(), LOAD_WAIT, 60).await?;
            page = self.look(&tab).await;
        }
        let mut output = Output::text(self.agent.progress.join("\n"));
        if tab.id != first.id {
            // What the page before it had to say, which is why another is in front.
            let said = self.refusals(&first);
            output.push(if said.is_empty() { format!("t{} is in front now.", tab.id) } else { said.join("\n") });
        }
        if self.push_dialog(&tab, &mut output) {
            return Ok(output);
        }
        if tab.state().closed {
            output.push(format!("The tab closed. {}", self.tab_list()));
            return Ok(output);
        }
        let after = match page {
            Ok(after) => after,
            Err(error) => {
                output.push(self.events(&tab));
                output.push(format!("Could not read the page after the steps: {error}."));
                return Ok(output);
            }
        };
        let same = before.as_ref().filter(|before| before.epoch == after.epoch && tab.id == first.id);
        let events = self.events(&tab);
        let quiet = events.is_empty();
        output.push(events);
        let changed = match same {
            Some(before) => {
                let moved = before.url != after.url || before.title != after.title;
                let changes = digest::changes(tab.id, before, &after, &mut self.agent.refs);
                if moved || changes.len() > 25 || after.human_check() {
                    output.push(format!("Now at {}", self.header(&tab, &after)));
                }
                if changes.is_empty() {
                    if !moved {
                        output.push("Nothing on the page changed.");
                    }
                } else {
                    output.push("Changes:");
                    output.push(from_page(&changes.join("\n")));
                }
                moved || !changes.is_empty()
            }
            None => {
                output.push(format!("Now at {}", self.header(&tab, &after)));
                let (lines, matched) =
                    digest::render(tab.id, &after, &mut self.agent.refs, &View { query: None, limit: digest::GLANCE_ROWS, offset: 0 });
                self.push_lines(&mut output, &after, lines, matched, 0);
                true
            }
        };
        if changed || !quiet {
            self.agent.repeats.clear();
        } else if !failed {
            let steps = args.steps.iter().filter(|step| step.wait_for.is_none() && step.wait_ms.is_none() && step.wait_for_url.is_none());
            self.agent.repeats.extend(steps.map(|step| format!("{}:{}", tab.id, serde_json::to_string(step).unwrap_or_default())));
            let extra = self.agent.repeats.len().saturating_sub(64);
            self.agent.repeats.drain(..extra);
        }
        if args.screenshot {
            let picture = self.picture(&tab, ShotArgs::default()).await?;
            output.blocks.extend(picture.blocks);
        }
        tracing::debug!(target: "koko::browser", steps = args.steps.len(), elapsed_ms = self.started.elapsed().as_millis() as u64, "act finished");
        Ok(output)
    }

    /// When the steps seem to have done nothing, give the page a moment more: it may answer late, or be closing.
    async fn linger(&mut self, tab: Arc<Tab>, before: Option<&Snapshot>) -> Result<Arc<Tab>> {
        let said_why = !tab.state().notes.is_empty();
        let Some(before) = before.filter(|before| !said_why && before.epoch == tab.state().epoch) else { return Ok(tab) };
        let Ok(now) = self.page(&tab).snapshot().await else { return Ok(tab) };
        if now.url != before.url || now.title != before.title || !digest::changes(tab.id, before, &now, &mut self.agent.refs).is_empty() {
            return Ok(tab);
        }
        let since = Instant::now();
        tab.until(Duration::from_millis(250), |state| state.closed || state.loading || state.held.is_some() || state.dialog.is_some())
            .await;
        self.settle(tab, since, LOAD_WAIT, 60).await
    }

    /// Run one step and wait for the page. The answer is its line in the report.
    async fn step(&mut self, tab: &mut Arc<Tab>, step: &Step) -> Result<String> {
        let started = Instant::now();
        if let Some(text) = &step.if_present
            && !self.shows(tab, text).await?
        {
            return Ok(format!("{} skipped: \"{}\" does not show", label(step), clip(text, 60)));
        }
        if let Some(answer) = step.dialog {
            let line = self.answer_dialog(tab, answer, step.text.as_deref()).await?;
            *tab = self.settle(tab.clone(), started, LOAD_WAIT, 60).await?;
            return Ok(line);
        }
        ensure!(tab.state().dialog.is_none(), "{DialogOpen}");
        if let Some(ms) = step.wait_ms {
            tokio::time::sleep(Duration::from_millis(ms.min(10_000)).min(self.time_left())).await;
            return Ok(format!("{} ✓", label(step)));
        }
        if step.wait_for.is_some() || step.wait_for_url.is_some() {
            return self.wait(tab, step).await;
        }
        let line = match self.gesture(tab, step).await {
            Ok(line) => line,
            // The press itself put the dialog up: it worked, and the page now waits for an answer.
            Err(error) if error.is::<DialogOpen>() => format!("{} ✓", label(step)),
            Err(error) => return Err(error),
        };
        *tab = self.settle(tab.clone(), started, LOAD_WAIT, 60).await?;
        Ok(line)
    }

    async fn gesture(&mut self, tab: &Arc<Tab>, step: &Step) -> Result<String> {
        if let Some(target) = &step.press {
            return self.press(tab, target, step).await;
        }
        if let Some(at) = step.click_at {
            return self.click_at(tab, at, step).await;
        }
        if let Some(text) = &step.text {
            return self.type_text(tab, text, step).await;
        }
        if let Some(target) = &step.set {
            return self.set(tab, target, step).await;
        }
        if let Some(chord) = &step.key {
            return self.key(tab, chord, step).await;
        }
        if let Some(direction) = step.scroll {
            return self.scroll(tab, direction, step).await;
        }
        if let Some(target) = &step.hover {
            let (known, aim) = self.aim(tab, target).await?;
            self.show(tab, format!("Pointed at {}", quoted(&known.name)), Some(&aim));
            self.page(tab).mouse("mouseMoved", aim.x, aim.y, "none", 0, 0).await?;
            return Ok(format!("hover {target} {} ✓", quoted(&known.name)));
        }
        if let (Some(from), Some(to)) = (&step.drag, &step.to) {
            return self.drag(tab, from, to).await;
        }
        if let Some(files) = &step.upload {
            return self.upload(tab, files, step.into.as_deref()).await;
        }
        if let Some(boxes) = &step.ask_password {
            return self.ask_password(tab, boxes.all(), step.submit).await;
        }
        bail!("this step has no action")
    }

    /// The element a reference names, found again when the page drew it anew.
    fn known(&self, tab: &Tab, reference: &str) -> Result<(u32, Known)> {
        let number = digest::parse_ref(reference).with_context(|| format!("{reference} is not a reference like @12"))?;
        let known = self.agent.refs.get(number).filter(|known| known.tab == tab.id).cloned();
        Ok((number, known.with_context(|| format!("@{number} is not on this page. Read the page for its references"))?))
    }

    async fn aim(&mut self, tab: &Arc<Tab>, reference: &str) -> Result<(Known, Aim)> {
        let (number, mut known) = self.known(tab, reference)?;
        for attempt in 0..2 {
            match self.page(tab).aim(&known.element).await? {
                Aimed::At(aim) => return Ok((known, *aim)),
                Aimed::Gone if attempt == 0 => {
                    let page = self.page(tab).snapshot().await?;
                    let successor = page
                        .successor(&known)
                        .with_context(|| format!("@{number} {} is gone. Read the page again", quoted(&known.name)))?;
                    self.agent.refs.follow(number, successor.clone());
                    known.element = successor;
                }
                Aimed::Gone => break,
                Aimed::Hidden => {
                    bail!("@{number} {} is not visible now. Something may have to be opened or scrolled first", quoted(&known.name))
                }
                Aimed::Covered(cover, element) => {
                    let reference = element
                        .and_then(|element| self.agent.refs.of(tab.id, &element))
                        .map(|number| format!("@{number} "))
                        .unwrap_or_default();
                    let name = if cover.name.is_empty() { String::new() } else { format!(" {}", quoted(&cover.name)) };
                    bail!("@{number} {} is covered by {reference}{}{name}. Close or move that first", quoted(&known.name), cover.role);
                }
            }
        }
        bail!("@{number} {} keeps being redrawn. Read the page again", quoted(&known.name))
    }

    fn show(&self, tab: &Tab, action: String, aim: Option<&Aim>) {
        let device = tab.state().device;
        let point = aim.map(|aim| [aim.x / f64::from(device.width), aim.y / f64::from(device.height)]);
        self.slot.show(action, point.filter(|point| point.iter().all(|part| (0.0..=1.0).contains(part))));
    }

    fn site(&self, tab: &Tab, frame: &FrameKey) -> Site {
        // A page with no address of its own has nothing to protect it from, and nothing to vouch for it.
        tab.site_of(&frame.id).unwrap_or(Site { name: "this page".into(), place: Place::Public })
    }

    /// Ask, or refuse, before a gesture that leaves a mark. Returns whether the user was asked, during which the page went on.
    async fn weigh(&mut self, site: &Site, stakes: Stakes, action: String) -> Result<bool> {
        match stakes {
            Stakes::None => Ok(false),
            Stakes::Refuse(reason) => bail!("Koko does not do this: {reason}"),
            Stakes::Ask if self.ctx.permission_mode == koko_protocol::PermissionMode::FullAccess => Ok(false),
            Stakes::Ask if self.granted(&Ask::Act, &site.name) => Ok(false),
            Stakes::Ask => self.permit(Ask::Act, site, action).await.map(|()| true),
        }
    }

    async fn press(&mut self, tab: &Arc<Tab>, target: &str, step: &Step) -> Result<String> {
        let (known, aim) = self.aim(tab, target).await?;
        let name = quoted(&known.name);
        ensure!(!aim.facts.disabled, "{name} is disabled");
        ensure!(!aim.facts.file, "{name} is a file box. Use {{\"upload\":[\"path\"],\"into\":\"{target}\"}}");
        ensure!(!aim.facts.select, "{name} is a dropdown. Use {{\"set\":\"{target}\",\"value\":\"its label\"}}");
        let site = self.site(tab, &known.element.frame);
        ensure!(aim.facts.tag != "IFRAME", "{name} is a frame. Press something in it, or use click_at with a screenshot");
        let aim = self.weigh_press(tab, target, aim, &site).await?;
        let (button, count) = (step.button.map_or("left", tools::Button::as_str), step.count.unwrap_or(1).clamp(1, 3));
        self.show(
            tab,
            format!(
                "{} {name}",
                match (button, count) {
                    ("right", _) => "Right-clicked",
                    (_, 2) => "Double-clicked",
                    _ => "Pressed",
                }
            ),
            Some(&aim),
        );
        if Says::Copy.within(&aim.facts.name) {
            self.chat.copied();
        }
        self.page(tab).click(aim.x, aim.y, button, count, 0).await?;
        Ok(format!("press {target} {name} ✓"))
    }

    /// Ask, or refuse, before a press on an element. After a wait for the user its place is looked up again.
    async fn weigh_press(&mut self, tab: &Arc<Tab>, target: &str, aim: Aim, site: &Site) -> Result<Aim> {
        let action = deed(&aim, &quoted(&aim.facts.name), site.is_local());
        let asked = self.weigh(site, press_stakes(&aim, site.is_local()), action).await?;
        if !asked {
            return Ok(aim);
        }
        let (_, now) = self.aim(tab, target).await?;
        ensure!(same_deed(&now.facts, &aim.facts) && same_deed(&now.under, &aim.under), "{CHANGED}");
        Ok(now)
    }

    /// Ask, or refuse, before keys that leave a mark. After a wait for the user the same thing must still have the keyboard.
    async fn weigh_keys(&mut self, tab: &Arc<Tab>, site: &Site, stakes: Stakes, action: String) -> Result<()> {
        let held = if stakes == Stakes::Ask { self.page(tab).focused().await? } else { None };
        if self.weigh(site, stakes, action).await? {
            let now = self.page(tab).focused().await?;
            let same = held.zip(now).is_some_and(|((frame, then), (now, still))| now == frame && same_deed(&still, &then));
            ensure!(same, "{CHANGED}");
        }
        Ok(())
    }

    async fn click_at(&mut self, tab: &Arc<Tab>, [x, y]: [f64; 2], step: &Step) -> Result<String> {
        let shot = self.agent.shots.get(&tab.id).filter(|shot| shot.epoch == tab.state().epoch).cloned();
        let shot = shot.context("click_at needs a screenshot of this page first: its numbers are pixels in that picture")?;
        let (left, top) = (shot.left + x / shot.scale, shot.top + y / shot.scale);
        let main = self.page(tab).main_ready().await?;
        // A place of a full-page picture may be off the screen.
        let [x, y]: [f64; 2] = self.page(tab).run(&main, "reveal", &[json!(left), json!(top)]).await?;
        let (element, facts) = self.page(tab).at(x, y).await?.context("there is no page at that place")?;
        let site = self.site(tab, &element.frame);
        let what = if facts.name.is_empty() { "a place on the page".into() } else { quoted(&facts.name) };
        let deed = deed(&Aim { facts: facts.clone(), ..Default::default() }, &quoted(&facts.name), site.is_local());
        if self.weigh(&site, policy::stakes(&facts, site.is_local()), deed).await? {
            let now = self.page(tab).at(x, y).await?.filter(|(now, still)| now.frame == element.frame && same_deed(still, &facts));
            ensure!(now.is_some(), "the page changed while waiting for the user. Take a screenshot again");
        }
        let aim = Aim { x, y, ..Default::default() };
        self.show(tab, format!("Clicked {what}"), Some(&aim));
        self.page(tab).click(x, y, step.button.map_or("left", tools::Button::as_str), step.count.unwrap_or(1).clamp(1, 3), 0).await?;
        Ok(format!("{} on {what} ✓", label(step)))
    }

    async fn type_text(&mut self, tab: &Arc<Tab>, text: &str, step: &Step) -> Result<String> {
        let mut target = None;
        if let Some(into) = &step.into {
            let (known, aim) = self.aim(tab, into).await?;
            ensure!(!aim.facts.disabled, "{} is disabled", quoted(&known.name));
            let mut focused = "unfocusable".to_owned();
            if aim.facts.editable {
                focused = self.page(tab).run(&known.element.frame, "focusField", &[json!(known.element.id), json!(!step.append)]).await?;
            }
            let aim = if focused == "ok" {
                aim
            } else {
                let site = self.site(tab, &known.element.frame);
                self.weigh_press(tab, into, aim, &site).await?
            };
            self.show(tab, format!("Typed “{}”", clip(if aim.facts.secret.is_some() { "•••" } else { text }, 40)), Some(&aim));
            if focused == "ok" {
                target = Some((known.element.clone(), aim.facts));
            } else {
                // A drawn field takes the keyboard once it is pressed.
                self.page(tab).click(aim.x, aim.y, "left", 1, 0).await?;
            }
        }
        let (frame, facts) = match &target {
            Some((element, facts)) => (element.frame.clone(), facts.clone()),
            None => self.page(tab).focused().await?.context("nothing on the page takes text now. Name the field with into")?,
        };
        let site = self.site(tab, &frame);
        if let Some(reason) = policy::secret_refusal(facts.secret.as_deref(), site.is_local()) {
            bail!("{reason}");
        }
        // On a button, a space or a new line is a press.
        let presses = !facts.editable && text.contains([' ', '\n', '#']);
        let sends = || format!("Send “{}” from {}", clip(text, 80), field(&facts));
        let mut stakes = Stakes::None;
        if step.submit || presses {
            stakes = policy::enter_stakes(&facts, site.is_local());
            if presses && text.contains('#') && !site.is_local() {
                stakes = stakes.max(Stakes::Ask);
            }
        }
        let leaks = !site.is_local() && !self.trusts(&site) && self.agent.learned.in_text(&site.name, text);
        let action =
            if leaks && stakes == Stakes::None { format!("Type “{}” into {}", clip(text, 120), field(&facts)) } else { sends() };
        self.weigh_keys(tab, &site, if leaks { stakes.max(Stakes::Ask) } else { stakes }, action).await?;
        if leaks {
            self.agent.learned.trust(&site.name);
        }
        if !facts.editable && target.is_none() {
            // Games and drawn editors listen to keys, not to a field.
            self.page(tab).type_keys(text).await?;
        } else if text.is_empty() {
            self.page(tab).press_key(0, &policy::Key::delete()).await?;
        } else {
            self.page(tab).insert(text).await?;
            if let Some((element, _)) = &target
                && facts.secret.is_none()
                && self.page(tab).value(element).await.is_some_and(|now| now.is_empty())
            {
                // The field threw the text away: it only listens to keys, where a new line is Enter.
                if text.contains('\n') && !step.submit {
                    self.weigh_keys(tab, &site, policy::enter_stakes(&facts, site.is_local()), sends()).await?;
                }
                self.page(tab).type_keys(text).await?;
            }
        }
        if step.submit {
            self.page(tab).press_key(0, &policy::Key::enter()).await?;
        }
        let mut line = format!(
            "type \"{}\"{}{} ✓",
            clip(text, 40),
            step.into.as_ref().map(|into| format!(" into {into} {}", field(&facts))).unwrap_or_default(),
            if step.submit { " and Enter" } else { "" }
        );
        if let Some((element, _)) = target.filter(|_| facts.secret.is_none() && !step.submit && !step.append)
            && let Some(now) = self.page(tab).value(&element).await
            && normal(&now) != normal(text)
        {
            line.push_str(&format!(", and the field now holds \"{}\"", clip(&now, 80)));
        }
        Ok(line)
    }

    /// Have the user type a password or a one-time code into Koko's private card, and put it in the page. The agent hears
    /// that it is there. Two boxes are a new password and its repetition.
    async fn ask_password(&mut self, tab: &Arc<Tab>, boxes: &[String], submit: bool) -> Result<String> {
        let mut found = Vec::new();
        for reference in boxes {
            let (known, aim) = self.aim(tab, reference).await?;
            ensure!(!aim.facts.disabled, "{} is disabled", quoted(&known.name));
            found.push((known.element, aim.facts));
        }
        let (first, facts) = found.first().cloned().context("name the box")?;
        let name = field(&facts);
        let kind = SecretKind::of(facts.secret.as_deref());
        ensure!(facts.secret.as_deref() != Some("card"), "{name}: {}", policy::secret_refusal(Some("card"), false).unwrap_or_default());
        let kind = kind.with_context(|| {
            format!(
                "{name} is not a box for a password or a one-time code. Type into it yourself, or let the user do it with koko_browser_open {{\"hand_over\":\"what to do\"}}"
            )
        })?;
        let together =
            found.iter().all(|(element, facts)| element.frame == first.frame && SecretKind::of(facts.secret.as_deref()) == Some(kind));
        ensure!(together, "the two boxes are not for the same {}", kind.noun());
        let address = tab.address_of(&first.frame.id).context("this page has no address, so the user cannot tell where it would go")?;
        let site = self.site(tab, &first.frame);
        ensure!(
            !site.is_local(),
            "this page is on this computer, where scripts could read it back. Type a test login yourself, or let the user do it with koko_browser_open {{\"hand_over\":\"Sign in\"}}"
        );
        let unencrypted = address.scheme() != "https";
        ensure!(
            !unencrypted || site.place == Place::Private,
            "the connection to {} is not encrypted, so Koko does not send a {} there. Open its https address",
            site.name,
            kind.noun()
        );
        if submit && let Stakes::Refuse(reason) = policy::enter_stakes(&facts, false) {
            bail!("Koko does not do this: {reason}");
        }
        let host = host_of(&address);
        let around = tab.address_of(&tab.target).map(|url| host_of(&url)).filter(|around| *around != host);
        let key = (host.clone(), kind, facts.name.clone());
        let attempt = self.agent.typed.get(&key).filter(|(_, at)| at.elapsed() < ASKED_AGAIN).map_or(1, |(times, _)| times + 1);
        self.show(tab, format!("Waiting for your {}", kind.noun()), None);
        let waited = Instant::now();
        let answer = self
            .ctx
            .consent
            .ask_secret(SecretAsk {
                kind,
                host: host.clone(),
                embedded_in: around,
                field: clip(&facts.name, 60),
                unencrypted,
                submits: submit,
                attempt,
            })
            .await?;
        // The user's time is not the call's.
        self.started += waited.elapsed();
        let secret = match answer {
            SecretAnswer::Typed(secret) => secret,
            SecretAnswer::Declined(reason) => bail!(
                "the user did not give a {} for {host}{}. Do not ask again; continue without it or ask them how to proceed",
                kind.noun(),
                reason.map(|reason| format!(" ({reason})")).unwrap_or_default()
            ),
            SecretAnswer::TimedOut => bail!("nobody typed the {} in time. Ask again only if the task still needs it", kind.noun()),
            SecretAnswer::Ended(message) => bail!("{}", message.trim_end_matches('.')),
        };
        // A pasted value often brings its line end along.
        let secret = secret.trim_end_matches(['\r', '\n']);
        ensure!(!secret.is_empty(), "the answer was empty");
        self.agent.typed.insert(key, (attempt, Instant::now()));
        // The page went on while the user typed: the value goes only where they were told it would.
        let mut targets = Vec::new();
        for reference in boxes {
            let (known, aim) = self.aim(tab, reference).await?;
            let same = tab.address_of(&known.element.frame.id).is_some_and(|now| now.origin() == address.origin())
                && SecretKind::of(aim.facts.secret.as_deref()) == Some(kind);
            ensure!(same, "{CHANGED}");
            targets.push((known.element, aim));
        }
        let page = self.page(tab);
        // A value the page already shows, such as a common word, cannot be told from the page's own text.
        let common = page.run::<bool>(&first.frame, "repeats", &[json!([secret])]).await.unwrap_or(false);
        if !common {
            self.slot.typed.add(kind, secret);
        }
        for (element, aim) in &targets {
            let split: Option<Vec<u64>> = page.run(&element.frame, "hide", &[json!(element.id), json!(kind.noun())]).await?;
            let split = split.with_context(|| format!("{name} is gone. Read the page again"))?;
            self.show(tab, format!("Filled in your {}", kind.noun()), Some(aim));
            if !split.is_empty() {
                for (c, id) in secret.chars().filter(|c| !c.is_whitespace()).zip(split) {
                    let _: String = page.run(&element.frame, "focusField", &[json!(id), json!(true)]).await?;
                    page.type_keys(c.encode_utf8(&mut [0; 4])).await?;
                }
                continue;
            }
            let focused: String = page.run(&element.frame, "focusField", &[json!(element.id), json!(true)]).await?;
            ensure!(focused == "ok", "{name} does not take text");
            page.insert(secret).await?;
            // A box that only listens to keys. A code can also have sent its form off by now.
            if page.run::<Option<bool>>(&element.frame, "filled", &[json!(element.id)]).await.ok().flatten() == Some(false) {
                page.type_keys(secret).await?;
            }
        }
        if submit {
            page.press_key(0, &policy::Key::enter()).await?;
        }
        Ok(format!(
            "ask password {} {name} ✓ the user typed it and Koko filled it in{}",
            boxes.join(", "),
            if submit { ", then pressed Enter" } else { "" }
        ))
    }

    async fn set(&mut self, tab: &Arc<Tab>, target: &str, step: &Step) -> Result<String> {
        let (known, aim) = self.aim(tab, target).await?;
        let name = quoted(&known.name);
        ensure!(!aim.facts.disabled, "{name} is disabled");
        if matches!(aim.facts.role.as_str(), "checkbox" | "radio" | "switch" | "menuitemcheckbox" | "menuitemradio") {
            let wanted = match &step.value {
                Value::Bool(on) => *on,
                Value::String(text) if matches!(text.to_lowercase().as_str(), "true" | "on" | "checked" | "yes") => true,
                Value::String(text) if matches!(text.to_lowercase().as_str(), "false" | "off" | "unchecked" | "no") => false,
                _ => bail!("{name} is a {}: its value is true or false", aim.facts.role),
            };
            if aim.facts.checked == wanted {
                return Ok(format!("set {target} {name} ✓ it was already {}", if wanted { "on" } else { "off" }));
            }
            ensure!(wanted || aim.facts.role != "radio", "{name} is one of several: set another of them instead");
            return self
                .press(tab, target, &Step::default())
                .await
                .map(|_| format!("set {target} {name} {} ✓", if wanted { "on" } else { "off" }));
        }
        let site = self.site(tab, &known.element.frame);
        if let Some(reason) = policy::secret_refusal(aim.facts.secret.as_deref(), site.is_local()) {
            bail!("{reason}");
        }
        let outcome: Value = self.page(tab).run(&known.element.frame, "setValue", &[json!(known.element.id), step.value.clone()]).await?;
        match (outcome["value"].as_str(), outcome["error"].as_str()) {
            (Some(now), _) => {
                self.show(tab, format!("Set {name} to “{}”", clip(now, 40)), Some(&aim));
                Ok(format!("set {target} {name} to \"{}\" ✓", clip(now, 80)))
            }
            (None, Some("typed")) if aim.facts.editable => {
                let text = step.value.as_str().map(str::to_owned).unwrap_or_else(|| step.value.to_string());
                self.type_text(tab, &text, &Step { into: Some(target.to_owned()), ..Default::default() }).await
            }
            (None, Some("typed")) => bail!("{name} is drawn by the page: press it, then press the choice you want"),
            (None, Some("gone") | None) => bail!("{name} is gone. Read the page again"),
            (None, Some(problem)) => bail!("{name}: {}", problem.trim_end_matches('.')),
        }
    }

    async fn key(&mut self, tab: &Arc<Tab>, chord: &str, step: &Step) -> Result<String> {
        let (modifiers, key) = policy::chord(chord)?;
        if let Some(on) = &step.on {
            let (known, _) = self.aim(tab, on).await?;
            let focused: String = self.page(tab).run(&known.element.frame, "focusField", &[json!(known.element.id), json!(false)]).await?;
            ensure!(focused == "ok", "{} does not take keys. Press it first", quoted(&known.name));
        }
        // With any modifier Enter still sends, as ctrl+Enter does in most message boxes.
        let sends = key.key == "Enter";
        let types = sends || (key.text.is_some() && modifiers & !policy::SHIFT == 0);
        // Pastes count as typing.
        let clipboard = policy::clipboard(modifiers, &key);
        let (pastes, copies) = (clipboard == Some(policy::Clipboard::Paste), clipboard == Some(policy::Clipboard::Copy));
        ensure!(!pastes || self.chat.may_paste(), "nothing was copied in this chat, so there is nothing to paste. Type the text instead");
        let deletes = policy::key_stakes(&key, false) == Stakes::Ask;
        if (types || pastes || copies || deletes)
            && let Some((frame, facts)) = self.page(tab).focused().await?
        {
            let site = self.site(tab, &frame);
            if !sends && let Some(reason) = policy::secret_refusal(facts.secret.as_deref(), site.is_local()) {
                bail!("{reason}");
            }
            if pastes && !site.is_local() && !self.trusts(&site) && self.agent.learned.in_paste(&site.name) {
                self.weigh_keys(tab, &site, Stakes::Ask, format!("Paste what was copied into {}", field(&facts))).await?;
                self.agent.learned.trust(&site.name);
            }
            if sends || (key.key == " " && !facts.editable) {
                let action = format!("Press {chord} in {}", field(&facts));
                self.weigh_keys(tab, &site, policy::enter_stakes(&facts, site.is_local()), action).await?;
            } else if deletes && !facts.editable {
                self.weigh_keys(tab, &site, policy::key_stakes(&key, site.is_local()), format!("Press {chord} on the page")).await?;
            }
        }
        if copies {
            self.chat.copied();
        }
        self.show(tab, format!("Pressed {}", clip(chord, 40)), None);
        self.page(tab).press_key(modifiers, &key).await?;
        Ok(format!("key {chord} ✓"))
    }

    async fn scroll(&mut self, tab: &Arc<Tab>, direction: Scroll, step: &Step) -> Result<String> {
        let (frame, id) = match &step.on {
            Some(on) => {
                let (_, known) = self.known(tab, on)?;
                (known.element.frame, json!(known.element.id))
            }
            None => (self.page(tab).main_ready().await?, Value::Null),
        };
        ensure!(self.page(tab).holds(&frame), "that part of the page is gone. Read the page again");
        let words = match direction {
            Scroll::Up => "up",
            Scroll::Down => "down",
            Scroll::Left => "left",
            Scroll::Right => "right",
        };
        let amount = if step.amount.is_null() { json!(1) } else { step.amount.clone() };
        let outcome: Value = self.page(tab).run(&frame, "scrollBy", &[id, json!(words), amount]).await?;
        ensure!(outcome.get("error").is_none(), "that element is gone. Read the page again");
        self.show(tab, format!("Scrolled {words}"), None);
        let at = outcome["at"].as_i64().unwrap_or(0);
        Ok(if outcome["moved"] == 0 {
            format!("scroll {words} ✓ it was already at the end")
        } else {
            format!("scroll {words} ✓ now {at}% through")
        })
    }

    async fn drag(&mut self, tab: &Arc<Tab>, from: &str, to: &str) -> Result<String> {
        let (start, held) = self.aim(tab, from).await?;
        let local = self.site(tab, &start.element.frame).is_local();
        ensure!(local || held.facts.secret.is_none(), "{} is for a secret, which agents never move", quoted(&start.name));
        let (end, over) = self.aim(tab, to).await?;
        let site = self.site(tab, &end.element.frame);
        let action = format!("Drag {} to {}", quoted(&start.name), quoted(&end.name));
        let stakes = policy::drop_stakes(&over.facts, site.is_local()).max(policy::drop_stakes(&over.under, site.is_local()));
        let asked = self.weigh(&site, stakes, action).await?;
        // Bringing the second into view may have moved the first.
        let (_, first) = self.aim(tab, from).await?;
        let (_, second) = self.aim(tab, to).await?;
        ensure!(!asked || (same_deed(&second.facts, &over.facts) && same_deed(&second.under, &over.under)), "{CHANGED}");
        let (_, check) = self.aim(tab, from).await?;
        ensure!((check.x - first.x).abs() < 2.0 && (check.y - first.y).abs() < 2.0, "they are too far apart to be on screen together");
        self.show(tab, format!("Dragged {}", quoted(&start.name)), Some(&second));
        self.page(tab).drag((first.x, first.y), (second.x, second.y)).await?;
        Ok(format!("drag {from} {} to {to} {} ✓", quoted(&start.name), quoted(&end.name)))
    }

    async fn upload(&mut self, tab: &Arc<Tab>, files: &[String], into: Option<&str>) -> Result<String> {
        ensure!(!files.is_empty() && files.len() <= 20, "name 1 to 20 files");
        let mut paths = Vec::new();
        for file in files {
            paths.push(self.ctx.workspace.file(file)?.to_str().context("the file's name is not text")?.to_owned());
        }
        let names = files.iter().map(|file| file.rsplit(['/', '\\']).next().unwrap_or(file).to_owned()).collect::<Vec<_>>().join(", ");
        let known = into.map(|into| self.known(tab, into)).transpose()?.map(|(_, known)| known);
        let frame = match &known {
            Some(known) => known.element.frame.clone(),
            None => self.page(tab).main_ready().await?,
        };
        let site = self.site(tab, &frame);
        if !site.is_local() && self.ctx.permission_mode != koko_protocol::PermissionMode::FullAccess {
            self.permit(Ask::Upload, &site, format!("Upload {}", clip(&names, 160))).await?;
        }
        self.slot.show(format!("Uploaded {}", clip(&names, 40)), None);
        let page = self.page(tab);
        let Some(known) = known else {
            page.upload_to_chooser(&paths).await?;
            return Ok(format!("upload {} ✓", clip(&names, 100)));
        };
        let facts: Option<Facts> = page.run(&known.element.frame, "facts", &[json!(known.element.id)]).await?;
        let facts = facts.context("the file box is gone. Read the page again")?;
        if facts.file {
            ensure!(paths.len() == 1 || facts.multiple, "{} takes one file", quoted(&known.name));
            page.upload(&known.element, &paths).await?;
        } else {
            // A button that opens a chooser: the browser hands the chooser to us instead of showing it.
            tab.state().chooser = None;
            let (known, aim) = self.aim(tab, into.unwrap_or_default()).await?;
            let aim = self.weigh_press(tab, into.unwrap_or_default(), aim, &site).await?;
            let page = self.page(tab);
            page.click(aim.x, aim.y, "left", 1, 0).await?;
            ensure!(
                tab.until(Duration::from_secs(3), |state| state.chooser.is_some()).await,
                "{} did not ask for a file",
                quoted(&known.name)
            );
            page.upload_to_chooser(&paths).await?;
        }
        Ok(format!("upload {} into {} ✓", clip(&names, 100), quoted(&known.name)))
    }

    async fn answer_dialog(&mut self, tab: &Arc<Tab>, answer: Answer, text: Option<&str>) -> Result<String> {
        // A dialog a step before this one set off may still be on its way.
        tab.until(Duration::from_millis(500), |state| state.dialog.is_some()).await;
        let dialog = tab.state().dialog.clone().context("no dialog is open")?;
        let accept = answer == Answer::Accept;
        let site = self.site(tab, &FrameKey { id: tab.root_of(&dialog.session), session: dialog.session.clone(), world: 0 });
        if accept {
            let action = format!("Agree to “{}”", clip(&dialog.message, 120));
            if self.weigh(&site, policy::agree_stakes(&dialog.message, "", site.is_local()), action).await? {
                let same = tab.state().dialog.as_ref().is_some_and(|now| now.message == dialog.message && now.session == dialog.session);
                ensure!(same, "{CHANGED}");
            }
        }
        self.slot.show(if accept { "Accepted the dialog".into() } else { "Dismissed the dialog".into() }, None);
        let mut params = json!({ "accept": accept });
        if let Some(text) = text {
            params["promptText"] = json!(text);
        }
        self.chat.engine.cdp.call(Some(&dialog.session), "Page.handleJavaScriptDialog", params).await?;
        tab.until(Duration::from_secs(2), |state| state.dialog.is_none()).await;
        Ok(format!("dialog {} ✓", if accept { "accept" } else { "dismiss" }))
    }

    /// Whether text shows anywhere on the page.
    async fn shows(&self, tab: &Arc<Tab>, text: &str) -> Result<bool> {
        let page = self.page(tab);
        let main = page.main_ready().await?;
        if page.run::<bool>(&main, "has", &[json!(text)]).await? {
            return Ok(true);
        }
        for frame in self.agent.seen.get(&tab.id).map(|seen| seen.frames.as_slice()).unwrap_or_default().iter().skip(1) {
            if page.holds(frame) && page.run::<bool>(frame, "has", &[json!(text)]).await.unwrap_or(false) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn wait(&mut self, tab: &mut Arc<Tab>, step: &Step) -> Result<String> {
        let limit = Duration::from_millis(step.timeout_ms.unwrap_or(8000).clamp(100, 30_000)).min(self.time_left());
        let deadline = Instant::now() + limit;
        loop {
            *tab = self
                .settle(tab.clone(), Instant::now(), deadline.saturating_duration_since(Instant::now()).min(Duration::from_secs(2)), 30)
                .await?;
            if tab.state().dialog.is_some() {
                bail!("{DialogOpen}");
            }
            let met = match (&step.wait_for, &step.wait_for_url) {
                // A page on its way out reads as an error; the next look sees its successor.
                (Some(text), _) => self.shows(tab, text).await.is_ok_and(|shows| shows != step.gone),
                (None, Some(part)) => tab.state().url.contains(part.as_str()),
                (None, None) => true,
            };
            if met {
                return Ok(format!("{} ✓", label(step)));
            }
            if Instant::now() >= deadline {
                bail!("it did not happen in {:.1} s", limit.as_secs_f64());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    // ---- screenshot ----

    async fn screenshot(&mut self, args: ShotArgs) -> Result<Output> {
        let tab = self.tab(args.tab.as_ref())?;
        let tab = self.settle(tab, Instant::now(), Duration::from_secs(5), 60).await?;
        let mut output = Output::default();
        if self.push_dialog(&tab, &mut output) {
            return Ok(output);
        }
        self.slot.show("Took a screenshot".into(), None);
        self.picture(&tab, args).await
    }

    async fn picture(&mut self, tab: &Arc<Tab>, args: ShotArgs) -> Result<Output> {
        let main = self.page(tab).main_ready().await?;
        self.agent.learned.page(tab.site_of(&tab.target).map(|site| site.name), []);
        let epoch = tab.state().epoch;
        let mut what = "what is on screen".to_owned();
        let (area, edge, beyond) = if let Some(of) = &args.of {
            let (_, known) = self.known(tab, of)?;
            let bounds = match self.page(tab).aim(&known.element).await? {
                Aimed::At(aim) => aim.bounds,
                // Covered or bare boxes are still worth a look.
                _ => self.page(tab).bounds(&known.element).await?,
            };
            let screen: Screen = self.page(tab).run(&main, "state", &[]).await?;
            what = format!("{of} {}", quoted(&known.name));
            let [left, top, width, height] = bounds;
            let (left, top) = ((left - 8.0).max(0.0) + screen.scroll[0], (top - 8.0).max(0.0) + screen.scroll[1]);
            ([left, top, width + 16.0, (height + 16.0).min(4000.0)], SCREENSHOT_EDGE, true)
        } else if let Some([x1, y1, x2, y2]) = args.region {
            let shot = self
                .agent
                .shots
                .get(&tab.id)
                .filter(|shot| shot.epoch == epoch)
                .context("region needs a screenshot of this page first: its numbers are pixels in that picture")?;
            ensure!(x2 > x1 && y2 > y1, "region is [left, top, right, bottom] with right > left and bottom > top");
            what = "part of the page".into();
            (
                [shot.left + x1 / shot.scale, shot.top + y1 / shot.scale, (x2 - x1) / shot.scale, (y2 - y1) / shot.scale],
                SCREENSHOT_EDGE,
                true,
            )
        } else {
            let screen: Screen = self.page(tab).run(&main, "state", &[]).await?;
            if args.full_page {
                let height = screen.scroll[3].min(FULL_PAGE_HEIGHT);
                what = if height < screen.scroll[3] {
                    format!("the first {height:.0} of {:.0} pixels of the page", screen.scroll[3])
                } else {
                    "the whole page".into()
                };
                ([0.0, 0.0, screen.view[0].max(screen.scroll[2]), height], FULL_PAGE_EDGE, true)
            } else {
                ([screen.scroll[0], screen.scroll[1], screen.view[0], screen.view[1]], SCREENSHOT_EDGE, false)
            }
        };
        let (data, scale) = self.covered(tab, self.page(tab).picture(area, edge, beyond)).await?;
        let hash: [u8; 32] = Sha256::digest(data.as_bytes()).into();
        let same = self.agent.shots.get(&tab.id).is_some_and(|shot| shot.hash == hash);
        self.agent.shots.insert(tab.id, Shot { left: area[0], top: area[1], scale, epoch, hash });
        let title = tab.state().title.clone();
        let mut output = Output::text(format!(
            "t{} \"{}\" · {what}, {:.0}x{:.0}{}. click_at and region use pixels of this picture.",
            tab.id,
            clip(&title, 80),
            area[2] * scale,
            area[3] * scale,
            if scale < 0.8 { ", shrunk to fit: pass region to see a part larger" } else { "" },
        ));
        if same {
            output.push("It looks exactly as in the previous screenshot, so the picture is not repeated.");
        } else {
            output.image(data);
        }
        output.push(self.events(tab));
        Ok(output)
    }

    /// Take a picture with the secrets on the page drawn as dots, or refuse when the page shows a password elsewhere.
    async fn covered<T>(&self, tab: &Tab, picture: impl Future<Output = Result<T>>) -> Result<T> {
        let page = self.page(tab);
        let frames = if tab.site_of(&tab.target).is_some_and(|site| site.is_local()) { Vec::new() } else { page.frames() };
        let passwords: Vec<String> = self.slot.typed.passwords().iter().map(|password| password.to_string()).collect();
        let args = [json!(passwords)];
        let shown = futures::future::join_all(frames.iter().map(|frame| page.run::<bool>(frame, "cover", &args))).await;
        let result = if shown.iter().any(|shown| matches!(shown, Ok(true))) {
            Err(anyhow!(
                "The page shows the password the user typed, so Koko takes no picture of it. Read it with koko_browser_read, which leaves it out."
            ))
        } else {
            picture.await
        };
        futures::future::join_all(frames.iter().map(|frame| page.run::<Value>(frame, "uncover", &[]))).await;
        result
    }

    // ---- script ----

    async fn script(&mut self, args: ScriptArgs) -> Result<Output> {
        let tab = self.tab(args.tab.as_ref())?;
        let tab = self.settle(tab, Instant::now(), Duration::from_secs(5), 30).await?;
        ensure!(tab.state().dialog.is_none(), "{DialogOpen}");
        let target = tab.target.clone();
        let site = tab.site_of(&target);
        ensure!(
            site.as_ref().is_some_and(Site::is_local),
            "Scripts run only on pages of this computer ({THIS_COMPUTER} or workspace files), not on {}.",
            site.map_or("a blank page".into(), |site| site.name)
        );
        self.slot.show("Ran a script".into(), None);
        let started = Instant::now();
        let limit = self.time_left().min(Duration::from_secs(30));
        let expression = format!("(async () => {{\n{}\n}})()", args.script);
        let answer = self
            .page(&tab)
            .evaluate(json!({ "expression": expression, "returnByValue": true, "awaitPromise": true, "userGesture": true }), limit)
            .await;
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) if error.is::<DialogOpen>() => {
                let mut output = Output::default();
                self.push_dialog(&tab, &mut output);
                return Ok(output);
            }
            Err(error) => return Err(error),
        };
        let mut output = Output::default();
        if let Some(problem) = answer.get("exceptionDetails") {
            let words = problem
                .pointer("/exception/description")
                .and_then(Value::as_str)
                .or_else(|| problem["text"].as_str())
                .unwrap_or("It threw.");
            output.push("The script failed:");
            output.push(from_page(&clip_lines(words, 2000)));
        } else {
            let result = &answer["result"];
            let words = match &result["value"] {
                Value::String(text) => text.clone(),
                Value::Null if result["type"] == "undefined" => "undefined".into(),
                Value::Null => result["description"].as_str().unwrap_or("null").to_owned(),
                value => value.to_string(),
            };
            output.push("Result:");
            output.push(from_page(&clip_lines(&words, TEXT_CHARS)));
        }
        let tab = self.settle(tab, started, Duration::from_secs(5), 30).await?;
        output.push(self.events(&tab));
        Ok(output)
    }

    // ---- hand over ----

    /// Let the user do a step themselves, and wait until they hand the browser back.
    async fn hand_over(&mut self, reason: &str) -> Result<Output> {
        let tab = self.chat.active().context("Open the page first, then hand it over.")?;
        if self.agent.handed_over.as_deref() != Some(reason) {
            locked(&self.slot.live).hand_over = Some(reason.to_owned());
            self.slot.touch();
            let site = tab.site_of(&tab.target).unwrap_or(Site { name: THIS_COMPUTER.into(), place: Place::Local });
            // The card waits for the user, who may also answer with Stop.
            let slot = self.slot.clone();
            let asked = tokio::select! {
                biased;
                why = slot.ended() => Err(anyhow!("{why}")),
                asked = self.permit(Ask::HandOver, &site, reason.to_owned()) => asked,
            };
            if asked.is_err() {
                locked(&self.slot.live).hand_over = None;
                self.slot.touch();
            }
            asked?;
            self.agent.handed_over = Some(reason.to_owned());
            super::live::take(&self.slot, &self.chat);
        }
        let limit = self.time_left();
        let mut changes = self.slot.changed.subscribe();
        let done = tokio::time::timeout(limit, async {
            while locked(&self.slot.live).user_drives {
                if changes.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        })
        .await
        .is_ok();
        ensure!(!locked(&self.slot.live).stopped, "{STOPPED}");
        ensure!(done, "The user has the browser and is still on it. Make this call again with the same arguments to keep waiting.");
        self.agent.handed_over = None;
        locked(&self.slot.live).hand_over = None;
        self.slot.touch();
        let tab = self.chat.active().context("The user closed every tab.")?;
        let tab = self.settle(tab, Instant::now(), Duration::from_secs(5), 60).await?;
        let mut output = Output::text("The user handed the browser back.");
        output.blocks.extend(self.glance(&tab, digest::GLANCE_ROWS).await?.blocks);
        Ok(output)
    }
}

fn validate(step: &Step) -> Result<()> {
    let actions = [
        step.press.is_some(),
        step.click_at.is_some(),
        // With dialog, type is the prompt's answer.
        step.text.is_some() && step.dialog.is_none(),
        step.set.is_some(),
        step.key.is_some(),
        step.scroll.is_some(),
        step.hover.is_some(),
        step.drag.is_some(),
        step.upload.is_some(),
        step.ask_password.is_some(),
        step.wait_for.is_some(),
        step.wait_for_url.is_some(),
        step.wait_ms.is_some(),
        step.dialog.is_some(),
    ];
    ensure!(actions.iter().filter(|set| **set).count() == 1, "Each step needs exactly one action.\n\n{}", tools::ACT_USAGE);
    ensure!(step.set.is_none() || !step.value.is_null(), "A set step needs value.");
    ensure!(step.drag.is_none() || step.to.is_some(), "A drag step needs to.");
    ensure!(
        step.ask_password.as_ref().is_none_or(|boxes| (1..=2).contains(&boxes.all().len())),
        "ask_password takes one box, or the two boxes of a new password."
    );
    Ok(())
}

fn quoted(name: &str) -> String {
    if name.is_empty() { "the element".into() } else { format!("“{}”", clip(name, 60)) }
}

fn field(facts: &Facts) -> String {
    if facts.name.is_empty() { format!("the {}", if facts.role.is_empty() { "page" } else { &facts.role }) } else { quoted(&facts.name) }
}

fn normal(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A step as its line in the report begins.
fn label(step: &Step) -> String {
    let named = |verb: &str, target: &Option<String>| target.as_ref().map(|target| format!("{verb} {target}"));
    named("press", &step.press)
        .or_else(|| step.click_at.map(|[x, y]| format!("click at {x:.0},{y:.0}")))
        .or_else(|| step.dialog.map(|answer| format!("dialog {}", if answer == Answer::Accept { "accept" } else { "dismiss" })))
        .or_else(|| step.text.as_ref().map(|text| format!("type \"{}\"", clip(text, 40))))
        .or_else(|| named("set", &step.set))
        .or_else(|| named("key", &step.key))
        .or_else(|| step.scroll.map(|_| "scroll".into()))
        .or_else(|| named("hover", &step.hover))
        .or_else(|| named("drag", &step.drag))
        .or_else(|| step.upload.as_ref().map(|_| "upload".into()))
        .or_else(|| step.ask_password.as_ref().map(|boxes| format!("ask password {}", boxes.all().join(", "))))
        .or_else(|| step.wait_for.as_ref().map(|text| format!("wait for \"{}\"{}", clip(text, 60), if step.gone { " to go" } else { "" })))
        .or_else(|| step.wait_for_url.as_ref().map(|part| format!("wait for the address to have \"{}\"", clip(part, 60))))
        .or_else(|| step.wait_ms.map(|ms| format!("wait {ms} ms")))
        .unwrap_or_else(|| "step".into())
}

/// Where a password goes, exactly: the host, and the port when it is not the usual one.
fn host_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    url.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
}

/// An address as people write one.
pub(super) fn address(text: &str) -> Result<Url> {
    let text = text.trim();
    let written = || format!("\"{}\" is not a web address. Write one like localhost:3000 or https://example.com", clip(text, 80));
    ensure!(!text.is_empty() && !text.contains(char::is_whitespace), "{}.", written());
    let url = if text.to_ascii_lowercase().starts_with("http://") || text.to_ascii_lowercase().starts_with("https://") {
        Url::parse(text)
    } else if let Some((scheme, _)) = text.split_once("://") {
        bail!("{}: addresses do not open here. Use http or https, or file for a workspace page.", clip(scheme, 20));
    } else if text.trim_start_matches(':').chars().all(|c| c.is_ascii_digit()) {
        Url::parse(&format!("http://localhost:{}", text.trim_start_matches(':')))
    } else {
        // `localhost:3000/x`, `10.0.0.2`, `example.com/a?b`.
        let guess = Url::parse(&format!("https://{text}"));
        match guess {
            Ok(url) if url.host_str().is_some_and(|host| place_of_host(host) != Place::Public) => Url::parse(&format!("http://{text}")),
            Ok(url) if url.host_str().is_some_and(|host| host.contains('.')) => Ok(url),
            _ => bail!("{}.", written()),
        }
    };
    let url = url.map_err(|_| anyhow!("{}.", written()))?;
    ensure!(url.username().is_empty() && url.password().is_none(), "Addresses with a sign-in in them do not open here.");
    Ok(url)
}

/// An address for the live view: without its scheme and query, which can hold tokens.
fn shown(url: &Url) -> String {
    let path = url.path().trim_end_matches('/');
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    format!("{}{port}{path}", url.host_str().unwrap_or_default())
}

fn resized(device: Device, size: Option<&str>, theme: Option<Theme>) -> Result<Device> {
    let mut device = device;
    if let Some(theme) = theme {
        device.dark = theme == Theme::Dark;
    }
    let Some(size) = size else { return Ok(device) };
    let (width, height, mobile) = match size.trim().to_lowercase().as_str() {
        "desktop" => (1280, 800, false),
        "tablet" => (820, 1180, true),
        "mobile" | "phone" => (390, 844, true),
        other => {
            let parsed =
                other.split_once(['x', '×']).and_then(|(width, height)| Some((width.trim().parse().ok()?, height.trim().parse().ok()?)));
            let (width, height): (u32, u32) =
                parsed.with_context(|| format!("\"{size}\" is not a size. Use desktop, tablet, mobile or like 1024x768."))?;
            ensure!((240..=2560).contains(&width) && (240..=2000).contains(&height), "A size goes from 240x240 to 2560x2000.");
            (width, height, false)
        }
    };
    Ok(Device { width, height, mobile, ..device })
}

/// The browser's error codes in words.
pub(super) fn load_problem(code: &str) -> String {
    match code.trim_start_matches("net::") {
        "ERR_ABORTED" => "The address opened no page: it was a download, or the page cancelled it.".into(),
        "ERR_TUNNEL_CONNECTION_FAILED" | "ERR_NAME_NOT_RESOLVED" => {
            "The site could not be reached: its name was not found, or it did not answer.".into()
        }
        "ERR_CONNECTION_REFUSED" | "ERR_EMPTY_RESPONSE" | "ERR_CONNECTION_RESET" | "ERR_CONNECTION_CLOSED" => {
            "The server is not answering. If it is a dev server, check that it is running.".into()
        }
        "ERR_TOO_MANY_REDIRECTS" => "The page redirects in a circle.".into(),
        "ERR_TIMED_OUT" | "ERR_CONNECTION_TIMED_OUT" => "The site took too long to answer.".into(),
        code if code.starts_with("ERR_CERT") || code.starts_with("ERR_SSL") => format!("The site's certificate is not valid ({code})."),
        code => format!("The page could not be opened ({code})."),
    }
}

fn ago(time: Duration) -> String {
    match time.as_secs() {
        seconds @ 0..60 => format!("{seconds} s"),
        seconds => format!("{} min", seconds / 60),
    }
}

/// Lines up to what one result may hold.
fn bounded(lines: &[String]) -> String {
    let mut out = String::new();
    for line in lines.iter().rev() {
        if out.len() + line.len() > TEXT_CHARS {
            return format!("… earlier lines left out\n{out}");
        }
        out = if out.is_empty() { line.clone() } else { format!("{line}\n{out}") };
    }
    out
}

fn clip_lines(text: &str, max: usize) -> String {
    let short = koko_store::text::grapheme_prefix(text, max);
    if short.len() < text.len() { format!("{short}\n… cut off") } else { short.to_owned() }
}

fn network(tab: &Tab, query: Option<&str>, limit: usize) -> Output {
    let state = tab.state();
    let query = query.map(str::to_lowercase);
    let page = Url::parse(&state.url).ok();
    let mut hidden = 0;
    let lines: Vec<String> = state
        .requests
        .iter()
        .filter_map(|(_, request)| {
            let failed = request.failure.is_some() || request.status.is_some_and(|status| status >= 400);
            let asset = matches!(request.kind.as_str(), "Image" | "Font" | "Stylesheet" | "Script" | "Media" | "Manifest" | "Other");
            if query.is_none() && asset && !failed {
                hidden += 1;
                return None;
            }
            let outcome = match (&request.failure, request.status) {
                (Some(failure), _) => failure.trim_start_matches("net::").to_owned(),
                (None, Some(status)) => status.to_string(),
                (None, None) => "pending".into(),
            };
            let took = request.took.map(|took| format!(" {} ms", took.as_millis())).unwrap_or_default();
            let size = if request.bytes > 0 { format!(" {:.1} kB", request.bytes as f64 / 1000.0) } else { String::new() };
            let same = Url::parse(&request.url).ok().filter(|url| page.as_ref().is_some_and(|page| page.origin() == url.origin()));
            let address = same.map(|url| url[url::Position::BeforePath..].to_owned()).unwrap_or_else(|| request.url.clone());
            let line = format!("{} {} {}{took}{size} {}", request.method, outcome, request.kind.to_lowercase(), clip(&address, 200));
            query.as_ref().is_none_or(|query| line.to_lowercase().contains(query)).then_some(line)
        })
        .collect();
    if lines.is_empty() {
        return Output::text(if query.is_some() { "No request matches." } else { "The page made no requests." });
    }
    let skipped = lines.len().saturating_sub(limit);
    let mut output = Output::text(format!(
        "Requests of t{} since it loaded, oldest first{}",
        tab.id,
        if skipped > 0 { format!(", last {limit} of {}", lines.len()) } else { String::new() }
    ));
    output.push(from_page(&bounded(&lines[skipped..])));
    if hidden > 0 {
        output.push(format!("{hidden} scripts, styles and images that loaded fine are left out; a query searches them too."));
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_taken_as_people_write_them() {
        let open = |text: &str| address(text).map(String::from).map_err(|error| error.to_string());
        for (written, meant) in [
            ("3000", "http://localhost:3000/"),
            (":8080", "http://localhost:8080/"),
            ("localhost:3000/login?x=1", "http://localhost:3000/login?x=1"),
            ("127.0.0.1:5173", "http://127.0.0.1:5173/"),
            ("192.168.1.5", "http://192.168.1.5/"),
            ("example.com", "https://example.com/"),
            ("example.com:8443/a", "https://example.com:8443/a"),
            ("HTTP://example.com", "http://example.com/"),
        ] {
            assert_eq!(open(written).as_deref(), Ok(meant));
        }
        for wrong in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "chrome://settings",
            "just words",
            "word",
            "https://me:pw@example.com",
        ] {
            assert!(open(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn sizes_have_names_and_limits() {
        let device = resized(Device::default(), Some("mobile"), Some(Theme::Dark)).unwrap();
        assert_eq!((device.width, device.height, device.mobile, device.dark), (390, 844, true, true));
        assert_eq!(resized(device, None, None).unwrap(), device);
        assert_eq!(resized(device, Some("1024x768"), None).unwrap().width, 1024);
        assert!(resized(device, Some("100x100"), None).is_err());
        assert!(resized(device, Some("huge"), None).is_err());
    }

    #[test]
    fn a_step_has_one_action() {
        assert!(validate(&Step { press: Some("@1".into()), ..Default::default() }).is_ok());
        assert!(validate(&Step { dialog: Some(Answer::Accept), text: Some("x".into()), ..Default::default() }).is_ok());
        assert!(validate(&Step::default()).is_err());
        assert!(validate(&Step { press: Some("@1".into()), wait_ms: Some(5), ..Default::default() }).is_err());
        assert!(validate(&Step { set: Some("@1".into()), ..Default::default() }).is_err());
        assert!(validate(&Step { drag: Some("@1".into()), ..Default::default() }).is_err());
    }
}
