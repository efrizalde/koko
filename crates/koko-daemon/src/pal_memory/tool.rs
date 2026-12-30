// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! `koko_memory`, the one memory tool of a Pal session: the upstream typed
//! `bot_memory` tool (`packages/lizi-mcps/src/memory`) with an `action`
//! argument, over the Pal's own scope and the shared "About you" scope.

use koko_drivers::NativeToolDefinition;
use koko_protocol::{MEMORY_DESCRIPTION_MAX_CHARS, MEMORY_TITLE_MAX_CHARS, MemoryScope, MemoryType, PAL_MEMORY_TOOL, PalId, ThreadId};
use serde::Deserialize;
use serde_json::{Value, json};

use super::shard::{self, Shard};
use super::{MemoryEngine, MemoryError, MemoryResult, READ_MEMO_MAX, State, fts, next_time, not_found, scope_key, sha256_hex};

/// Who is calling the tool, from which session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MemoryToolContext {
    pub pal_id: PalId,
    pub thread_id: ThreadId,
    /// A delegated worker: list, read and search only.
    pub read_only: bool,
    /// A turn from someone other than the owner: every call waits for the owner.
    pub guest: bool,
    /// The Pal may use "About you" (the shared scope's switch is on).
    pub user_scope: bool,
}

impl MemoryToolContext {
    /// An owner turn in the Pal's own session with "About you" available.
    pub fn owner(pal_id: PalId, thread_id: ThreadId) -> Self {
        Self { pal_id, thread_id, read_only: false, guest: false, user_scope: true }
    }

    fn pal(&self) -> MemoryScope {
        MemoryScope::Pal { pal_id: self.pal_id }
    }

    /// The scopes this session may use, its own first.
    fn scopes(&self) -> Vec<MemoryScope> {
        if self.user_scope { vec![self.pal(), MemoryScope::User] } else { vec![self.pal()] }
    }
}

const DESCRIPTION: &str = "Read and maintain your own durable memory and the user's \"About you\" memory through one typed action. \
Search before writing; update an existing entry instead of creating a duplicate. Consolidate atomically after size warnings. Use memory \
for stable preferences, corrections, agreements and reusable background, not transient task progress.\n\
Actions:\n\
- list: every entry's metadata (scope, name, type, title, description, updatedAt, sizeBytes), no bodies.\n\
- read {name}: one entry in full. name is the entry name from the index, such as feedback_short-answers (the .md is optional). \
Re-reading an unchanged entry in the same conversation returns unchanged: true; pass force: true if earlier turns were compacted.\n\
- search {query}: keyword search over titles, descriptions and bodies. Exact phrase first; otherwise hits covering at least half of the \
words, ranked by how many they cover. Snippets mark matches with **. Optional scope, type and limit (default 10, at most 50).\n\
- write {type, name, title, description, body, mode}: mode create (the default; refuses an existing name), update (replaces the body) \
or append (adds to the body). type is user, feedback, project or reference; feedback bodies say **Why:** and **How to apply:**. name is \
a bare slug or the index name; description is a one-line hook of at most 200 characters for the index. scope defaults to \"user\" for type \
user and \"pal\" for the rest; updates follow the entry's existing scope. A size warning means the write succeeded but is bigger than \
ideal. After a create, savedRecently lists entries saved in the last day; if one says the same thing, consolidate them. Memory is a \
passive note: it never runs, watches or notifies, so reminders and recurring checks need a real routine instead.\n\
- delete {name}: deletes one entry. Delete wrong or superseded entries instead of marking them.\n\
- consolidate {sources, type, name, title, description, body}: atomically writes the merged entry and deletes the sources, which must \
share its type. Merge only entries about the same practice with the same applicability.";

/// The `koko_memory` tool for a Pal session.
pub(crate) fn tool_definition() -> NativeToolDefinition {
    NativeToolDefinition { name: PAL_MEMORY_TOOL.to_string(), description: DESCRIPTION.to_string(), input_schema: input_schema() }
}

fn input_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["action"],
        "properties": {
            "action": {"type": "string", "enum": ["list", "read", "search", "write", "delete", "consolidate"]},
            "scope": {
                "type": "string",
                "enum": ["pal", "user"],
                "description": "Which memory: \"pal\" is your own, \"user\" is About you, shared by every Pal. Omitted: list and search use both, read and delete find the entry, new entries go by type."
            },
            "name": {"type": "string", "description": "Entry name for read, delete, write and consolidate: a bare slug or the index name (feedback_short-answers, .md optional). A type prefix must match type."},
            "type": {"type": "string", "enum": ["user", "feedback", "project", "reference"], "description": "Required for write and consolidate; filters search."},
            "query": {"type": "string", "description": "Required for search: keywords, a phrase preferred; at most 8 words."},
            "limit": {"type": "integer", "minimum": 1, "maximum": fts::MAX_LIMIT},
            "title": {"type": "string", "maxLength": MEMORY_TITLE_MAX_CHARS, "description": "Display title. Required to create."},
            "description": {"type": "string", "maxLength": MEMORY_DESCRIPTION_MAX_CHARS, "description": "One-line index hook, no newline. Required to create."},
            "body": {"type": "string", "description": "Entry content, required for write and consolidate. With mode append, the text to add."},
            "mode": {"type": "string", "enum": ["create", "update", "append"]},
            "force": {"type": "boolean", "description": "read: return the full entry even when unchanged since the last read."},
            "sources": {"type": "array", "minItems": 1, "items": {"type": "string"}, "description": "Required for consolidate: the entry names to merge and delete (the target itself is kept)."}
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    List,
    Read,
    Search,
    Write,
    Delete,
    Consolidate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ScopeArg {
    Pal,
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Create,
    Update,
    Append,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    action: Action,
    #[serde(default)]
    scope: Option<ScopeArg>,
    #[serde(default, alias = "filename")]
    name: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<MemoryType>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    mode: Option<Mode>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    sources: Option<Vec<String>>,
}

fn scope_label(scope: MemoryScope) -> &'static str {
    match scope {
        MemoryScope::User => "user",
        MemoryScope::Pal { .. } => "pal",
        MemoryScope::Project { .. } => "project",
    }
}

fn required<'a>(value: &'a Option<String>, field: &str, action: &str) -> MemoryResult<&'a str> {
    match value.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(MemoryError::Invalid(format!("{field} is required for {action}"))),
    }
}

impl MemoryEngine {
    /// Runs one `koko_memory` call. The error's message is the tool result
    /// to show the model.
    pub fn execute_tool(&self, ctx: &MemoryToolContext, args: Value) -> MemoryResult<Value> {
        if ctx.guest {
            return Err(MemoryError::Refused(
                "someone other than the owner sent this turn, so memory waits for the owner's confirmation. Do not read or change \
                 memory for this request; tell the person the owner has to confirm it."
                    .into(),
            ));
        }
        let args: Args = serde_json::from_value(args).map_err(|error| {
            MemoryError::Invalid(format!(
                "{error}. Arguments: action (list, read, search, write, delete, consolidate), scope (pal, user), name, type, query, \
                 limit, title, description, body, mode (create, update, append), force, sources"
            ))
        })?;
        let mutating = matches!(args.action, Action::Write | Action::Delete | Action::Consolidate);
        if mutating && ctx.read_only {
            return Err(MemoryError::Refused(
                "delegated worker sessions cannot change long-term memory (read-only); report durable preferences or rules to the \
                 lead instead."
                    .into(),
            ));
        }
        let scope = match args.scope {
            None => None,
            Some(ScopeArg::Pal) => Some(ctx.pal()),
            Some(ScopeArg::User) if ctx.user_scope => Some(MemoryScope::User),
            Some(ScopeArg::User) => {
                return Err(MemoryError::Invalid("About you is off for this Pal; only scope \"pal\" is available".into()));
            }
        };
        let mut state = self.lock();
        match args.action {
            Action::List => self.tool_list(ctx, scope),
            Action::Read => self.tool_read(&mut state, ctx, scope, &args),
            Action::Search => self.tool_search(&mut state, ctx, scope, &args),
            Action::Write => self.tool_write(&mut state, ctx, scope, &args),
            Action::Delete => self.tool_delete(&mut state, ctx, scope, &args),
            Action::Consolidate => self.tool_consolidate(&mut state, ctx, scope, &args),
        }
    }

    fn candidate_scopes(ctx: &MemoryToolContext, scope: Option<MemoryScope>) -> Vec<MemoryScope> {
        scope.map(|scope| vec![scope]).unwrap_or_else(|| ctx.scopes())
    }

    fn tool_list(&self, ctx: &MemoryToolContext, scope: Option<MemoryScope>) -> MemoryResult<Value> {
        // "About you" first, as in the session's index.
        let mut scopes = Self::candidate_scopes(ctx, scope);
        scopes.reverse();
        let mut entries = Vec::new();
        for scope in scopes {
            for shard in self.load(scope)? {
                entries.push(json!({
                    "scope": scope_label(scope),
                    "name": shard.name(),
                    "type": shard.kind.as_str(),
                    "title": shard.title,
                    "description": shard.description,
                    "updatedAt": shard::format_time(shard.updated_at),
                    "sizeBytes": shard.render().len(),
                }));
            }
        }
        Ok(json!({ "count": entries.len(), "entries": entries }))
    }

    /// Finds the entry `raw` names in `scopes`. With `loose`, an unambiguous
    /// `-`/`_` mismatch still finds it (read only).
    fn locate(&self, scopes: &[MemoryScope], raw: &str, kind: Option<MemoryType>, loose: bool) -> MemoryResult<(MemoryScope, Shard)> {
        let name = match (shard::full_name(raw), kind) {
            (Some(name), Some(kind)) if shard::parse_entry_name(&name).is_some_and(|(found, _)| found == kind) => name,
            (_, Some(kind)) => shard::address(kind, raw)?,
            (Some(name), None) => name,
            (None, None) => {
                return Err(MemoryError::Invalid(format!(
                    "\"{raw}\" is not an entry name; pass the name from the index, such as feedback_short-answers, or pass type"
                )));
            }
        };
        let mut found: Vec<(MemoryScope, Shard)> = Vec::new();
        let mut near: Vec<(MemoryScope, Shard)> = Vec::new();
        let key = shard::loose_key(&name);
        for scope in scopes {
            for shard in self.load(*scope)? {
                if shard.name() == name {
                    found.push((*scope, shard));
                } else if loose && shard::loose_key(&shard.name()) == key {
                    near.push((*scope, shard));
                }
            }
        }
        if found.is_empty() && near.len() == 1 {
            found = near;
        }
        match found.len() {
            0 => Err(not_found(&name)),
            1 => found.pop().ok_or_else(|| not_found(&name)),
            _ => Err(MemoryError::Invalid(format!("{name} exists in both your own memory and About you; pass scope \"pal\" or \"user\""))),
        }
    }

    fn tool_read(&self, state: &mut State, ctx: &MemoryToolContext, scope: Option<MemoryScope>, args: &Args) -> MemoryResult<Value> {
        let raw = required(&args.name, "name", "read")?;
        let (scope, shard) = self.locate(&Self::candidate_scopes(ctx, scope), raw, args.kind, true)?;
        let fingerprint = sha256_hex(shard.render().as_bytes());
        let key = (ctx.thread_id.to_string(), scope_key(scope), shard.name());
        if !args.force && state.reads.get(&key) == Some(&fingerprint) {
            return Ok(json!({
                "unchanged": true,
                "scope": scope_label(scope),
                "name": shard.name(),
                "title": shard.title,
                "updatedAt": shard::format_time(shard.updated_at),
                "hint": "Unchanged since your last read in this conversation; reuse that, or read again with force: true if earlier turns were compacted.",
            }));
        }
        if state.reads.len() >= READ_MEMO_MAX {
            state.reads.clear();
        }
        state.reads.insert(key, fingerprint);
        Ok(json!({
            "scope": scope_label(scope),
            "name": shard.name(),
            "type": shard.kind.as_str(),
            "title": shard.title,
            "description": shard.description,
            "updatedAt": shard::format_time(shard.updated_at),
            "body": shard.body,
        }))
    }

    fn tool_search(&self, state: &mut State, ctx: &MemoryToolContext, scope: Option<MemoryScope>, args: &Args) -> MemoryResult<Value> {
        let query = required(&args.query, "query", "search")?;
        let limit = args.limit.map(|limit| limit as usize).unwrap_or(fts::DEFAULT_LIMIT);
        let hits = self.search_locked(state, &Self::candidate_scopes(ctx, scope), query, args.kind, limit)?;
        let hits: Vec<Value> = hits
            .into_iter()
            .map(|hit| {
                json!({
                    "scope": scope_label(hit.scope),
                    "name": hit.summary.name,
                    "type": hit.summary.kind.as_str(),
                    "title": hit.summary.title,
                    "snippet": hit.snippet,
                    "score": hit.score,
                })
            })
            .collect();
        Ok(json!({ "count": hits.len(), "hits": hits }))
    }

    fn default_scope(ctx: &MemoryToolContext, kind: MemoryType) -> MemoryScope {
        if kind == MemoryType::User && ctx.user_scope { MemoryScope::User } else { ctx.pal() }
    }

    fn tool_write(&self, state: &mut State, ctx: &MemoryToolContext, scope: Option<MemoryScope>, args: &Args) -> MemoryResult<Value> {
        let kind = args.kind.ok_or_else(|| MemoryError::Invalid("type is required for write".into()))?;
        let raw = required(&args.name, "name", "write")?;
        let body = args.body.clone().unwrap_or_default();
        if body.trim().is_empty() {
            return Err(MemoryError::Invalid("body is required for write".into()));
        }
        let mode = args.mode.unwrap_or_default();
        let (scope, next) = match mode {
            Mode::Create => {
                let name = shard::address(kind, raw)?;
                let scope = scope.unwrap_or_else(|| Self::default_scope(ctx, kind));
                if self.find(scope, &name)?.is_some() {
                    return Err(MemoryError::AlreadyExists(format!(
                        "{name} already exists; use mode \"update\" to replace it or \"append\" to add to it"
                    )));
                }
                let title = required(&args.title, "title", "create")?;
                let description = required(&args.description, "description", "create")?;
                let slug = name.split_once('_').map(|(_, slug)| slug.to_string()).unwrap_or_default();
                let next = Shard {
                    kind,
                    slug,
                    title: shard::collapse_whitespace(title),
                    description: description.to_string(),
                    updated_at: next_time(None),
                    body: body.trim().to_string(),
                };
                (scope, next)
            }
            Mode::Update | Mode::Append => {
                let (scope, current) =
                    self.locate(&Self::candidate_scopes(ctx, scope), raw, Some(kind), false).map_err(|error| match error {
                        MemoryError::NotFound(message) => MemoryError::NotFound(format!("{message}; use mode \"create\" to create it")),
                        other => other,
                    })?;
                let body =
                    if mode == Mode::Append { format!("{}\n\n{}", current.body.trim_end(), body.trim()) } else { body.trim().to_string() };
                let title = args.title.as_deref().map(shard::collapse_whitespace).filter(|title| !title.is_empty());
                let description = args.description.as_deref().map(str::trim).filter(|description| !description.is_empty());
                let next = Shard {
                    kind: current.kind,
                    slug: current.slug.clone(),
                    title: title.unwrap_or_else(|| current.title.clone()),
                    description: description.map(str::to_string).unwrap_or_else(|| current.description.clone()),
                    updated_at: next_time(Some(current.updated_at)),
                    body,
                };
                (scope, next)
            }
        };
        let outcome = self.put(state, scope, &next, &[])?;
        let mut result = json!({
            "ok": true,
            "scope": scope_label(scope),
            "name": next.name(),
            "title": next.title,
            "action": if outcome.created { "created" } else { "updated" },
        });
        if let Some(warning) = &outcome.warning {
            result["warning"] = json!(warning.kind);
            result["warningDetail"] = json!(warning);
        }
        if outcome.created {
            let recent: Vec<Value> = self
                .saved_recently(scope, &next.name())?
                .into_iter()
                .map(|entry| json!({ "name": entry.name, "title": entry.title }))
                .collect();
            if !recent.is_empty() {
                result["savedRecently"] = json!(recent);
            }
        }
        Ok(result)
    }

    fn tool_delete(&self, state: &mut State, ctx: &MemoryToolContext, scope: Option<MemoryScope>, args: &Args) -> MemoryResult<Value> {
        let raw = required(&args.name, "name", "delete")?;
        let (scope, shard) = self.locate(&Self::candidate_scopes(ctx, scope), raw, args.kind, false)?;
        self.remove_file(scope, &shard.name())?;
        self.reindex_after_write(state, scope);
        self.publish(scope, Some(shard.name()));
        Ok(json!({ "deleted": shard.name(), "scope": scope_label(scope), "title": shard.title }))
    }

    /// Writes the merged entry and deletes its sources as one step: every
    /// check runs before any file changes, and the index is rebuilt once.
    fn tool_consolidate(&self, state: &mut State, ctx: &MemoryToolContext, scope: Option<MemoryScope>, args: &Args) -> MemoryResult<Value> {
        let kind = args.kind.ok_or_else(|| MemoryError::Invalid("type is required for consolidate".into()))?;
        let raw = required(&args.name, "name", "consolidate")?;
        let sources = args.sources.clone().unwrap_or_default();
        if sources.is_empty() {
            return Err(MemoryError::Invalid("sources is required for consolidate".into()));
        }
        let title = required(&args.title, "title", "consolidate")?;
        let description = required(&args.description, "description", "consolidate")?;
        let body = required(&args.body, "body", "consolidate")?;
        let name = shard::address(kind, raw)?;
        let all = ctx.scopes();
        let dest = match scope {
            Some(scope) => scope,
            None => match self.locate(&all, &name, Some(kind), false) {
                Ok((scope, _)) => scope,
                Err(MemoryError::NotFound(_)) => Self::default_scope(ctx, kind),
                Err(error) => return Err(error),
            },
        };
        let current_target = self.find(dest, &name)?;

        // Resolve every source before touching anything.
        let mut resolved: Vec<(MemoryScope, Shard)> = Vec::new();
        for source in &sources {
            let source_name = shard::full_name(source).or_else(|| shard::address(kind, source).ok());
            if source_name.as_deref() == Some(name.as_str()) {
                // The target itself is kept; only a copy in another scope is a source.
                let others: Vec<MemoryScope> = all.iter().copied().filter(|scope| *scope != dest).collect();
                if let Ok((source_scope, shard)) = self.locate(&others, &name, Some(kind), false)
                    && !resolved.iter().any(|(scope, other)| *scope == source_scope && other.name() == shard.name())
                {
                    resolved.push((source_scope, shard));
                }
                continue;
            }
            let (source_scope, shard) = match self.locate(&all, source, None, false) {
                Ok(found) => found,
                Err(MemoryError::Invalid(_)) if shard::full_name(source).is_none() => self.locate(&all, source, Some(kind), false)?,
                Err(error) => return Err(error),
            };
            if source_scope == dest && shard.name() == name {
                continue;
            }
            if shard.kind != kind {
                return Err(MemoryError::Invalid(format!(
                    "consolidate merges entries of one type: {} is {}, the target is {}",
                    shard.name(),
                    shard.kind.as_str(),
                    kind.as_str()
                )));
            }
            if !resolved.iter().any(|(scope, other)| *scope == source_scope && other.name() == shard.name()) {
                resolved.push((source_scope, shard));
            }
        }
        let slug = name.split_once('_').map(|(_, slug)| slug.to_string()).unwrap_or_default();
        let next = Shard {
            kind,
            slug,
            title: shard::collapse_whitespace(title),
            description: description.to_string(),
            updated_at: next_time(current_target.as_ref().map(|shard| shard.updated_at)),
            body: body.to_string(),
        };
        let removing_in_dest: Vec<String> = resolved.iter().filter(|(scope, _)| *scope == dest).map(|(_, shard)| shard.name()).collect();
        // `write_entry` validates the target and the index budget (with the
        // destination's sources already gone) before writing.
        let outcome = self.write_entry(dest, &next, &removing_in_dest)?;
        self.publish(dest, Some(next.name()));
        let mut deleted = Vec::new();
        let mut touched = vec![dest];
        for (source_scope, shard) in &resolved {
            match self.remove_file(*source_scope, &shard.name()) {
                Ok(()) | Err(MemoryError::NotFound(_)) => {}
                Err(error) => {
                    return Err(MemoryError::Io(format!(
                        "saved {} but couldn't delete {}: {}; deleted so far: {}",
                        next.name(),
                        shard.name(),
                        error.detail(),
                        deleted.join(", ")
                    )));
                }
            }
            deleted.push(shard.name());
            if !touched.contains(source_scope) {
                touched.push(*source_scope);
            }
            self.publish(*source_scope, Some(shard.name()));
        }
        for scope in touched {
            self.reindex_after_write(state, scope);
        }
        let mut result = json!({
            "ok": true,
            "scope": scope_label(dest),
            "name": next.name(),
            "title": next.title,
            "action": if outcome.created { "created" } else { "updated" },
            "deletedSources": deleted,
        });
        if let Some(warning) = &outcome.warning {
            result["warning"] = json!(warning.kind);
            result["warningDetail"] = json!(warning);
        }
        Ok(result)
    }
}

#[cfg(test)]
#[path = "tool_tests.rs"]
mod tests;
