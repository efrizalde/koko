//! Project memory: an experiment, off by default (`settings.project_memory.enabled`).
//!
//! Each project has one memory that every agent working there shares, whatever harness it runs in:
//! rules the user gave, decisions, commands that failed and how they were fixed, and finished work.
//! Nothing asks a model: when a turn ends, [`capture`] reads its events and fixed rules ([`wasm`],
//! WebAssembly) decide what is worth keeping. A new session starts with a short index of it
//! ([`ProjectMemory::pack`]), and agents look things up or save with one tool ([`tool`]).
//!
//! Koko watches its own turns instead of installing hooks into each agent's settings, so every
//! harness is covered the same way and no file of the user's changes. Koko Pals keep their own
//! memory (`pal_memory`); the two never read each other.
//!
//! Operations are synchronous. Learning takes up to a few hundred milliseconds in a long chat, so it
//! runs on a blocking thread after the turn is over, never in it.

mod capture;
mod store;
mod tool;
mod wasm;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::{
    MEMORY_BODY_HARD_BYTES, MEMORY_TITLE_MAX_CHARS, MemoryChangedNotification, MemoryEntry, MemoryEntrySummary, MemoryScope,
    MemorySearchHit, MemoryType, ProjectId, ProjectMemoryDetails, ProjectMemoryKind, ThreadEvent, ThreadId, TurnId,
};
use tokio::sync::broadcast;

use crate::pal_memory::MemoryError;
use crate::pal_memory::secrets::find_secret;
use store::{Db, MemoryRow, Origin};
pub(crate) use tool::tool_definition;
use wasm::Draft;

/// Chats whose index is kept for a resume. Past it they start over, at the cost of one uncached read each.
const GIVEN_MAX: usize = 512;
/// The index a session starts with, about 300 tokens.
const PACK_MAX_BYTES: usize = 1_200;
/// Memories of each sort considered for the index.
const PACK_CANDIDATES: usize = 60;
/// Standing rules a new one is compared with.
const RULES_COMPARED: usize = 150;
/// Candidates the rules rank for one search.
const SEARCH_CANDIDATES: usize = 40;
const DESCRIPTION_MAX_CHARS: usize = 160;

type MemoryResult<T> = std::result::Result<T, MemoryError>;

/// A turn that ended, and what may be learned from it.
#[derive(Debug, Clone)]
pub(crate) struct FinishedTurn {
    pub project_id: ProjectId,
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    /// The folder the agent worked in; file paths are kept relative to it.
    pub root: String,
    /// The chat is the user's own. In one another agent drives, the prompts are not the user speaking.
    pub from_user: bool,
    /// It ran to its end, so its last reply is the outcome.
    pub completed: bool,
}

#[derive(Clone)]
pub(crate) struct ProjectMemory {
    inner: Arc<Inner>,
}

struct Inner {
    path: PathBuf,
    /// Opened on first need: with the experiment never turned on, no file is made.
    db: Mutex<Option<Db>>,
    packs: Mutex<Packs>,
    /// The file may hold lines of recent turns, which go once the experiment is turned off.
    holds_lines: AtomicBool,
    changed: broadcast::Sender<MemoryChangedNotification>,
}

/// The index per project, until something in it changes. Apart from the database, so a session that
/// starts while a turn is being learned from does not wait for it.
#[derive(Default)]
struct Packs {
    ready: HashMap<ProjectId, String>,
    /// Counts changes, so an index built from rows that changed meanwhile is not kept.
    changes: u64,
    /// The index each chat's session started with. A session resumed after a pause gets the same one:
    /// new text at the start of the conversation would make the provider read all of it uncached again.
    given: HashMap<ThreadId, (ProjectId, String)>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn internal(error: anyhow::Error) -> MemoryError {
    MemoryError::Io(format!("{error:#}"))
}

impl ProjectMemory {
    /// A memory rooted at the daemon's data folder. Touches nothing on disk.
    pub fn open(data_dir: &Path) -> Self {
        let (changed, _) = broadcast::channel(256);
        Self {
            inner: Arc::new(Inner {
                path: data_dir.join("memory").join("projects.sqlite"),
                db: Mutex::default(),
                packs: Mutex::default(),
                holds_lines: AtomicBool::new(true),
                changed,
            }),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<MemoryChangedNotification> {
        self.inner.changed.subscribe()
    }

    /// Run `work` on the database. `None` when there is none yet and `create` is false.
    fn with_db<T>(&self, create: bool, work: impl FnOnce(&mut Db) -> Result<T>) -> Result<Option<T>> {
        let mut db = lock(&self.inner.db);
        if db.is_none() {
            if !create && !self.inner.path.exists() {
                return Ok(None);
            }
            *db = Some(Db::open(&self.inner.path)?);
        }
        db.as_mut().map(work).transpose()
    }

    /// Something in a project's memory changed: the next session gets a new index and clients read again.
    fn publish(&self, project_id: ProjectId, name: Option<String>) {
        {
            let mut packs = lock(&self.inner.packs);
            packs.ready.remove(&project_id);
            packs.changes += 1;
        }
        // No subscriber is not an error: nobody is listening yet.
        let _ = self.inner.changed.send(MemoryChangedNotification { scope: MemoryScope::Project { project_id }, name });
    }

    /// What an earlier index says is wrong now: a resumed chat gets a new one too.
    fn retract(&self, project_id: ProjectId, name: Option<String>) {
        lock(&self.inner.packs).given.retain(|_, (project, _)| *project != project_id);
        self.publish(project_id, name);
    }

    // ---- learning ----

    /// Learn from a finished turn. Returns how many memories were saved.
    pub fn learn(&self, turn: &FinishedTurn, events: &[ThreadEvent], now: DateTime<Utc>) -> Result<usize> {
        let steps = capture::steps(events, turn.from_user, turn.completed, Path::new(&turn.root));
        if steps.is_empty() {
            return Ok(0);
        }
        let lines = wasm::observe(&steps)?;
        self.inner.holds_lines.store(true, Ordering::Relaxed);
        let window = self
            .with_db(true, |db| {
                let tx = db.transaction()?;
                let window = store::record_lines(&tx, turn.project_id, turn.thread_id, turn.turn_id, &lines, now)?;
                tx.commit()?;
                Ok(window)
            })?
            .unwrap_or_default();
        let mut drafts = wasm::distill(&turn.root, &window)?;
        drafts.retain(|draft| asked_for(draft, &window));
        if drafts.is_empty() {
            return Ok(0);
        }
        let saved = self
            .with_db(true, |db| {
                let tx = db.transaction()?;
                // The user deleted a memory, rewound this turn or removed the project meanwhile.
                if !store::has_lines(&tx, turn.thread_id, turn.turn_id)? {
                    return Ok(Vec::new());
                }
                let mut saved = Vec::new();
                for draft in &drafts {
                    saved.extend(keep(&tx, turn, draft, now)?);
                }
                store::prune(&tx, turn.project_id)?;
                tx.commit()?;
                Ok(saved)
            })?
            .unwrap_or_default();
        if saved.contains(&true) {
            self.retract(turn.project_id, None);
        } else if !saved.is_empty() {
            self.publish(turn.project_id, None);
        }
        Ok(saved.len())
    }

    /// The user rewound a chat: what a rule learned from the removed turns goes with them.
    pub fn forget_turns(&self, project_id: ProjectId, thread_id: ThreadId, turns: &[TurnId]) -> Result<()> {
        let changed = self.with_db(false, |db| {
            let tx = db.transaction()?;
            let changed = store::delete_turns(&tx, thread_id, turns)?;
            tx.commit()?;
            Ok(changed)
        })?;
        if changed == Some(true) {
            self.retract(project_id, None);
        }
        Ok(())
    }

    pub fn holds_lines(&self) -> bool {
        self.inner.holds_lines.load(Ordering::Relaxed)
    }

    /// The experiment is off: the lines of recent turns were only kept to learn from. Memories stay for the user.
    pub fn forget_lines(&self) -> Result<()> {
        self.with_db(false, |db| {
            store::drop_all_lines(db.conn())?;
            db.flush()
        })?;
        self.inner.holds_lines.store(false, Ordering::Relaxed);
        Ok(())
    }

    /// A deleted chat's own lines go at once. What the project learned from it stays.
    pub fn forget_thread(&self, thread_id: ThreadId) -> Result<()> {
        self.with_db(false, |db| {
            store::drop_thread_lines(db.conn(), thread_id)?;
            db.flush()
        })?;
        Ok(())
    }

    // ---- what an agent reads ----

    /// The index a chat's session starts with, or the one it already started with when it is `resumed`.
    pub fn pack_for(&self, project_id: ProjectId, thread_id: ThreadId, resumed: bool) -> Result<String> {
        if let Some(pack) = self.pack_ready_for(project_id, thread_id, resumed) {
            return Ok(pack);
        }
        let pack = self.pack(project_id)?;
        let mut packs = lock(&self.inner.packs);
        if packs.given.len() >= GIVEN_MAX {
            packs.given.clear();
        }
        packs.given.insert(thread_id, (project_id, pack.clone()));
        Ok(pack)
    }

    /// The index only if it is already built, for a session start that must not wait on the
    /// database or the rules. `None` while it is still being built: the session starts without
    /// the index and the tool can still search. A built index is recorded as given, as in
    /// `pack_for`, so a resume keeps the one it started with.
    pub fn pack_ready_for(&self, project_id: ProjectId, thread_id: ThreadId, resumed: bool) -> Option<String> {
        let mut packs = lock(&self.inner.packs);
        if resumed
            && let Some((project, pack)) = packs.given.get(&thread_id)
            && *project == project_id
        {
            return Some(pack.clone());
        }
        let pack = packs.ready.get(&project_id)?.clone();
        if packs.given.len() >= GIVEN_MAX {
            packs.given.clear();
        }
        packs.given.insert(thread_id, (project_id, pack.clone()));
        Some(pack)
    }

    /// The current index of a project; empty when nothing is saved.
    pub fn pack(&self, project_id: ProjectId) -> Result<String> {
        let changes = {
            let packs = lock(&self.inner.packs);
            if let Some(pack) = packs.ready.get(&project_id) {
                return Ok(pack.clone());
            }
            packs.changes
        };
        let rows = self.with_db(false, |db| {
            Ok((
                store::newest(db.conn(), project_id, true, PACK_CANDIDATES)?,
                store::newest(db.conn(), project_id, false, PACK_CANDIDATES)?,
                store::most_used(db.conn(), project_id, PACK_CANDIDATES)?,
            ))
        })?;
        let Some((rules, work, used)) = rows else { return Ok(String::new()) };
        let stored = |rows: &[MemoryRow]| rows.iter().map(MemoryRow::stored).collect::<Vec<_>>();
        let pack = if rules.is_empty() && work.is_empty() {
            String::new()
        } else {
            wasm::pack(PACK_MAX_BYTES, &stored(&rules), &stored(&work), &stored(&used))?
        };
        let mut packs = lock(&self.inner.packs);
        if packs.changes == changes {
            packs.ready.insert(project_id, pack.clone());
        }
        Ok(pack)
    }

    /// Answer a question from an agent, and count what it was shown as used.
    fn answer(&self, project_id: ProjectId, query: &str, limit: usize) -> Result<String> {
        let expression = wasm::expression(query)?;
        let rows = self.with_db(false, |db| {
            let found = store::matching(db.conn(), project_id, &expression, SEARCH_CANDIDATES)?;
            let mut replaced = Vec::new();
            for row in &found {
                // Only the newest version it replaced: a hit names what it took the place of.
                replaced.extend(store::older(db.conn(), row.id)?.into_iter().find(|older| older.superseded_by == Some(row.id)));
            }
            Ok((found, replaced))
        })?;
        let (found, replaced) = rows.unwrap_or_default();
        if found.is_empty() {
            let pack = self.pack(project_id)?;
            return Ok(if pack.is_empty() { "Nothing is saved for this project yet.".into() } else { format!("Nothing matched.\n{pack}") });
        }
        let stored = |rows: &[MemoryRow]| rows.iter().map(MemoryRow::stored).collect::<Vec<_>>();
        let reply = wasm::search(query, limit, &stored(&found), &stored(&replaced))?;
        self.with_db(false, |db| store::mark_used(db.conn(), &reply.ids))?;
        Ok(reply.text)
    }

    /// One memory in full with its older versions, or `None`.
    fn full_text(&self, project_id: ProjectId, id: i64) -> Result<Option<String>> {
        let rows = self.with_db(false, |db| {
            let Some(row) = store::get(db.conn(), project_id, id)? else { return Ok(None) };
            store::mark_used(db.conn(), &[id])?;
            Ok(Some((row, store::older(db.conn(), id)?)))
        })?;
        let Some((row, older)) = rows.flatten() else { return Ok(None) };
        let older: Vec<_> = older.iter().map(MemoryRow::stored).collect();
        wasm::read(&row.stored(), &older).map(Some)
    }

    /// Save what an agent chose to keep. It wins over what a rule wrote.
    fn save(&self, project_id: ProjectId, thread_id: ThreadId, draft: Draft, replaces: Option<i64>, now: DateTime<Utc>) -> Result<Saved> {
        let origin = Origin { thread_id: Some(thread_id), turn_id: None, automatic: false };
        let saved = self
            .with_db(true, |db| {
                let tx = db.transaction()?;
                if let Some(old) = replaces
                    && store::get(&tx, project_id, old)?.is_none()
                {
                    return Ok(Saved { id: 0, is_new: false, replaced: Vec::new(), related: Vec::new() });
                }
                let (id, is_new, related) = match store::find_same(&tx, project_id, &draft)? {
                    Some((id, true)) => (id, false, Vec::new()),
                    _ => {
                        let compared = store::newest(&tx, project_id, true, RULES_COMPARED)?;
                        let id = store::insert(&tx, project_id, &draft, origin, now)?;
                        (id, true, settle(&tx, &draft, &compared, id)?.related)
                    }
                };
                if let Some(old) = replaces {
                    store::supersede(&tx, old, id)?;
                }
                let replaced = store::older(&tx, id)?.into_iter().filter(|row| row.superseded_by == Some(id)).collect();
                let mut still_related = Vec::new();
                for old in related {
                    still_related.extend(store::get(&tx, project_id, old)?.filter(|row| row.superseded_by.is_none()));
                }
                store::prune(&tx, project_id)?;
                tx.commit()?;
                Ok(Saved { id, is_new, replaced, related: still_related })
            })?
            .ok_or_else(|| anyhow!("no project memory"))?;
        if saved.id != 0 {
            let name = Some(saved.id.to_string());
            if saved.is_new && saved.replaced.is_empty() { self.publish(project_id, name) } else { self.retract(project_id, name) }
        }
        Ok(saved)
    }

    // ---- what the user sees and changes ----

    /// Projects with something saved, and how many memories each has.
    pub fn counts(&self) -> MemoryResult<Vec<(ProjectId, u32)>> {
        Ok(self.with_db(false, |db| store::counts(db.conn())).map_err(internal)?.unwrap_or_default())
    }

    pub fn list(&self, project_id: ProjectId) -> MemoryResult<Vec<MemoryEntrySummary>> {
        let entries = self
            .with_db(false, |db| {
                let mut entries = Vec::new();
                for row in store::current(db.conn(), project_id, usize::MAX >> 1)? {
                    let replaces = store::older(db.conn(), row.id)?.len();
                    entries.push(summary(&row, replaces));
                }
                Ok(entries)
            })
            .map_err(internal)?;
        Ok(entries.unwrap_or_default())
    }

    pub fn read(&self, project_id: ProjectId, name: &str) -> MemoryResult<MemoryEntry> {
        let id = parse_name(name)?;
        self.with_db(false, |db| {
            let Some(row) = store::get(db.conn(), project_id, id)? else { return Ok(None) };
            let replaces = store::older(db.conn(), id)?.len();
            Ok(Some(MemoryEntry { summary: summary(&row, replaces), body: row.body }))
        })
        .map_err(internal)?
        .flatten()
        .ok_or_else(|| gone(name))
    }

    pub fn search(&self, project_id: ProjectId, query: &str, limit: usize) -> MemoryResult<Vec<MemorySearchHit>> {
        let expression = wasm::expression(query).map_err(internal)?;
        let found = self
            .with_db(false, |db| store::matching(db.conn(), project_id, &expression, SEARCH_CANDIDATES))
            .map_err(internal)?
            .unwrap_or_default();
        if found.is_empty() {
            return Ok(Vec::new());
        }
        let stored: Vec<_> = found.iter().map(MemoryRow::stored).collect();
        let ranked = wasm::search(query, limit, &stored, &[]).map_err(internal)?;
        let count = ranked.ids.len();
        Ok(ranked
            .ids
            .iter()
            .enumerate()
            .filter_map(|(at, id)| {
                let row = found.iter().find(|row| row.id == *id)?;
                Some(MemorySearchHit {
                    scope: MemoryScope::Project { project_id },
                    summary: summary(row, 0),
                    snippet: describe(row),
                    score: (count - at) as f64,
                })
            })
            .collect())
    }

    /// The user's edit. `expected` is when the editor opened the entry; a later change is a conflict unless `force`.
    pub fn update(
        &self,
        project_id: ProjectId,
        name: &str,
        title: &str,
        body: &str,
        expected: Option<DateTime<Utc>>,
        force: bool,
    ) -> MemoryResult<MemoryEntry> {
        let (title, body) = (title.split_whitespace().collect::<Vec<_>>().join(" "), body.trim());
        check_text(&title, body)?;
        let id = parse_name(name)?;
        self.change(project_id, name, expected, force, |conn| store::edit(conn, id, &title, body, Utc::now()))?;
        self.read(project_id, name)
    }

    pub fn delete(&self, project_id: ProjectId, name: &str, expected: Option<DateTime<Utc>>, force: bool) -> MemoryResult<()> {
        let id = parse_name(name)?;
        self.change(project_id, name, expected, force, |conn| store::delete(conn, id))
    }

    fn change(
        &self,
        project_id: ProjectId,
        name: &str,
        expected: Option<DateTime<Utc>>,
        force: bool,
        work: impl FnOnce(&rusqlite::Connection) -> Result<()>,
    ) -> MemoryResult<()> {
        let id = parse_name(name)?;
        let outcome = self
            .with_db(false, |db| {
                let tx = db.transaction()?;
                let Some(row) = store::get(&tx, project_id, id)? else { return Ok(Err(gone(name))) };
                if !force && expected.is_some_and(|expected| expected != row.updated_at) {
                    return Ok(Err(MemoryError::Conflict("this memory changed since you opened it".into())));
                }
                work(&tx)?;
                store::drop_lines(&tx, project_id)?;
                tx.commit()?;
                db.flush()?;
                Ok(Ok(()))
            })
            .map_err(internal)?;
        outcome.unwrap_or_else(|| Err(gone(name)))?;
        self.retract(project_id, Some(name.to_owned()));
        Ok(())
    }

    /// Forget everything about a project: the user cleared it, or removed the project.
    pub fn clear(&self, project_id: ProjectId) -> MemoryResult<()> {
        self.with_db(false, |db| {
            let tx = db.transaction()?;
            store::clear(&tx, project_id)?;
            tx.commit()?;
            db.flush()
        })
        .map_err(internal)?;
        self.retract(project_id, None);
        Ok(())
    }
}

/// What a save did.
struct Saved {
    /// 0 when the memory it should replace does not exist, and nothing was saved.
    id: i64,
    is_new: bool,
    replaced: Vec<MemoryRow>,
    /// Current rules about the same subject, which may be outdated now.
    related: Vec<MemoryRow>,
}

/// Point what `draft` replaces at its new row.
fn settle(conn: &rusqlite::Connection, draft: &Draft, compared: &[MemoryRow], id: i64) -> Result<wasm::Settled> {
    if compared.is_empty() {
        return Ok(wasm::Settled::default());
    }
    let settled = wasm::settle(draft, &compared.iter().map(MemoryRow::stored).collect::<Vec<_>>())?;
    for old in &settled.replaced {
        store::supersede(conn, *old, id)?;
    }
    Ok(settled)
}

/// Whether a draft comes from something the user said. A fix stands on its own; finished work needs the
/// request it finished, and a rule or a decision needs a message of theirs. A chat another agent
/// drives has no such line, so it teaches fixes only.
fn asked_for(draft: &Draft, window: &[wasm::Line]) -> bool {
    let mut prompts = window.iter().filter(|line| line.kind == "prompt" && !line.body.is_empty());
    match draft.kind.as_str() {
        "fix" => true,
        "goal" => prompts.any(|prompt| draft.body.starts_with(&prompt.body) || prompt.body.starts_with(&draft.body)),
        _ => prompts.next().is_some(),
    }
}

/// Store what a rule wrote, unless it is known already, something replaced it since, or an agent or the
/// user wrote the current memory of that title. `Some(true)` when it replaced an older one.
fn keep(conn: &rusqlite::Connection, turn: &FinishedTurn, draft: &Draft, now: DateTime<Utc>) -> Result<Option<bool>> {
    if store::find_same(conn, turn.project_id, draft)?.is_some()
        || store::was_replaced(conn, turn.project_id, &draft.title, turn.thread_id)?
        || store::written_by_hand(conn, turn.project_id, &draft.title)?
        // The rules hid what they know as a credential; this is Koko's own check for the rest.
        || find_secret(&draft.title).or_else(|| find_secret(&draft.body)).is_some()
    {
        return Ok(None);
    }
    // A goal is history: it replaces nothing but its own earlier version.
    let compared = match draft.kind.as_str() {
        "goal" => Vec::new(),
        "fix" => store::newest(conn, turn.project_id, false, RULES_COMPARED)?,
        _ => store::newest(conn, turn.project_id, true, RULES_COMPARED)?,
    };
    let stored: Vec<_> = compared.iter().map(MemoryRow::stored).collect();
    let settled = if stored.is_empty() { wasm::Settled::default() } else { wasm::settle(draft, &stored)? };
    if settled.restates {
        return Ok(None);
    }
    let replaces = !settled.replaced.is_empty();
    let origin = Origin { thread_id: Some(turn.thread_id), turn_id: Some(turn.turn_id), automatic: true };
    let id = store::insert(conn, turn.project_id, draft, origin, now)?;
    for old in settled.replaced {
        store::supersede(conn, old, id)?;
    }
    Ok(Some(replaces))
}

fn gone(name: &str) -> MemoryError {
    MemoryError::NotFound(format!("no memory {name} in this project"))
}

/// An entry's name is its id.
fn parse_name(name: &str) -> MemoryResult<i64> {
    name.trim().trim_start_matches('#').parse().map_err(|_| gone(name))
}

fn check_text(title: &str, body: &str) -> MemoryResult<()> {
    if title.is_empty() {
        return Err(MemoryError::Invalid("a memory needs a title".into()));
    }
    if title.chars().count() > MEMORY_TITLE_MAX_CHARS {
        return Err(MemoryError::Invalid(format!("the title is longer than {MEMORY_TITLE_MAX_CHARS} characters")));
    }
    if body.len() > MEMORY_BODY_HARD_BYTES {
        return Err(MemoryError::Invalid(format!("the memory is longer than {MEMORY_BODY_HARD_BYTES} bytes")));
    }
    if let Some(what) = find_secret(title).or_else(|| find_secret(body)) {
        return Err(MemoryError::Refused(format!("this looks like it holds {what}. Memory is read by every agent, so leave it out")));
    }
    Ok(())
}

/// The title without the kind the rules put in front of it.
fn shown_title(row: &MemoryRow) -> String {
    let prefix = format!("{}: ", store::kind_name(row.kind));
    row.title.strip_prefix(&prefix).unwrap_or(&row.title).to_owned()
}

/// One line under the title: the body, unless it only repeats the title.
fn describe(row: &MemoryRow) -> String {
    let title = shown_title(row);
    let line = row
        .body
        .lines()
        .map(|line| ["command: ", "done: ", "files: "].iter().find_map(|label| line.strip_prefix(label)).unwrap_or(line).trim())
        .filter(|line| !line.is_empty() && !title.starts_with(line) && !line.starts_with(title.trim_end_matches('…')))
        .collect::<Vec<_>>()
        .join(" · ");
    let mut short: String = line.chars().take(DESCRIPTION_MAX_CHARS).collect();
    if line.chars().count() > DESCRIPTION_MAX_CHARS {
        short.push('…');
    }
    short
}

fn summary(row: &MemoryRow, replaces: usize) -> MemoryEntrySummary {
    MemoryEntrySummary {
        name: row.id.to_string(),
        kind: match row.kind {
            ProjectMemoryKind::Preference => MemoryType::Feedback,
            ProjectMemoryKind::Decision | ProjectMemoryKind::Goal => MemoryType::Project,
            ProjectMemoryKind::Fix => MemoryType::Reference,
        },
        title: shown_title(row),
        description: describe(row),
        updated_at: row.updated_at,
        project: Some(ProjectMemoryDetails {
            kind: row.kind,
            automatic: row.automatic,
            thread_id: row.thread_id,
            replaces: u32::try_from(replaces).unwrap_or(u32::MAX),
        }),
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
