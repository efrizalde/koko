// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals memory (#248), ported from the upstream memory engine
//! (`packages/maker-core/src/memory`, `packages/lizi-mcps/src/memory`).
//!
//! Two kinds of scope, each a folder of plain Markdown entries
//! (`<type>_<slug>.md`, see [`shard`]):
//! - [`MemoryScope::User`], "About you", shared by every Pal: `<data_dir>/memory/user/`.
//! - [`MemoryScope::Pal`], one Pal's own memory: `<data_dir>/pals/<pal_id>/memories/`. That
//!   folder also holds `USER.md` and maybe `README.md`; only entry files are touched.
//!
//! The files are the source of truth and the user may edit them by hand. One
//! SQLite database, `<data_dir>/memory/index.sqlite`, holds the full-text index
//! ([`fts`]), rebuilt per scope whenever that scope's files changed. Folders are
//! created by the first write: reads never create an empty store.
//!
//! Every operation is synchronous and short (a few small files and one SQLite
//! query); async callers on a hot path may wrap calls in `spawn_blocking`.

mod fts;
mod prompt;
pub(crate) mod secrets;
mod shard;
mod tool;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{DateTime, Duration, Utc};
use koko_protocol::{
    MEMORY_BODY_HARD_BYTES, MEMORY_BODY_SOFT_BYTES, MEMORY_DESCRIPTION_MAX_CHARS, MEMORY_INDEX_HARD_BYTES, MEMORY_INDEX_SOFT_BYTES,
    MEMORY_TITLE_MAX_CHARS, MemoryChangedNotification, MemoryEntry, MemoryEntrySummary, MemoryScope, MemoryScopeInfo, MemorySearchHit,
    MemoryType, MemoryUpdateParams, PalId,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

pub(crate) use prompt::MEMORY_GUIDANCE;
use shard::Shard;
pub(crate) use tool::{MemoryToolContext, tool_definition};

/// A memory operation failed. The message starts with a stable code
/// (`not_found:`, `already_exists:`, `invalid:`, `conflict:`, `refused:`, `io:`)
/// so RPC handlers and tool results can tell the cases apart.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum MemoryError {
    #[error("not_found: {0}")]
    NotFound(String),
    #[error("already_exists: {0}")]
    AlreadyExists(String),
    #[error("invalid: {0}")]
    Invalid(String),
    /// The entry changed after the caller read it.
    #[error("conflict: {0}")]
    Conflict(String),
    /// Not allowed in this session (a guest turn, a delegated worker, a secret).
    #[error("refused: {0}")]
    Refused(String),
    #[error("io: {0}")]
    Io(String),
}

impl MemoryError {
    #[allow(dead_code, reason = "a stable kind for logs and future callers; RPC maps the variants directly")]
    pub fn code(&self) -> &'static str {
        match self {
            MemoryError::NotFound(_) => "not_found",
            MemoryError::AlreadyExists(_) => "already_exists",
            MemoryError::Invalid(_) => "invalid",
            MemoryError::Conflict(_) => "conflict",
            MemoryError::Refused(_) => "refused",
            MemoryError::Io(_) => "io",
        }
    }

    /// The message without its code.
    pub fn detail(&self) -> &str {
        match self {
            MemoryError::NotFound(message)
            | MemoryError::AlreadyExists(message)
            | MemoryError::Invalid(message)
            | MemoryError::Conflict(message)
            | MemoryError::Refused(message)
            | MemoryError::Io(message) => message,
        }
    }
}

pub(crate) type MemoryResult<T> = Result<T, MemoryError>;

fn io_error(what: &str, error: std::io::Error) -> MemoryError {
    MemoryError::Io(format!("{what}: {error}"))
}

/// A write succeeded but the entry or the index is larger than ideal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryWarning {
    /// `entry-size-exceeded` or `index-size-exceeded`.
    pub kind: &'static str,
    pub size_bytes: usize,
    pub soft_limit_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hard_limit_bytes: Option<usize>,
}

/// The result of one successful write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WriteOutcome {
    pub scope: MemoryScope,
    pub entry: MemoryEntry,
    pub created: bool,
    pub warning: Option<MemoryWarning>,
}

/// The daemon's memory store. Cheap to clone; every clone shares one lock,
/// so writes never interleave.
#[derive(Clone)]
pub(crate) struct MemoryEngine {
    inner: Arc<Inner>,
}

struct Inner {
    data_dir: PathBuf,
    state: Mutex<State>,
    changed: broadcast::Sender<MemoryChangedNotification>,
}

#[derive(Default)]
struct State {
    /// Opened on first need, so a daemon without memories creates no database.
    index: Option<fts::Index>,
    /// Fingerprints of entries a thread already read, for `unchanged` replies.
    reads: HashMap<(String, String, String), String>,
}

/// Bounds the per-thread read memo; it is a hint cache, so a full one starts over.
const READ_MEMO_MAX: usize = 512;
/// How far back a create's `savedRecently` looks.
const SAVED_RECENTLY_WINDOW_HOURS: i64 = 24;
const SAVED_RECENTLY_MAX: usize = 5;

pub(crate) fn scope_key(scope: MemoryScope) -> String {
    match scope {
        MemoryScope::User => "user".to_string(),
        MemoryScope::Pal { pal_id } => format!("pal:{pal_id}"),
        MemoryScope::Project { project_id } => format!("project:{project_id}"),
    }
}

impl MemoryEngine {
    /// A store rooted at the daemon's data folder. Touches nothing on disk.
    pub fn open(data_dir: &Path) -> Self {
        let (changed, _) = broadcast::channel(256);
        Self { inner: Arc::new(Inner { data_dir: data_dir.to_path_buf(), state: Mutex::new(State::default()), changed }) }
    }

    /// Every write, delete and clear, from a tool or from the user.
    pub fn subscribe(&self) -> broadcast::Receiver<MemoryChangedNotification> {
        self.inner.changed.subscribe()
    }

    /// The folder that holds `scope`'s entries.
    pub fn scope_dir(&self, scope: MemoryScope) -> PathBuf {
        match scope {
            MemoryScope::User => self.inner.data_dir.join("memory").join("user"),
            MemoryScope::Pal { pal_id } => self.inner.data_dir.join("pals").join(pal_id.to_string()).join("memories"),
            // A project's memory lives in `project_memory`, and the RPC layer sends it there. This
            // folder is never written, so a call that reached here anyway finds an empty scope.
            MemoryScope::Project { project_id } => self.inner.data_dir.join("memory").join("projects").join(project_id.to_string()),
        }
    }

    fn index_path(&self) -> PathBuf {
        self.inner.data_dir.join("memory").join("index.sqlite")
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn publish(&self, scope: MemoryScope, name: Option<String>) {
        // No subscriber is not an error: nobody is listening yet.
        let _ = self.inner.changed.send(MemoryChangedNotification { scope, name });
    }

    // ---- reading ----

    /// The entry files of `scope` with their metadata, sorted by name. A
    /// missing folder is an empty scope.
    fn scan(&self, scope: MemoryScope) -> MemoryResult<Vec<(String, PathBuf, std::fs::Metadata)>> {
        let dir = self.scope_dir(scope);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(io_error("couldn't read the memory folder", error)),
        };
        let mut files = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| io_error("couldn't read the memory folder", error))?;
            let Some(file_name) = entry.file_name().to_str().map(str::to_string) else { continue };
            if shard::parse_file_name(&file_name).is_none() {
                continue;
            }
            let path = entry.path();
            // Never follow links out of the memory folder.
            let Ok(metadata) = std::fs::symlink_metadata(&path) else { continue };
            if !metadata.is_file() {
                continue;
            }
            files.push((file_name, path, metadata));
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(files)
    }

    /// Every readable entry of `scope`, in type order then by slug.
    fn load(&self, scope: MemoryScope) -> MemoryResult<Vec<Shard>> {
        let mut shards = Vec::new();
        for (file_name, path, metadata) in self.scan(scope)? {
            let text = match std::fs::read_to_string(&path) {
                Ok(text) => text,
                Err(error) => {
                    tracing::warn!(file = %path.display(), %error, "skipping an unreadable memory entry");
                    continue;
                }
            };
            let modified = metadata.modified().map(DateTime::<Utc>::from).unwrap_or_else(|_| Utc::now());
            if let Some(shard) = shard::parse(&file_name, &text, modified) {
                shards.push(shard);
            }
        }
        sort_shards(&mut shards);
        Ok(shards)
    }

    fn fingerprint(files: &[(String, PathBuf, std::fs::Metadata)]) -> String {
        let mut text = String::new();
        for (file_name, _, metadata) in files {
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos())
                .unwrap_or_default();
            text.push_str(&format!("{file_name}\0{}\0{modified}\n", metadata.len()));
        }
        sha256_hex(text.as_bytes())
    }

    pub fn list(&self, scope: MemoryScope) -> MemoryResult<Vec<MemoryEntrySummary>> {
        let _state = self.lock();
        Ok(self.load(scope)?.iter().map(Shard::summary).collect())
    }

    /// One entry by its exact name (`feedback_short_answers`, `.md` optional).
    pub fn read(&self, scope: MemoryScope, name: &str) -> MemoryResult<MemoryEntry> {
        let _state = self.lock();
        let name = shard::full_name(name).ok_or_else(|| MemoryError::Invalid(format!("\"{name}\" is not an entry name")))?;
        self.find(scope, &name)?.map(|shard| shard.entry()).ok_or_else(|| not_found(&name))
    }

    fn find(&self, scope: MemoryScope, name: &str) -> MemoryResult<Option<Shard>> {
        Ok(self.load(scope)?.into_iter().find(|shard| shard.name() == name))
    }

    /// Searches `scopes`, merging the hits by score; on a tie the earlier scope wins.
    pub fn search(&self, scopes: &[MemoryScope], query: &str, limit: usize) -> MemoryResult<Vec<MemorySearchHit>> {
        let mut state = self.lock();
        self.search_locked(&mut state, scopes, query, None, limit)
    }

    fn search_locked(
        &self,
        state: &mut State,
        scopes: &[MemoryScope],
        query: &str,
        kind: Option<MemoryType>,
        limit: usize,
    ) -> MemoryResult<Vec<MemorySearchHit>> {
        let limit = limit.clamp(1, fts::MAX_LIMIT);
        let mut per_scope: Vec<Vec<MemorySearchHit>> = Vec::new();
        for scope in scopes {
            let shards = self.sync_scope(state, *scope)?;
            if shards.is_empty() {
                per_scope.push(Vec::new());
                continue;
            }
            let Some(index) = state.index.as_ref() else { continue };
            let raw = index.search(&scope_key(*scope), query, kind, limit)?;
            let hits = raw
                .into_iter()
                .filter_map(|hit| {
                    let shard = shards.iter().find(|shard| shard.name() == hit.name)?;
                    Some(MemorySearchHit { scope: *scope, summary: shard.summary(), snippet: hit.snippet, score: hit.score })
                })
                .collect();
            per_scope.push(hits);
        }
        Ok(merge_by_score(per_scope, limit))
    }

    /// Brings `scope`'s index rows up to date with its files and returns the
    /// entries. Opens the database only when the scope has entries.
    fn sync_scope(&self, state: &mut State, scope: MemoryScope) -> MemoryResult<Vec<Shard>> {
        let files = self.scan(scope)?;
        if files.is_empty() && state.index.is_none() {
            return Ok(Vec::new());
        }
        let fingerprint = Self::fingerprint(&files);
        if state.index.is_none() {
            state.index = Some(fts::Index::open(&self.index_path())?);
        }
        let key = scope_key(scope);
        let shards = self.load(scope)?;
        let Some(index) = state.index.as_mut() else { return Ok(shards) };
        if index.fingerprint(&key)?.as_deref() != Some(fingerprint.as_str()) {
            index.replace_scope(&key, &shards, &fingerprint)?;
        }
        Ok(shards)
    }

    /// Re-indexes a scope after this engine changed it. The files are already
    /// written, so a failure here only delays search until the next sync.
    fn reindex_after_write(&self, state: &mut State, scope: MemoryScope) {
        if let Err(error) = self.sync_scope(state, scope) {
            tracing::warn!(scope = %scope_key(scope), %error, "memory index update failed; it is rebuilt on the next search");
        }
    }

    // ---- index and prompt ----

    /// Upstream derived index of `scope`.
    #[allow(dead_code, reason = "used by Pal group chats, where the About you index is withheld, and by tests")]
    pub fn render_index(&self, scope: MemoryScope) -> MemoryResult<String> {
        let _state = self.lock();
        Ok(prompt::render_index(&self.load(scope)?))
    }

    #[allow(dead_code, reason = "used by Pal group chats, where the About you index is withheld, and by tests")]
    pub fn index_bytes(&self, scope: MemoryScope) -> MemoryResult<usize> {
        Ok(self.render_index(scope)?.len())
    }

    /// The memory block for the start of a Pal's session: a note on the
    /// `koko_memory` tool, then the "About you" index (when the Pal may use it)
    /// and the Pal's own index, each cut to 3 KB.
    pub fn prompt_block(&self, pal_id: PalId, include_user_scope: bool) -> MemoryResult<String> {
        let user = if include_user_scope { prompt::UserIndex::Listed } else { prompt::UserIndex::Omitted };
        self.prompt_block_with(pal_id, user)
    }

    /// The memory block for a conversation other people can talk in: the
    /// "About you" index is withheld and only looked up on demand.
    pub fn shared_prompt_block(&self, pal_id: PalId) -> MemoryResult<String> {
        self.prompt_block_with(pal_id, prompt::UserIndex::Withheld)
    }

    fn prompt_block_with(&self, pal_id: PalId, user: prompt::UserIndex) -> MemoryResult<String> {
        let _state = self.lock();
        let user_index =
            if user == prompt::UserIndex::Listed { prompt::render_index(&self.load(MemoryScope::User)?) } else { String::new() };
        let pal_index = prompt::render_index(&self.load(MemoryScope::Pal { pal_id })?);
        Ok(prompt::prompt_block(user, &user_index, &pal_index))
    }

    // ---- writing ----

    /// Checks one entry against the limits and refuses anything that looks like a secret.
    fn validate(shard: &Shard) -> MemoryResult<()> {
        let title_chars = shard.title.chars().count();
        if title_chars == 0 {
            return Err(MemoryError::Invalid("a title is required".into()));
        }
        if title_chars > MEMORY_TITLE_MAX_CHARS {
            return Err(MemoryError::Invalid(format!("the title is longer than {MEMORY_TITLE_MAX_CHARS} characters")));
        }
        if shard.description.trim().is_empty() {
            return Err(MemoryError::Invalid("a description is required".into()));
        }
        if shard.description.contains(['\n', '\r']) {
            return Err(MemoryError::Invalid("the description must be a single line".into()));
        }
        if shard.description.chars().count() > MEMORY_DESCRIPTION_MAX_CHARS {
            return Err(MemoryError::Invalid(format!("the description is longer than {MEMORY_DESCRIPTION_MAX_CHARS} characters")));
        }
        if shard.body.trim().is_empty() {
            return Err(MemoryError::Invalid("a body is required".into()));
        }
        if shard.body.len() > MEMORY_BODY_HARD_BYTES {
            return Err(MemoryError::Invalid(format!(
                "the body is {} bytes, over the {MEMORY_BODY_HARD_BYTES} byte limit; shorten it or split it into separate entries",
                shard.body.len()
            )));
        }
        let text = format!("{}\n{}\n{}", shard.title, shard.description, shard.body);
        if let Some(kind) = secrets::find_secret(&text) {
            return Err(MemoryError::Refused(format!(
                "this looks like {kind}. Memory never keeps passwords, keys or tokens; save where the secret lives instead, without the secret itself"
            )));
        }
        Ok(())
    }

    /// The index bytes after a write that puts `next` into `scope` and removes
    /// `removing`; refused for "About you" when it would grow past the hard limit.
    fn check_index_budget(scope: MemoryScope, current: &[Shard], next: Option<&Shard>, removing: &[String]) -> MemoryResult<usize> {
        let before = prompt::render_index(current).len();
        let mut after_shards: Vec<Shard> = current
            .iter()
            .filter(|shard| !removing.contains(&shard.name()) && next.is_none_or(|next| next.name() != shard.name()))
            .cloned()
            .collect();
        if let Some(next) = next {
            after_shards.push(next.clone());
        }
        let after = prompt::render_index(&after_shards).len();
        if scope == MemoryScope::User && after > MEMORY_INDEX_HARD_BYTES && after > before {
            return Err(MemoryError::Invalid(format!(
                "the About you index would reach {after} bytes, over the {MEMORY_INDEX_HARD_BYTES} byte limit. First merge duplicate \
                 entries with consolidate or delete stale ones, then write again"
            )));
        }
        Ok(after)
    }

    fn warning(body_bytes: usize, index_bytes: usize, scope: MemoryScope) -> Option<MemoryWarning> {
        if body_bytes > MEMORY_BODY_SOFT_BYTES {
            return Some(MemoryWarning {
                kind: "entry-size-exceeded",
                size_bytes: body_bytes,
                soft_limit_bytes: MEMORY_BODY_SOFT_BYTES,
                hard_limit_bytes: Some(MEMORY_BODY_HARD_BYTES),
            });
        }
        (index_bytes > MEMORY_INDEX_SOFT_BYTES).then(|| MemoryWarning {
            kind: "index-size-exceeded",
            size_bytes: index_bytes,
            soft_limit_bytes: MEMORY_INDEX_SOFT_BYTES,
            hard_limit_bytes: (scope == MemoryScope::User).then_some(MEMORY_INDEX_HARD_BYTES),
        })
    }

    /// Validates and writes one entry; the caller holds the lock and has
    /// already decided create versus update. `removing` names entries of the
    /// same scope the caller deletes right after (consolidate).
    fn put(&self, state: &mut State, scope: MemoryScope, next: &Shard, removing: &[String]) -> MemoryResult<WriteOutcome> {
        let outcome = self.write_entry(scope, next, removing)?;
        self.reindex_after_write(state, scope);
        self.publish(scope, Some(next.name()));
        Ok(outcome)
    }

    /// [`Self::put`] without the index update and notification, for callers
    /// that change several entries and rebuild once.
    fn write_entry(&self, scope: MemoryScope, next: &Shard, removing: &[String]) -> MemoryResult<WriteOutcome> {
        Self::validate(next)?;
        let current = self.load(scope)?;
        let created = !current.iter().any(|shard| shard.name() == next.name());
        let index_bytes = Self::check_index_budget(scope, &current, Some(next), removing)?;
        let path = self.scope_dir(scope).join(next.file_name());
        shard::write_atomic(&path, &next.render()).map_err(|error| io_error("couldn't save the memory", error))?;
        Ok(WriteOutcome { scope, entry: next.entry(), created, warning: Self::warning(next.body.len(), index_bytes, scope) })
    }

    fn remove_file(&self, scope: MemoryScope, name: &str) -> MemoryResult<()> {
        let path = self.scope_dir(scope).join(format!("{name}.md"));
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(not_found(name)),
            Err(error) => Err(io_error("couldn't delete the memory", error)),
        }
    }

    /// The user's edit from the Saved Memories surface. The description is
    /// refreshed from the body's first sentence when the body changed.
    pub fn update_from_user(&self, params: MemoryUpdateParams) -> MemoryResult<MemoryEntry> {
        let mut state = self.lock();
        let name =
            shard::full_name(&params.name).ok_or_else(|| MemoryError::Invalid(format!("\"{}\" is not an entry name", params.name)))?;
        let current = self.find(params.scope, &name)?.ok_or_else(|| not_found(&name))?;
        check_expected(&current, params.expected_updated_at, params.force)?;
        let body = params.body.trim().to_string();
        let description = if body == current.body { current.description.clone() } else { shard::describe(&body) };
        let next = Shard {
            kind: current.kind,
            slug: current.slug.clone(),
            title: shard::collapse_whitespace(&params.title),
            description: if description.is_empty() { current.description.clone() } else { description },
            updated_at: next_time(Some(current.updated_at)),
            body,
        };
        Ok(self.put(&mut state, params.scope, &next, &[])?.entry)
    }

    // ---- Pal packages and moves (#248) ----

    /// Check one entry file as a package or a move carries it: it must parse, fit the limits and
    /// hold no secret. Returns the entry's name, title and body.
    pub(crate) fn check_entry_file(file_name: &str, text: &str) -> MemoryResult<(String, String, String)> {
        let shard = shard::parse(file_name, text, Utc::now())
            .ok_or_else(|| MemoryError::Invalid(format!("\"{file_name}\" is not a memory entry file")))?;
        Self::validate(&shard)?;
        Ok((shard.name(), shard.title, shard.body))
    }

    /// Write one entry file a package or a move brought, replacing an entry of that name.
    pub(crate) fn import_entry(&self, scope: MemoryScope, file_name: &str, text: &str) -> MemoryResult<String> {
        let mut state = self.lock();
        let shard = shard::parse(file_name, text, Utc::now())
            .ok_or_else(|| MemoryError::Invalid(format!("\"{file_name}\" is not a memory entry file")))?;
        Ok(self.put(&mut state, scope, &shard, &[])?.entry.summary.name)
    }

    /// Write a package's knowledge document as a `reference` entry named `reference_<slug>`.
    pub(crate) fn import_reference(&self, scope: MemoryScope, slug: &str, title: &str, body: &str) -> MemoryResult<String> {
        let mut state = self.lock();
        if !shard::valid_slug(slug) {
            return Err(MemoryError::Invalid(format!("\"{slug}\" is not a valid entry name")));
        }
        let body = body.trim().to_string();
        let shard = Shard {
            kind: MemoryType::Reference,
            slug: slug.to_string(),
            title: shard::truncate_chars(&shard::collapse_whitespace(title), MEMORY_TITLE_MAX_CHARS),
            description: shard::describe(&body),
            updated_at: next_time(None),
            body,
        };
        Ok(self.put(&mut state, scope, &shard, &[])?.entry.summary.name)
    }

    /// Deletes one entry. With `expected_updated_at`, an entry changed since
    /// then is a conflict unless `force`.
    pub fn delete(&self, scope: MemoryScope, name: &str, expected_updated_at: Option<DateTime<Utc>>, force: bool) -> MemoryResult<()> {
        let mut state = self.lock();
        let name = shard::full_name(name).ok_or_else(|| MemoryError::Invalid(format!("\"{name}\" is not an entry name")))?;
        let current = self.find(scope, &name)?.ok_or_else(|| not_found(&name))?;
        check_expected(&current, expected_updated_at, force)?;
        self.remove_file(scope, &name)?;
        self.reindex_after_write(&mut state, scope);
        self.publish(scope, Some(name));
        Ok(())
    }

    /// Deletes every entry of `scope`, leaving other files (`USER.md`,
    /// `README.md`) alone. Returns how many entries were deleted.
    pub fn clear(&self, scope: MemoryScope) -> MemoryResult<u32> {
        let mut state = self.lock();
        let mut deleted = 0;
        for (_, path, _) in self.scan(scope)? {
            match std::fs::remove_file(&path) {
                Ok(()) => deleted += 1,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io_error("couldn't delete the memory", error)),
            }
        }
        self.reindex_after_write(&mut state, scope);
        self.publish(scope, None);
        Ok(deleted)
    }

    /// "About you" first, then each Pal in the given order, with entry counts
    /// and index sizes. `pal_names` holds each Pal's id, name and memory switch.
    pub fn scopes(&self, pal_names: &[(PalId, String, bool)]) -> MemoryResult<Vec<MemoryScopeInfo>> {
        let _state = self.lock();
        let info = |scope: MemoryScope, label: String, enabled: bool| -> MemoryResult<MemoryScopeInfo> {
            let shards = self.load(scope)?;
            Ok(MemoryScopeInfo {
                scope,
                label,
                entries: u32::try_from(shards.len()).unwrap_or(u32::MAX),
                index_bytes: u32::try_from(prompt::render_index(&shards).len()).unwrap_or(u32::MAX),
                enabled,
            })
        };
        let mut scopes = vec![info(MemoryScope::User, "About you".to_string(), true)?];
        for (pal_id, name, enabled) in pal_names {
            scopes.push(info(MemoryScope::Pal { pal_id: *pal_id }, name.clone(), *enabled)?);
        }
        Ok(scopes)
    }

    /// Entries of `scope` saved in the last day, newest first, except `skip`.
    fn saved_recently(&self, scope: MemoryScope, skip: &str) -> MemoryResult<Vec<MemoryEntrySummary>> {
        let since = Utc::now() - Duration::hours(SAVED_RECENTLY_WINDOW_HOURS);
        let mut recent: Vec<MemoryEntrySummary> =
            self.load(scope)?.iter().filter(|shard| shard.name() != skip && shard.updated_at >= since).map(Shard::summary).collect();
        recent.sort_by_key(|entry| std::cmp::Reverse(entry.updated_at));
        recent.truncate(SAVED_RECENTLY_MAX);
        Ok(recent)
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn not_found(name: &str) -> MemoryError {
    MemoryError::NotFound(format!("{name} does not exist"))
}

fn check_expected(current: &Shard, expected: Option<DateTime<Utc>>, force: bool) -> MemoryResult<()> {
    match expected {
        Some(expected) if !force && current.updated_at > expected => Err(MemoryError::Conflict(format!(
            "{} changed after it was opened (now {})",
            current.name(),
            shard::format_time(current.updated_at)
        ))),
        _ => Ok(()),
    }
}

/// The next `updatedAt`: now, or 1 ms after the previous one, whichever is
/// later, so the time works as a version.
fn next_time(previous: Option<DateTime<Utc>>) -> DateTime<Utc> {
    let now = Utc::now();
    let now = DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now);
    match previous {
        Some(previous) if previous + Duration::milliseconds(1) > now => previous + Duration::milliseconds(1),
        _ => now,
    }
}

fn sort_shards(shards: &mut [Shard]) {
    let order = |kind: MemoryType| MemoryType::ALL.iter().position(|candidate| *candidate == kind).unwrap_or(usize::MAX);
    shards.sort_by(|a, b| order(a.kind).cmp(&order(b.kind)).then_with(|| a.slug.cmp(&b.slug)));
}

/// Merges per-scope hit lists (each ordered best first) by ascending score;
/// on a tie the earlier list wins.
fn merge_by_score(lists: Vec<Vec<MemorySearchHit>>, limit: usize) -> Vec<MemorySearchHit> {
    let mut cursors: Vec<std::iter::Peekable<std::vec::IntoIter<MemorySearchHit>>> =
        lists.into_iter().map(|list| list.into_iter().peekable()).collect();
    let mut merged = Vec::new();
    while merged.len() < limit {
        let mut best: Option<(usize, f64)> = None;
        for (index, cursor) in cursors.iter_mut().enumerate() {
            if let Some(hit) = cursor.peek()
                && best.is_none_or(|(_, score)| hit.score < score)
            {
                best = Some((index, hit.score));
            }
        }
        let Some((index, _)) = best else { break };
        if let Some(hit) = cursors[index].next() {
            merged.push(hit);
        }
    }
    merged
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
