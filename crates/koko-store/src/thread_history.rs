//! Bounded, inert thread discovery and persisted message history.
//!
//! Search cursors use immutable creation order and carry a query/scope fingerprint.
//! Message cursors use the append-only event sequence. Neither path hydrates a
//! provider session or decodes unrelated event payloads.

use anyhow::{Result, anyhow, bail, ensure};
use chrono::{DateTime, Utc};
use koko_protocol::*;
use rusqlite::{Connection, OptionalExtension, named_params};
use serde::{Deserialize, Serialize};

use super::{Store, THREAD_SELECT, parse_time, parse_uuid, row_to_thread};

mod index;

const MAX_SEARCH_LIMIT: u32 = 100;
const MAX_READ_LIMIT: u32 = 200;
const MAX_SNIPPET_BYTES: usize = 500;
const MAX_TEXT_CHUNK_BYTES: usize = 24 * 1024;
const MAX_PAGE_JSON_BYTES: usize = 192 * 1024;
const MESSAGE_JSON_OVERHEAD: usize = 512;

#[derive(Debug, Clone, Serialize)]
pub struct ThreadHistorySearchPage {
    pub threads: Vec<ThreadSearchHit>,
    pub next_cursor: Option<String>,
}

/// The archive search's composable filters, beside the query and project scope.
#[derive(Debug, Clone, Default)]
pub struct ThreadSearchFilters {
    /// Archived threads are in scope at all.
    pub include_archived: bool,
    /// Only archived threads; implies archived threads are in scope.
    pub archived_only: bool,
    /// Only threads updated at or after this time.
    pub updated_after: Option<DateTime<Utc>>,
    /// Only threads updated before this time.
    pub updated_before: Option<DateTime<Utc>>,
    /// Only threads that changed files: some turn's checkpoint ends on a different commit than it started.
    pub has_changes: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThreadHistoryReadPage {
    pub thread: Thread,
    pub messages: Vec<ThreadHistoryMessage>,
    pub next_before_seq: Option<EventSeq>,
    pub through_seq: EventSeq,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThreadHistoryMessage {
    pub seq: EventSeq,
    pub turn_id: Option<TurnId>,
    pub role: ThreadMessageRole,
    pub text: String,
    pub created_at: DateTime<Utc>,
    pub attribution: ThreadMessageAttribution,
    /// UTF-8 byte offset of `text` in the complete persisted message.
    pub text_offset: u64,
    /// Pass this with `message_seq` to continue this exact message.
    pub next_text_offset: Option<u64>,
    pub text_truncated: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct SearchCursor {
    version: u8,
    scope: u64,
    snapshot_second: i64,
    snapshot_id: String,
    last_rank: i64,
    last_second: i64,
    last_id: String,
}

#[derive(Debug)]
struct SearchRow {
    thread: Thread,
    rank: i64,
    created_second: i64,
}

#[derive(Debug)]
struct MessageRow {
    seq: EventSeq,
    turn_id: Option<TurnId>,
    at: DateTime<Utc>,
    role: ThreadMessageRole,
    bytes: Vec<u8>,
    total_bytes: u64,
    attribution: ThreadMessageAttribution,
}

/// One parsed thread-search query. The phrase is the whole query (quotes
/// stripped when the whole query is quoted); terms are its separate words,
/// and parts are the underscore pieces of a lone identifier, so the spaced
/// lookalike can rank below the identifier itself. Terms are capped so a
/// long query cannot turn into an unbounded scan.
#[derive(Debug)]
struct SearchQuery {
    indexed: bool,
    phrase: String,
    exact_phrase: String,
    terms: Vec<String>,
    exact_terms: Vec<String>,
    parts: Vec<String>,
}

const MAX_SEARCH_TERMS: usize = 8;

fn search_terms(folded_phrase: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    for word in folded_phrase.split_whitespace() {
        let term = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
        if !term.is_empty() && !terms.iter().any(|seen| seen == term) {
            terms.push(term.to_owned());
        }
        if terms.len() == MAX_SEARCH_TERMS {
            break;
        }
    }
    terms
}

impl SearchQuery {
    fn parse(raw: &str) -> Self {
        let unquoted =
            raw.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')).map(str::trim).filter(|inner| !inner.is_empty()).unwrap_or(raw);
        let phrase = super::search_fold::fold_search_text(unquoted);
        let exact_phrase = super::search_fold::exact_search_text(unquoted);
        let terms = search_terms(&phrase);
        let exact_terms = search_terms(&exact_phrase);
        let mut parts: Vec<String> = Vec::new();
        if terms.len() == 1 && terms[0].contains('_') {
            for part in terms[0].split('_') {
                if !part.is_empty() && !parts.iter().any(|seen| seen == part) {
                    parts.push(part.to_owned());
                }
                if parts.len() == MAX_SEARCH_TERMS {
                    break;
                }
            }
            if parts.len() < 2 {
                parts.clear();
            }
        }
        Self { indexed: false, phrase, exact_phrase, terms, exact_terms, parts }
    }

    fn is_empty(&self) -> bool {
        self.phrase.is_empty()
    }

    /// The title alone carries the phrase or every term, so the hit is a
    /// title hit and its snippet stays the latest message.
    fn title_matches(&self, title: &str) -> bool {
        if self.is_empty() {
            return false;
        }
        let folded = super::search_fold::fold_search_text(title);
        folded.contains(&self.phrase) || (!self.terms.is_empty() && self.terms.iter().all(|term| folded.contains(term.as_str())))
    }

    /// Dynamic named binds for the term and part placeholders in the SQL.
    fn binds(&self) -> Vec<(String, String)> {
        let mut binds = Vec::new();
        for (index, term) in self.terms.iter().enumerate() {
            binds.push((format!(":term{index}"), term.clone()));
        }
        for (index, term) in self.exact_terms.iter().enumerate() {
            binds.push((format!(":exact_term{index}"), term.clone()));
        }
        for (index, part) in self.parts.iter().enumerate() {
            binds.push((format!(":part{index}"), part.clone()));
        }
        binds
    }
}

/// `term` present in the title or in any settled message of thread `t`.
fn present_sql(fold_function: &str, param: &str) -> String {
    format!("(instr({fold_function}(t.title),{param})>0 OR {})", message_match_sql("t.id", fold_function, param))
}

fn joined_sql(fragments: Vec<String>, joiner: &str, empty: &str) -> String {
    if fragments.is_empty() { empty.to_owned() } else { format!("({})", fragments.join(joiner)) }
}

impl Store {
    /// Search titles and all settled user/assistant text without projecting
    /// transcripts. `project_id=None` searches every project. A preferred
    /// project is a stable leading partition when searching all projects.
    pub fn search_thread_history(
        &self,
        project_id: Option<ProjectId>,
        preferred_project_id: Option<ProjectId>,
        query: Option<&str>,
        filters: &ThreadSearchFilters,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<ThreadHistorySearchPage> {
        ensure!((1..=MAX_SEARCH_LIMIT).contains(&limit), "thread search limit must be 1..={MAX_SEARCH_LIMIT}");
        if project_id.is_some() && preferred_project_id.is_some() {
            bail!("preferred_project_id is only valid for an all-project search");
        }
        let raw_query = query.unwrap_or_default().trim();
        let mut parsed = SearchQuery::parse(raw_query);
        // The fingerprint keeps the raw spelling, so a quoted query never
        // reuses a plain query cursor even when both parse alike.
        let scope = search_scope_fingerprint(project_id, preferred_project_id, filters, raw_query);
        self.with_scan_reader(|connection| {
            if self.path.is_some() {
                crate::search_fold::register_search_functions(connection)?;
            }
            let decoded = cursor.map(decode_cursor).transpose()?;
            if let Some(decoded) = &decoded {
                ensure!(decoded.version == 1 && decoded.scope == scope, "thread search cursor belongs to another query or scope");
            }
            parsed.indexed = parsed.prepare_candidates(connection)?;
            let query = &parsed.phrase;
            let exact_query = &parsed.exact_phrase;
            let (snapshot_second, snapshot_id) = match decoded.as_ref() {
                Some(cursor) => (cursor.snapshot_second, cursor.snapshot_id.clone()),
                None => search_snapshot(connection, project_id, filters, &parsed)?,
            };
            if snapshot_id.is_empty() {
                return Ok(ThreadHistorySearchPage { threads: Vec::new(), next_cursor: None });
            }

            let mut statement = connection.prepare(&search_sql(&parsed))?;
            let project = project_id.map(|id| id.to_string());
            let preferred = preferred_project_id.map(|id| id.to_string());
            let cursor_rank = decoded.as_ref().map(|value| value.last_rank);
            let cursor_second = decoded.as_ref().map(|value| value.last_second);
            let cursor_id = decoded.as_ref().map(|value| value.last_id.as_str());
            let updated_after = filters.updated_after.map(|at| at.to_rfc3339());
            let updated_before = filters.updated_before.map(|at| at.to_rfc3339());
            let row_limit = limit + 1;
            let dynamic = parsed.binds();
            let mut binds: Vec<(&str, &dyn rusqlite::ToSql)> = vec![
                (":indexed", &parsed.indexed),
                (":project", &project),
                (":preferred", &preferred),
                (":include_archived", &filters.include_archived),
                (":archived_only", &filters.archived_only),
                (":updated_after", &updated_after),
                (":updated_before", &updated_before),
                (":has_changes", &filters.has_changes),
                (":query", query),
                (":exact_query", exact_query),
                (":snapshot_second", &snapshot_second),
                (":snapshot_id", &snapshot_id),
                (":cursor_rank", &cursor_rank),
                (":cursor_second", &cursor_second),
                (":cursor_id", &cursor_id),
                (":row_limit", &row_limit),
            ];
            binds.extend(dynamic.iter().map(|(name, value)| (name.as_str(), value as &dyn rusqlite::ToSql)));
            let mut rows = statement.query(binds.as_slice())?;
            let mut found = Vec::with_capacity(limit as usize + 1);
            while let Some(row) = rows.next()? {
                // The thread columns end at roots (38); the search rank and snapshot second follow it.
                found.push(SearchRow { thread: row_to_thread(row)?, rank: row.get(42)?, created_second: row.get(43)? });
            }
            let has_more = found.len() > limit as usize;
            found.truncate(limit as usize);
            let next_cursor = if has_more {
                let last = found.last().ok_or_else(|| anyhow!("missing search cursor row"))?;
                Some(encode_cursor(&SearchCursor {
                    version: 1,
                    scope,
                    snapshot_second,
                    snapshot_id,
                    last_rank: last.rank,
                    last_second: last.created_second,
                    last_id: last.thread.id.to_string(),
                })?)
            } else {
                None
            };
            let mut hits = Vec::with_capacity(found.len());
            for row in found {
                let message_match = !parsed.is_empty() && !parsed.title_matches(&row.thread.title);
                let mut found = message_snippet(connection, row.thread.id, &parsed, message_match)?;
                // A thread can match on title words alone at the widest tier;
                // then no message carries the words, and the snippet falls
                // back to the latest message with no jump identity.
                let matched_message = message_match && found.snippet.is_some();
                if message_match && !matched_message {
                    found = message_snippet(connection, row.thread.id, &parsed, false)?;
                }
                // The identity only travels with a snippet that is the matched
                // message; a title hit's snippet is the latest message, and
                // opening it must not jump there.
                let (matched_seq, matched_item_id) = if matched_message { (found.seq, found.item_id) } else { (None, None) };
                hits.push(ThreadSearchHit {
                    thread: row.thread,
                    snippet: found.snippet,
                    matched_at: found.at,
                    matched_seq,
                    matched_item_id,
                });
            }
            let page = ThreadHistorySearchPage { threads: hits, next_cursor };
            ensure!(serde_json::to_vec(&page)?.len() <= 256 * 1024, "thread search result exceeds the 256 KiB limit");
            Ok(page)
        })
    }

    /// Read settled messages newest-page-first but return each page in
    /// conversation order. `message_seq` selects one message text continuation;
    /// `text_offset > 0` is invalid without it.
    pub fn read_thread_history(
        &self,
        thread_id: ThreadId,
        before_seq: Option<EventSeq>,
        through_seq: Option<EventSeq>,
        limit: u32,
        message_seq: Option<EventSeq>,
        text_offset: Option<u64>,
    ) -> Result<ThreadHistoryReadPage> {
        ensure!((1..=MAX_READ_LIMIT).contains(&limit), "thread history limit must be 1..={MAX_READ_LIMIT}");
        ensure!(before_seq.is_none_or(|seq| seq >= 0) && through_seq.is_none_or(|seq| seq >= 0), "history cursors must be nonnegative");
        let offset = text_offset.unwrap_or(0);
        ensure!(offset == 0 || message_seq.is_some(), "message_seq is required when text_offset is nonzero");
        ensure!(message_seq.is_none() || before_seq.is_none(), "before_seq cannot be combined with message_seq");
        ensure!(message_seq.is_none() || through_seq.is_some(), "through_seq is required when continuing an exact message");

        self.with_scan_reader(|connection| {
            let mut thread = connection
                .query_row(&format!("{THREAD_SELECT} WHERE id=?1"), [thread_id.to_string()], row_to_thread)
                .optional()?
                .ok_or_else(|| anyhow!("thread not found"))?;
            let through = through_seq.unwrap_or(thread.last_seq).min(thread.last_seq);
            thread.last_seq = through;
            if let Some(seq) = message_seq {
                ensure!(seq <= through, "message_seq is newer than through_seq");
            }
            let row_limit = if message_seq.is_some() { 1 } else { limit + 1 };
            let mut statement = connection.prepare(&read_sql())?;
            let mut rows = statement.query(named_params! {
                ":thread_id": thread_id.to_string(),
                ":through_seq": through,
                ":before_seq": before_seq,
                ":message_seq": message_seq,
                ":text_offset": i64::try_from(offset).map_err(|_| anyhow!("text_offset is too large"))?,
                ":chunk_bytes": MAX_TEXT_CHUNK_BYTES as i64 + 4,
                ":row_limit": row_limit,
            })?;
            let mut messages = Vec::with_capacity(limit as usize);
            let mut json_budget = MAX_PAGE_JSON_BYTES;
            let mut has_more = false;
            while let Some(row) = rows.next()? {
                if message_seq.is_none() && messages.len() == limit as usize {
                    has_more = true;
                    break;
                }
                let raw = read_message_row(row, thread_id)?;
                let allowance = json_budget.saturating_sub(MESSAGE_JSON_OVERHEAD);
                if !page_allows_message(allowance, !messages.is_empty()) {
                    has_more = true;
                    break;
                }
                let message = finish_message(raw, offset, allowance.max(2))?;
                let cost = serde_json::to_vec(&message.text)?.len() + MESSAGE_JSON_OVERHEAD;
                if cost > json_budget && !messages.is_empty() {
                    has_more = true;
                    break;
                }
                json_budget = json_budget.saturating_sub(cost);
                messages.push(message);
            }
            if message_seq.is_none() {
                messages.reverse();
            }
            ensure!(message_seq.is_none() || !messages.is_empty(), "message_seq does not identify a settled message");
            let next_before_seq =
                (message_seq.is_none() && has_more).then(|| messages.first().expect("history page with continuation is nonempty").seq);
            let page = ThreadHistoryReadPage { thread, messages, next_before_seq, through_seq: through };
            ensure!(serde_json::to_vec(&page)?.len() <= 256 * 1024, "thread history result exceeds the 256 KiB limit");
            Ok(page)
        })
    }
}

/// The archive filters as SQL predicates over `threads t`, shared by the search and its snapshot.
fn filter_sql() -> &'static str {
    "AND ((:archived_only=1 AND t.status='archived') OR (:archived_only=0 AND (:include_archived OR t.status!='archived')))
     AND (:updated_after IS NULL OR t.updated_at>=:updated_after)
     AND (:updated_before IS NULL OR t.updated_at<:updated_before)
     AND (:has_changes=0 OR EXISTS (SELECT 1 FROM checkpoints c WHERE c.thread_id=t.id AND c.after_commit IS NOT NULL AND c.after_commit!=c.before_commit))"
}

/// Rank tiers inside the preferred-project partition: exact phrase first,
/// then every word somewhere in the thread, then an identifier's spaced
/// parts, then any single word. Exact-accent spelling breaks ties inside a
/// tier, as before. The rank is one integer so the cursor paging stays a
/// plain keyset comparison with no repeats or gaps.
fn search_sql(parsed: &SearchQuery) -> String {
    let phrase = present_sql("search_fold", ":query");
    let exact_phrase = present_sql("search_exact", ":exact_query");
    let all_terms =
        joined_sql((0..parsed.terms.len()).map(|index| present_sql("search_fold", &format!(":term{index}"))).collect(), " AND ", "0");
    let all_exact_terms = joined_sql(
        (0..parsed.exact_terms.len()).map(|index| present_sql("search_exact", &format!(":exact_term{index}"))).collect(),
        " AND ",
        "0",
    );
    let all_parts =
        joined_sql((0..parsed.parts.len()).map(|index| present_sql("search_fold", &format!(":part{index}"))).collect(), " AND ", "0");
    let candidate = candidate_sql(parsed);
    format!(
        "WITH candidates AS (
           SELECT t.*,
             ((CASE WHEN :preferred IS NOT NULL AND t.project_id=:preferred THEN 0 ELSE 1 END) * 4
               + CASE WHEN :query='' OR {phrase} THEN 0 WHEN {all_terms} THEN 1 WHEN {all_parts} THEN 2 ELSE 3 END) * 2
               + CASE WHEN :query='' OR {exact_phrase} OR {all_exact_terms} THEN 0 ELSE 1 END AS preference_rank,
             CAST(strftime('%s',t.created_at) AS INTEGER) AS created_second
           FROM threads t
           WHERE (:project IS NULL OR t.project_id=:project)
             AND t.subagent IS NULL AND t.inbound IS NULL
             {filters}
             AND (:query='' OR {candidate})
         )
         SELECT id,project_id,title,provider_kind,provider_instance,model,effort,permission_mode,status,
                worktree_path,worktree_branch,cwd,provider_session_id,pinned,created_at,updated_at,last_seq,
                parent_thread_id,coordinator_project_id,subagent,delegation,members,origin,inbound,moved,older_at,keep_out_of_older,forked_from,diff_layout,quoted_from,tags,branch,snoozed_until,snoozed_indefinitely,snooze_woke_at,interaction_mode,comparison_group_id,archived_with,roots,last_turn_attention,problem,recap,preference_rank,created_second
         FROM candidates
         WHERE (created_second<:snapshot_second OR (created_second=:snapshot_second AND id<=:snapshot_id))
           AND (:cursor_rank IS NULL OR preference_rank>:cursor_rank
             OR (preference_rank=:cursor_rank AND (created_second<:cursor_second
               OR (created_second=:cursor_second AND id<:cursor_id))))
         ORDER BY preference_rank,created_second DESC,id DESC LIMIT :row_limit",
        filters = filter_sql(),
    )
}

/// Any word (or identifier part) in the thread makes it a candidate; the
/// rank tiers above decide how far down it sits.
fn candidate_sql(parsed: &SearchQuery) -> String {
    let mut fragments: Vec<String> = (0..parsed.terms.len()).map(|index| present_sql("search_fold", &format!(":term{index}"))).collect();
    fragments.extend((0..parsed.parts.len()).map(|index| present_sql("search_fold", &format!(":part{index}"))));
    // A query of pure punctuation has no terms; the phrase itself is the needle.
    joined_sql(fragments, " OR ", &present_sql("search_fold", ":query"))
}

fn search_snapshot(
    connection: &Connection,
    project_id: Option<ProjectId>,
    filters: &ThreadSearchFilters,
    parsed: &SearchQuery,
) -> Result<(i64, String)> {
    let sql = format!(
        "SELECT CAST(strftime('%s',t.created_at) AS INTEGER),t.id FROM threads t
         WHERE (:project IS NULL OR t.project_id=:project) AND t.subagent IS NULL AND t.inbound IS NULL {}
           AND (:query='' OR {})
         ORDER BY CAST(strftime('%s',t.created_at) AS INTEGER) DESC,t.id DESC LIMIT 1",
        filter_sql(),
        candidate_sql(parsed)
    );
    let project = project_id.map(|id| id.to_string());
    let updated_after = filters.updated_after.map(|at| at.to_rfc3339());
    let updated_before = filters.updated_before.map(|at| at.to_rfc3339());
    let dynamic = parsed.binds();
    let mut binds: Vec<(&str, &dyn rusqlite::ToSql)> = vec![
        (":indexed", &parsed.indexed),
        (":project", &project),
        (":include_archived", &filters.include_archived),
        (":archived_only", &filters.archived_only),
        (":updated_after", &updated_after),
        (":updated_before", &updated_before),
        (":has_changes", &filters.has_changes),
        (":query", &parsed.phrase),
    ];
    binds.extend(
        dynamic
            .iter()
            .filter(|(name, _)| !name.starts_with(":exact_term"))
            .map(|(name, value)| (name.as_str(), value as &dyn rusqlite::ToSql)),
    );
    Ok(connection.query_row(&sql, binds.as_slice(), |row| Ok((row.get(0)?, row.get(1)?))).optional()?.unwrap_or((0, String::new())))
}

fn message_match_sql(thread_column: &str, fold_function: &str, query_param: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM events e WHERE e.thread_id={thread_column}
          AND e.kind IN ('turn_started','assistant_message_completed')
          AND (:indexed=0 OR e.seq IN temp.history_candidates)
          AND instr({fold_function}({text}),{query_param})>0)",
        text = message_text_sql()
    )
}

fn message_text_sql() -> String {
    format!(
        "CASE WHEN e.kind='assistant_message_completed'
            THEN COALESCE(json_extract(e.payload,'$.text'),'') ELSE {user_text} END",
        user_text = user_text_sql("e.payload", false)
    )
}

fn user_text_sql(payload: &str, include_thread_id: bool) -> String {
    let thread_reference = if include_thread_id {
        "'@thread['||COALESCE(json_extract(part.value,'$.thread_id'),'')||'] '||COALESCE(json_extract(part.value,'$.title'),'')"
    } else {
        "'@'||COALESCE(json_extract(part.value,'$.title'),'')"
    };
    format!(
        "COALESCE((SELECT group_concat(CASE json_extract(part.value,'$.type')
          WHEN 'text' THEN COALESCE(json_extract(part.value,'$.text'),'')
          WHEN 'file_mention' THEN '@'||COALESCE(json_extract(part.value,'$.path'),'')
          WHEN 'thread_reference' THEN {thread_reference}
          WHEN 'skill' THEN '$'||COALESCE(json_extract(part.value,'$.name'),'')
          WHEN 'mention' THEN '@'||COALESCE(json_extract(part.value,'$.display_name'),json_extract(part.value,'$.name'),'')
          WHEN 'thread_message' THEN COALESCE(json_extract(part.value,'$.body'),'')
          WHEN 'agent_results' THEN COALESCE((SELECT group_concat(COALESCE(json_extract(item.value,'$.title'),'')||' '||
            COALESCE(json_extract(item.value,'$.result'),json_extract(item.value,'$.error'),''),' ')
            FROM json_each(json_extract(part.value,'$.items')) item),'')
          WHEN 'image' THEN '[image]'
          WHEN 'attachment' THEN '['||COALESCE(json_extract(part.value,'$.name'),'')||']'
          ELSE '' END,'') FROM json_each(json_extract({payload},'$.message.parts')) part),'')"
    )
}

/// One message's snippet and identity, for a search hit.
struct MessageSnippet {
    snippet: Option<String>,
    at: Option<DateTime<Utc>>,
    seq: Option<EventSeq>,
    item_id: Option<MessageId>,
}

fn message_snippet(connection: &Connection, thread_id: ThreadId, parsed: &SearchQuery, require_match: bool) -> Result<MessageSnippet> {
    let user_text = user_text_sql("e.payload", false);
    let assistant_text = corrected_assistant_text_sql("e", "9223372036854775807");
    // The snippet follows the same tiers as retrieval: a phrase message
    // first, then the message carrying the most query words, newest first
    // inside a tier. The window starts near the first matched word so the
    // snippet shows the matched region, not just the message head. Folded
    // offsets can drift a little from the original where folding expands a
    // letter; the 80 character lead absorbs that.
    let mut needles: Vec<String> = vec![":query".to_owned()];
    needles.extend((0..parsed.terms.len()).map(|index| format!(":term{index}")));
    needles.extend((0..parsed.parts.len()).map(|index| format!(":part{index}")));
    let positions = needles.iter().map(|param| format!("SELECT instr(folded,{param}) AS pos")).collect::<Vec<_>>().join(" UNION ALL ");
    let word_hits = needles[1..].iter().map(|param| format!("(instr(folded,{param})>0)")).collect::<Vec<_>>().join("+");
    let word_hits = if word_hits.is_empty() { "0".to_owned() } else { word_hits };
    let any_match = needles.iter().map(|param| format!("instr(folded,{param})>0")).collect::<Vec<_>>().join(" OR ");
    let sql = format!(
        "WITH texts AS (SELECT e.at,e.seq,json_extract(e.payload,'$.message_id') AS message_id,
           CASE WHEN e.kind='assistant_message_completed'
           THEN CASE WHEN :require_match THEN COALESCE(json_extract(e.payload,'$.text'),'') ELSE {assistant_text} END ELSE {user_text} END AS text
         FROM events e WHERE e.thread_id=:thread_id AND e.kind IN ('turn_started','assistant_message_completed')
            AND (:indexed=0 OR e.seq IN temp.history_candidates)),
         normalized AS MATERIALIZED (SELECT *,search_fold(text) AS folded FROM texts),
         scored AS (SELECT at,seq,message_id,text,
           (SELECT min(pos) FROM ({positions}) WHERE pos>0) AS match_pos,
           (instr(folded,:query)>0) AS phrase_hit,
           ({word_hits}) AS word_hits
         FROM normalized WHERE NOT :require_match OR ({any_match}))
         SELECT CASE WHEN :require_match THEN CAST(substr(text,CASE WHEN match_pos>81 THEN match_pos-80 ELSE 1 END,240) AS BLOB)
                     ELSE CAST(substr(CAST(text AS BLOB),1,:bytes) AS BLOB) END,
           length(CAST(text AS BLOB)),
           CASE WHEN :require_match AND match_pos>81 THEN match_pos-80 ELSE 1 END,
           length(text),at,seq,message_id
         FROM scored ORDER BY phrase_hit DESC,word_hits DESC,seq DESC LIMIT 1"
    );
    let thread = thread_id.to_string();
    let bytes = MAX_SNIPPET_BYTES as i64 + 4;
    let dynamic = parsed.binds();
    let indexed = parsed.indexed && require_match;
    let mut binds: Vec<(&str, &dyn rusqlite::ToSql)> = vec![
        (":indexed", &indexed),
        (":thread_id", &thread),
        (":bytes", &bytes),
        (":require_match", &require_match),
        (":query", &parsed.phrase),
    ];
    // Exact-term binds are not referenced here; SQLite rejects surplus named
    // binds only when they are unknown to the statement, so pass just the
    // term and part binds this SQL names.
    binds.extend(
        dynamic
            .iter()
            .filter(|(name, _)| !name.starts_with(":exact_term"))
            .map(|(name, value)| (name.as_str(), value as &dyn rusqlite::ToSql)),
    );
    let row = connection
        .query_row(&sql, binds.as_slice(), |row| {
            Ok((
                row.get::<_, Option<Vec<u8>>>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, EventSeq>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .optional()?;
    // `substr` of a zero-length blob is NULL: a thinking-only or media-only message has no text.
    let empty = MessageSnippet { snippet: None, at: None, seq: None, item_id: None };
    let Some((Some(bytes), total, start, total_chars, at, seq, message_id)) = row else { return Ok(empty) };
    if total <= 0 || bytes.is_empty() {
        return Ok(empty);
    }
    let mut snippet = valid_utf8_prefix(&bytes, MAX_SNIPPET_BYTES)?.to_owned();
    let windowed = require_match && start > 1;
    let cut_tail = if require_match {
        start - 1 + (snippet.chars().count() as i64) < total_chars
    } else {
        snippet.len() < usize::try_from(total.max(0)).unwrap_or(usize::MAX)
    };
    if cut_tail {
        while snippet.len() + '…'.len_utf8() > MAX_SNIPPET_BYTES {
            snippet.pop();
        }
        snippet.push('…');
    }
    if windowed {
        snippet = format!("…{snippet}");
    }
    Ok(MessageSnippet {
        snippet: Some(snippet),
        at: Some(parse_time(at).map_err(anyhow::Error::from)?),
        seq: Some(seq),
        item_id: message_id.and_then(|id| parse_uuid(id).ok()),
    })
}

/// Select the semantic final answer while keeping immutable event/cursor identity.
/// The partial recovery index makes the usual no-correction case a cheap lookup.
pub(crate) fn corrected_assistant_text_sql(event: &str, through: &str) -> String {
    format!(
        "COALESCE((SELECT json_extract(r.payload,'$.blocks[#-1].text') FROM events r
        WHERE r.thread_id={event}.thread_id AND r.turn_id={event}.turn_id
          AND r.kind='assistant_message_blocks_recovered' AND r.seq<={through}
          AND json_extract(r.payload,'$.message_id')=json_extract({event}.payload,'$.message_id')
        ORDER BY r.seq DESC LIMIT 1),json_extract({event}.payload,'$.text'),'')"
    )
}

fn read_sql() -> String {
    let assistant_text = corrected_assistant_text_sql("e", ":through_seq");
    let user_text = user_text_sql("e.payload", true);
    format!(
        "WITH texts AS (
          SELECT e.seq,e.turn_id,e.at,e.kind,
            CASE WHEN e.kind='assistant_message_completed' THEN {assistant_text}
                 ELSE {user_text} END AS text
          FROM events e
          WHERE e.thread_id=:thread_id AND e.kind IN ('turn_started','assistant_message_completed')
            AND e.seq<=:through_seq AND (:message_seq IS NOT NULL OR :before_seq IS NULL OR e.seq<:before_seq)
            AND (:message_seq IS NULL OR e.seq=:message_seq)
        )
        SELECT seq,turn_id,at,kind,
          CAST(substr(CAST(text AS BLOB),:text_offset+1,:chunk_bytes) AS BLOB),
          length(CAST(text AS BLOB))
        FROM texts ORDER BY seq DESC LIMIT :row_limit"
    )
}

fn read_message_row(row: &rusqlite::Row<'_>, thread_id: ThreadId) -> Result<MessageRow> {
    let kind: String = row.get(3)?;
    let role = if kind == "assistant_message_completed" { ThreadMessageRole::Assistant } else { ThreadMessageRole::User };
    let attribution = if role == ThreadMessageRole::Assistant {
        ThreadMessageAttribution { kind: ThreadMessageAttributionKind::Agent, thread_id: Some(thread_id) }
    } else {
        ThreadMessageAttribution { kind: ThreadMessageAttributionKind::User, thread_id: None }
    };
    Ok(MessageRow {
        seq: row.get(0)?,
        turn_id: row.get::<_, Option<String>>(1)?.map(parse_uuid).transpose()?,
        at: parse_time(row.get(2)?)?,
        role,
        // `substr` of a zero-length blob is NULL: a thinking-only answer has no text.
        bytes: row.get::<_, Option<Vec<u8>>>(4)?.unwrap_or_default(),
        total_bytes: u64::try_from(row.get::<_, i64>(5)?).map_err(|_| anyhow!("stored message has an invalid byte length"))?,
        attribution,
    })
}

fn finish_message(row: MessageRow, offset: u64, json_allowance: usize) -> Result<ThreadHistoryMessage> {
    ensure!(offset <= row.total_bytes, "text_offset is beyond the message text");
    let candidate = valid_utf8_prefix(&row.bytes, MAX_TEXT_CHUNK_BYTES)?;
    let text = candidate[..json_prefix_bytes(candidate, json_allowance)?].to_owned();
    ensure!(!text.is_empty() || offset == row.total_bytes, "JSON result budget is too small to make progress through message text");
    let next = offset + text.len() as u64;
    let truncated = next < row.total_bytes;
    Ok(ThreadHistoryMessage {
        seq: row.seq,
        turn_id: row.turn_id,
        role: row.role,
        text,
        created_at: row.at,
        attribution: row.attribution,
        text_offset: offset,
        next_text_offset: truncated.then_some(next),
        text_truncated: truncated,
    })
}

fn page_allows_message(json_allowance: usize, already_has_messages: bool) -> bool {
    // Two quotes plus the largest single-character JSON escape. Ending the
    // page here guarantees that a later row cannot turn prior valid results
    // into a whole-request error merely because only 1..7 bytes remain.
    !already_has_messages || json_allowance >= 8
}

fn valid_utf8_prefix(bytes: &[u8], max_bytes: usize) -> Result<&str> {
    let end = bytes.len().min(max_bytes);
    match std::str::from_utf8(&bytes[..end]) {
        Ok(text) => Ok(text),
        Err(error) if error.error_len().is_none() => Ok(std::str::from_utf8(&bytes[..error.valid_up_to()])?),
        Err(error) => Err(anyhow!("stored message text is not UTF-8 at byte {}", error.valid_up_to())),
    }
}

/// Return a UTF-8 byte boundary whose JSON string encoding fits `budget`.
/// `serde_json` emits two surrounding quotes and escapes JSON controls.
fn json_prefix_bytes(text: &str, budget: usize) -> Result<usize> {
    ensure!(budget >= 2, "JSON result budget is too small for message text");
    let mut encoded = 2usize;
    for (index, character) in text.char_indices() {
        let cost = match character {
            '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
            '\u{0}'..='\u{1f}' => 6,
            _ => character.len_utf8(),
        };
        if encoded + cost > budget {
            return Ok(index);
        }
        encoded += cost;
    }
    Ok(text.len())
}

fn search_scope_fingerprint(
    project_id: Option<ProjectId>,
    preferred_project_id: Option<ProjectId>,
    filters: &ThreadSearchFilters,
    query: &str,
) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in format!(
        "{}|{}|{}|{}|{}|{}|{}|{}",
        project_id.map_or(String::new(), |id| id.to_string()),
        preferred_project_id.map_or(String::new(), |id| id.to_string()),
        filters.include_archived,
        filters.archived_only,
        filters.updated_after.map_or(String::new(), |at| at.to_rfc3339()),
        filters.updated_before.map_or(String::new(), |at| at.to_rfc3339()),
        filters.has_changes,
        query
    )
    .bytes()
    {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn encode_cursor(cursor: &SearchCursor) -> Result<String> {
    Ok(hex_encode(&serde_json::to_vec(cursor)?))
}

fn decode_cursor(value: &str) -> Result<SearchCursor> {
    serde_json::from_slice(&hex_decode(value)?).map_err(|_| anyhow!("invalid thread search cursor"))
}

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0xf) as usize] as char);
    }
    output
}

fn hex_decode(value: &str) -> Result<Vec<u8>> {
    let bytes = value.as_bytes();
    if !value.is_ascii() || !bytes.len().is_multiple_of(2) || bytes.len() > 2048 {
        bail!("invalid thread search cursor");
    }
    bytes.as_chunks::<2>().0.iter().map(|pair| Ok((hex_nibble(pair[0])? << 4) | hex_nibble(pair[1])?)).collect()
}

fn hex_nibble(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => bail!("invalid thread search cursor"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert_project(store: &Store, id: ProjectId, now: DateTime<Utc>) {
        store
            .project_insert(&Project {
                repo: None,
                repos: Vec::new(),
                id,
                name: "History fixture".into(),
                path: format!("/tmp/{id}"),
                is_git: false,
                worktrees_default: Some(false),
                task_prefix: None,
                brief_in_all_threads: false,
                coordinator: None,
                space_id: None,
                created_at: now,
                updated_at: now,
                kind: Default::default(),
                members: Vec::new(),
                worktree_copy: Vec::new(),
                roots: Vec::new(),
                roots_revision: 0,
                worktree_seed: true,
                instructions_offer_dismissed: false,
            })
            .unwrap();
    }

    fn thread(project_id: ProjectId, title: &str, created_at: DateTime<Utc>) -> Thread {
        Thread {
            roots: Vec::new(),
            id: uuid::Uuid::now_v7(),
            project_id,
            title: title.into(),
            provider: ProviderInstance { kind: ProviderKind::Codex, instance: "default".into() },
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: "/tmp".into(),
            provider_session_id: None,
            pinned: false,
            created_at,
            updated_at: created_at,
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
        }
    }

    #[test]
    fn recovered_answer_overlays_semantic_reads_without_rewriting_source_or_snapshot() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = uuid::Uuid::now_v7();
        insert_project(&store, project, now);
        let thread = thread(project, "OMP recovery", now);
        store.thread_upsert(&thread).unwrap();
        let mut events: Vec<ThreadEvent> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/omp-recovered-boundaries.json")).unwrap();
        let correction = events.pop().unwrap();
        for event in events {
            store.event_append(thread.id, event.turn_id, event.payload).unwrap();
        }
        let original = store.events_for_thread(thread.id).unwrap();
        let through = original.last().unwrap().seq;
        let before = store.read_thread_history(thread.id, None, Some(through), 10, None, None).unwrap();
        let assistant = before.messages.iter().find(|m| m.role == ThreadMessageRole::Assistant).unwrap();
        let original_text = assistant.text.clone();
        let source_seq = assistant.seq;
        let EventPayload::AssistantMessageBlocksRecovered { blocks, .. } = &correction.payload else { unreachable!() };
        let exact = blocks.last().unwrap().text.clone();
        store.event_append(thread.id, correction.turn_id, correction.payload).unwrap();
        let after = store.read_thread_history(thread.id, None, None, 10, None, None).unwrap();
        let recovered = after.messages.iter().find(|m| m.role == ThreadMessageRole::Assistant).unwrap();
        assert_eq!(recovered.text, exact);
        assert_eq!(recovered.seq, source_seq);
        assert_eq!(recovered.attribution.thread_id, Some(thread.id));
        let frozen = store.read_thread_history(thread.id, None, Some(through), 10, None, None).unwrap();
        assert_eq!(frozen.messages.iter().find(|m| m.role == ThreadMessageRole::Assistant).unwrap().text, original_text);
        let canonical = store.thread_message_events(thread.id, after.through_seq, None, 10).unwrap();
        assert!(canonical.iter().any(|e| matches!(&e.payload, EventPayload::AssistantMessageCompleted { text, .. } if text == &exact)));
        assert_eq!(
            serde_json::to_value(store.events_for_thread_through(thread.id, through).unwrap()).unwrap(),
            serde_json::to_value(original).unwrap()
        );
        let continued = store
            .read_thread_history(thread.id, None, Some(after.through_seq), 1, Some(source_seq), Some("Recovered answer\n\n".len() as u64))
            .unwrap();
        assert_eq!(continued.messages[0].text, exact["Recovered answer\n\n".len()..]);
    }

    #[test]
    fn search_filters_compose_archived_date_and_changes() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        let mut archived_changed = thread(project, "Archived with changes", now - chrono::Duration::days(2));
        archived_changed.status = ThreadStatus::Archived;
        let mut archived_plain = thread(project, "Archived plain", now - chrono::Duration::days(40));
        archived_plain.status = ThreadStatus::Archived;
        let active_changed = thread(project, "Active with changes", now - chrono::Duration::days(1));
        for th in [&archived_changed, &archived_plain, &active_changed] {
            store.thread_upsert(th).unwrap();
        }
        // A checkpoint that ends on another commit: the thread changed files.
        for th in [&archived_changed, &active_changed] {
            store
                .checkpoint_upsert(&Checkpoint {
                    turn_id: uuid::Uuid::now_v7(),
                    thread_id: th.id,
                    before: "aaa".into(),
                    after: Some("bbb".into()),
                    provider_turn_id: None,
                    provider_turn_end: None,
                    created_at: now,
                    repos: Vec::new(),
                    incomplete: false,
                })
                .unwrap();
        }
        let ids = |page: &ThreadHistorySearchPage| page.threads.iter().map(|hit| hit.thread.id).collect::<Vec<_>>();

        let archived_only = ThreadSearchFilters { archived_only: true, ..Default::default() };
        let page = store.search_thread_history(Some(project), None, None, &archived_only, None, 10).unwrap();
        assert_eq!(ids(&page).len(), 2);
        assert!(ids(&page).contains(&archived_changed.id) && ids(&page).contains(&archived_plain.id));

        let recent =
            ThreadSearchFilters { archived_only: true, updated_after: Some(now - chrono::Duration::days(7)), ..Default::default() };
        let page = store.search_thread_history(Some(project), None, None, &recent, None, 10).unwrap();
        assert_eq!(ids(&page), vec![archived_changed.id]);

        let changed = ThreadSearchFilters { include_archived: true, has_changes: true, ..Default::default() };
        let page = store.search_thread_history(Some(project), None, None, &changed, None, 10).unwrap();
        assert_eq!(ids(&page).len(), 2);
        assert!(ids(&page).contains(&archived_changed.id) && ids(&page).contains(&active_changed.id));

        // Filters compose, and a cursor from another filter set is refused.
        let both = ThreadSearchFilters {
            archived_only: true,
            has_changes: true,
            updated_before: Some(now - chrono::Duration::days(1)),
            ..Default::default()
        };
        let page = store.search_thread_history(Some(project), None, None, &both, None, 1).unwrap();
        assert_eq!(ids(&page), vec![archived_changed.id]);
        let paged = store.search_thread_history(Some(project), None, None, &archived_only, None, 1).unwrap();
        let cursor = paged.next_cursor.unwrap();
        assert!(store.search_thread_history(Some(project), None, None, &both, Some(&cursor), 1).is_err());
    }

    #[test]
    fn postings_preserve_search_pages_and_track_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.sqlite");
        let store = Store::open(&path).unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        let mut seqs = vec![];
        for i in 0..35 {
            let t = thread(project, "General", now - chrono::Duration::seconds(i));
            store.thread_upsert(&t).unwrap();
            let text = if i == 0 { "unique-before" } else { "r\u{e9}sum\u{e9} STRASSE a\"b \u{65e5}\u{672c}\u{8a9e} cache retry" };
            let event = store
                .event_append(
                    t.id,
                    Some(uuid::Uuid::now_v7()),
                    EventPayload::TurnStarted {
                        message_id: uuid::Uuid::now_v7(),
                        message: UserMessage::text(text),
                        interaction_mode: Default::default(),
                    },
                )
                .unwrap();
            seqs.push(event.seq);
        }
        let pages = |store: &Store| {
            ["resume", "stra\u{df}e", "a\"b", "\u{65e5}\u{672c}\u{8a9e}", "cache_retry", "cache retry", "it", "unique-before", "nothing"]
                .map(|q| {
                    let first = store.search_thread_history(None, None, Some(q), &ThreadSearchFilters::default(), None, 4).unwrap();
                    let second = first.next_cursor.as_deref().map(|cursor| {
                        store.search_thread_history(None, None, Some(q), &ThreadSearchFilters::default(), Some(cursor), 4).unwrap()
                    });
                    serde_json::to_vec(&(first, second)).unwrap()
                })
        };
        let before = pages(&store);
        assert!(store.index_history_step().unwrap());
        assert_eq!(pages(&store), before);
        drop(store);
        let store = Store::open(&path).unwrap();
        while store.index_history_step().unwrap() {}
        assert_eq!(pages(&store), before);
        let count = |q| store.search_thread_history(None, None, Some(q), &ThreadSearchFilters::default(), None, 10).unwrap().threads.len();
        assert_eq!(count("unique-before"), 1);
        store
            .with(|conn| {
                conn.execute("UPDATE events SET payload=json_set(payload,'$.message.parts[0].text','after-edit') WHERE seq=?", [seqs[0]])?;
                Ok(())
            })
            .unwrap();
        assert_eq!(count("after-edit"), 1);
        assert_eq!(count("unique-before"), 0);
        assert!(store.index_history_step().unwrap());
        assert_eq!(count("after-edit"), 1);
        store
            .with(|conn| {
                conn.execute("DELETE FROM events WHERE seq=?", [seqs[0]])?;
                Ok(())
            })
            .unwrap();
        assert_eq!(count("after-edit"), 0);
        assert!(store.index_history_step().unwrap());
        store
            .with(|c| {
                let n: i64 = c.query_row("SELECT count(*) FROM history_fts WHERE rowid=?", [seqs[0]], |r| r.get(0))?;
                assert_eq!(n, 0);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn file_search_uses_the_message_index_and_a_separate_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("history.sqlite")).unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        store.thread_upsert(&thread(project, "Café", now)).unwrap();
        store
            .with_scan_reader(|reader| {
                assert!(store.conn.try_lock().is_ok());
                assert!(reader.is_readonly(rusqlite::MAIN_DB)?);
                crate::search_fold::register_search_functions(reader)?;
                SearchQuery::parse("cafe").prepare_candidates(reader)?;
                let sql =
                    format!("EXPLAIN QUERY PLAN SELECT t.id FROM threads t WHERE {}", message_match_sql("t.id", "search_fold", ":query"));
                let mut statement = reader.prepare(&sql)?;
                let plan = statement
                    .query_map(named_params! {":query":"cafe", ":indexed":true}, |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert!(plan.iter().any(|step| step.contains("events_history_messages")), "{plan:?}");
                Ok(())
            })
            .unwrap();
        let page = store.search_thread_history(None, None, Some("cafe"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
    }

    #[test]
    fn search_is_accent_insensitive_and_ranks_exact_matches_first() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        let plain = thread(project, "Cafe plain", now);
        let accented = thread(project, "Café accented", now - chrono::Duration::seconds(1));
        let decomposed = thread(project, "Cafe\u{301} decomposed", now - chrono::Duration::seconds(2));
        let hindi = thread(project, "किताब notes", now - chrono::Duration::seconds(3));
        for item in [&plain, &accented, &decomposed, &hindi] {
            store.thread_upsert(item).unwrap();
        }
        store
            .event_append(
                plain.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::AssistantMessageCompleted {
                    message_id: uuid::Uuid::now_v7(),
                    origin: EventOrigin::default(),
                    text: "résumé attached".into(),
                    thinking: None,
                },
            )
            .unwrap();

        // A plain query finds every spelling; the exact-accent title leads
        // even though the plain one is newer.
        let page = store.search_thread_history(Some(project), None, Some("café"), &ThreadSearchFilters::default(), None, 10).unwrap();
        let titles: Vec<&str> = page.threads.iter().map(|hit| hit.thread.title.as_str()).collect();
        assert_eq!(titles.first(), Some(&"Café accented"));
        assert_eq!(titles.len(), 3);

        let page = store.search_thread_history(Some(project), None, Some("cafe"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(page.threads.len(), 3);
        assert_eq!(page.threads[0].thread.id, plain.id);

        // Message text folds too, and snippets still come back.
        let page = store.search_thread_history(Some(project), None, Some("resume"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        assert!(page.threads[0].snippet.as_deref().unwrap().contains("résumé"));

        // Indic vowel signs are not stripped: the signed spelling matches,
        // the unsigned one does not.
        let page = store.search_thread_history(Some(project), None, Some("किता"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        let page = store.search_thread_history(Some(project), None, Some("कताब"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert!(page.threads.is_empty());
    }

    #[test]
    fn search_ranks_phrase_then_all_words_then_some_words() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        // Newest first in creation order, so ranking has to beat recency.
        let some = thread(project, "alpha only", now);
        let spaced = thread(project, "deploy script notes", now - chrono::Duration::seconds(1));
        let identifier = thread(project, "the deploy_script flag", now - chrono::Duration::seconds(2));
        let scattered = thread(project, "beta first", now - chrono::Duration::seconds(3));
        let phrase = thread(project, "alpha beta together", now - chrono::Duration::seconds(4));
        for item in [&some, &spaced, &identifier, &scattered, &phrase] {
            store.thread_upsert(item).unwrap();
        }
        // The scattered thread carries the second word only in a message,
        // far into a long answer, so its snippet must window to the match.
        let filler = "padding ".repeat(60);
        store
            .event_append(
                scattered.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::AssistantMessageCompleted {
                    message_id: uuid::Uuid::now_v7(),
                    origin: EventOrigin::default(),
                    text: format!("{filler}alpha turns up late"),
                    thinking: None,
                },
            )
            .unwrap();

        let titles = |page: &ThreadHistorySearchPage| page.threads.iter().map(|hit| hit.thread.title.clone()).collect::<Vec<_>>();
        let page = store.search_thread_history(Some(project), None, Some("alpha beta"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(titles(&page), vec!["alpha beta together", "beta first", "alpha only"]);
        let scattered_hit = &page.threads[1];
        assert!(scattered_hit.snippet.as_deref().unwrap().contains("alpha turns up late"));
        assert!(scattered_hit.matched_seq.is_some());

        // A quoted phrase keeps exact phrase hits first and still falls back
        // to all-words and some-words threads after them, no mode toggle.
        let page =
            store.search_thread_history(Some(project), None, Some("\"alpha beta\""), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(titles(&page), vec!["alpha beta together", "beta first", "alpha only"]);

        // The identifier itself outranks its parts separated by spaces.
        let page =
            store.search_thread_history(Some(project), None, Some("deploy_script"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(titles(&page), vec!["the deploy_script flag", "deploy script notes"]);

        // Paging across tiers stays stable: every hit once, in rank order.
        let mut seen: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = store
                .search_thread_history(Some(project), None, Some("alpha beta"), &ThreadSearchFilters::default(), cursor.as_deref(), 1)
                .unwrap();
            seen.extend(titles(&page));
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(seen, vec!["alpha beta together", "beta first", "alpha only"]);
    }

    #[test]
    fn search_matches_old_messages_and_cursor_is_scope_bound_and_update_stable() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        let mut first = thread(project, "Duplicate", now - chrono::Duration::seconds(2));
        let second = thread(project, "Duplicate", now - chrono::Duration::seconds(1));
        store.thread_upsert(&first).unwrap();
        store.thread_upsert(&second).unwrap();
        let needle_message = uuid::Uuid::now_v7();
        let needle_seq = store
            .event_append(
                first.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::TurnStarted {
                    message_id: needle_message,
                    message: UserMessage::text("needle in an old turn"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        store
            .event_append(
                first.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::AssistantMessageCompleted {
                    message_id: uuid::Uuid::now_v7(),
                    origin: EventOrigin::default(),
                    text: "newest unrelated answer".into(),
                    thinking: None,
                },
            )
            .unwrap();

        let page = store.search_thread_history(Some(project), None, Some("needle"), &ThreadSearchFilters::default(), None, 1).unwrap();
        assert_eq!(page.threads[0].thread.id, first.id);
        assert!(page.threads[0].snippet.as_deref().unwrap().contains("needle"));
        // A message hit identifies the matched message, so opening it can jump there.
        assert_eq!(page.threads[0].matched_seq, Some(needle_seq.seq));
        assert_eq!(page.threads[0].matched_item_id, Some(needle_message));
        // A title-only hit carries no jump identity: its snippet is the latest message.
        let page = store.search_thread_history(Some(project), None, Some("Duplicate"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert!(page.threads.iter().all(|hit| hit.matched_seq.is_none() && hit.matched_item_id.is_none()));

        let page = store.search_thread_history(Some(project), None, None, &ThreadSearchFilters::default(), None, 1).unwrap();
        let cursor = page.next_cursor.unwrap();
        first.updated_at = now + chrono::Duration::hours(1);
        store.thread_upsert(&first).unwrap();
        let next = store.search_thread_history(Some(project), None, None, &ThreadSearchFilters::default(), Some(&cursor), 1).unwrap();
        assert_eq!(next.threads.len(), 1);
        assert_ne!(next.threads[0].thread.id, page.threads[0].thread.id);
        assert!(
            store.search_thread_history(Some(project), None, Some("other"), &ThreadSearchFilters::default(), Some(&cursor), 1).is_err()
        );
        assert!(store.search_thread_history(Some(project), None, None, &ThreadSearchFilters::default(), Some("💥"), 1).is_err());
    }

    fn subagent_info(root: ThreadId, task_id: &str) -> SubagentInfo {
        SubagentInfo {
            task_id: task_id.into(),
            root_thread_id: root,
            parent_turn_id: uuid::Uuid::now_v7(),
            tool_call_id: Some("toolu_1".into()),
            provider_thread_id: None,
            agent_type: Some("Explore".into()),
            status: RuntimeTaskStatus::Running,
            backgrounded: false,
            last_tool_name: None,
            detail: None,
            progress: None,
            result: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities::default(),
            transcript: true,
            started_at: Utc::now(),
            completed_at: None,
        }
    }

    #[test]
    fn migration_17_adds_the_subagent_marker_without_touching_existing_threads() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::schema::migrate_to(&conn, 16).unwrap();
        conn.execute_batch(
            "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES ('p1', 'koko', '/k', 0, '2026-09-01T00:00:00+00:00', '2026-09-01T00:00:00+00:00');
             INSERT INTO threads(id, project_id, title, provider_kind, provider_instance, permission_mode, status, cwd, created_at, updated_at, last_seq, pinned)
               VALUES ('t1', 'p1', 'Old thread', 'codex', 'codex', 'supervised', 'idle', '/k', '2026-09-01T00:00:00+00:00', '2026-09-02T00:00:00+00:00', 0, 0);",
        )
        .unwrap();
        crate::schema::migrate(&conn).unwrap();
        let subagent: Option<String> = conn.query_row("SELECT subagent FROM threads WHERE id = 't1'", [], |r| r.get(0)).unwrap();
        assert!(subagent.is_none());
        assert_eq!(conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(), crate::schema::migration_count() as i64);
    }

    #[test]
    fn subagent_threads_roundtrip_are_found_by_task_and_stay_out_of_search() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        let now = Utc::now();
        insert_project(&store, project, now);
        let root = thread(project, "needle parent", now);
        store.thread_upsert(&root).unwrap();
        let mut child = thread(project, "needle child", now);
        child.parent_thread_id = Some(root.id);
        child.subagent = Some(subagent_info(root.id, "task-1"));
        store.thread_upsert(&child).unwrap();

        let found = store.subagent_thread_find(root.id, "task-1").unwrap().unwrap();
        assert_eq!(found.id, child.id);
        assert_eq!(found.subagent, child.subagent);
        assert!(store.subagent_thread_find(root.id, "other").unwrap().is_none());
        assert_eq!(store.subagent_children(root.id).unwrap().len(), 1);
        assert!(store.subagent_children(child.id).unwrap().is_empty());
        // A task maps to exactly one child thread.
        let mut duplicate = thread(project, "dup", now);
        duplicate.subagent = Some(subagent_info(root.id, "task-1"));
        assert!(store.thread_upsert(&duplicate).is_err());
        // An ordinary write never drops the marker.
        let mut plain = found.clone();
        plain.subagent = None;
        plain.title = "renamed".into();
        store.thread_upsert(&plain).unwrap();
        assert!(store.thread_get(child.id).unwrap().unwrap().subagent.is_some());

        assert_eq!(store.threads_list(None, false).unwrap().len(), 2);
        let page = store.search_thread_history(Some(project), None, Some("needle"), &ThreadSearchFilters::default(), None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        assert_eq!(page.threads[0].thread.id, root.id);
        let page = store.search_thread_history(Some(project), None, None, &ThreadSearchFilters::default(), None, 10).unwrap();
        assert!(page.threads.iter().all(|hit| hit.thread.subagent.is_none()));
    }

    #[test]
    fn read_pages_by_sequence_and_continues_json_heavy_giant_text() {
        let store = Store::open_in_memory().unwrap();
        let project = uuid::Uuid::now_v7();
        insert_project(&store, project, Utc::now());
        let thread = thread(project, "History", Utc::now());
        store.thread_upsert(&thread).unwrap();
        let first = store
            .event_append(
                thread.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::TurnStarted {
                    message_id: uuid::Uuid::now_v7(),
                    message: UserMessage {
                        parts: vec![ContentPart::ThreadReference {
                            thread_id: thread.id,
                            title: "Source".into(),
                            project_id: Some(project),
                            agent: None,
                            folder: None,
                        }],
                    },
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        let giant = "\n\"\\".repeat(20_000);
        let second = store
            .event_append(
                thread.id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::AssistantMessageCompleted {
                    message_id: uuid::Uuid::now_v7(),
                    origin: EventOrigin::default(),
                    text: giant.clone(),
                    thinking: None,
                },
            )
            .unwrap();
        let page = store.read_thread_history(thread.id, None, None, 2, None, None).unwrap();
        assert_eq!(page.messages[0].seq, first.seq);
        assert!(page.messages[0].text.contains("@thread["));
        let chunk = &page.messages[1];
        assert_eq!(chunk.seq, second.seq);
        assert!(chunk.text_truncated);
        assert!(
            serde_json::to_vec(&page.messages.iter().map(|message| &message.text).collect::<Vec<_>>()).unwrap().len() < MAX_PAGE_JSON_BYTES
        );
        let continued =
            store.read_thread_history(thread.id, None, Some(page.through_seq), 1, Some(second.seq), chunk.next_text_offset).unwrap();
        assert_eq!(continued.messages[0].text_offset, chunk.next_text_offset.unwrap());
        assert!(!continued.messages[0].text.is_empty());

        let escaped = "\"\\\n".repeat(10_000);
        let prefix = json_prefix_bytes(&escaped, 19).unwrap();
        assert!(prefix > 0 && prefix < escaped.len());
        assert!(serde_json::to_vec(&escaped[..prefix]).unwrap().len() <= 19);
        assert_eq!(json_prefix_bytes(&escaped, 3).unwrap(), 0);
        assert!(!page_allows_message(7, true));
        assert!(page_allows_message(8, true));
        assert!(page_allows_message(2, false));
    }

    #[test]
    fn empty_answer_text_reads_as_an_empty_message() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = uuid::Uuid::now_v7();
        insert_project(&store, project, now);
        let thread = thread(project, "Thinking only", now);
        store.thread_upsert(&thread).unwrap();
        let turn = Some(uuid::Uuid::now_v7());
        for payload in [
            serde_json::json!({ "kind": "turn_started", "message_id": uuid::Uuid::now_v7(), "message": { "parts": [{ "type": "text", "text": "hi" }] } }),
            serde_json::json!({ "kind": "assistant_message_completed", "message_id": uuid::Uuid::now_v7(), "text": "", "thinking": "only thoughts" }),
            serde_json::json!({ "kind": "assistant_message_completed", "message_id": uuid::Uuid::now_v7(), "text": "done" }),
        ] {
            store.event_append(thread.id, turn, serde_json::from_value(payload).unwrap()).unwrap();
        }
        let page = store.read_thread_history(thread.id, None, None, 10, None, Some(0)).unwrap();
        let texts: Vec<_> = page.messages.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(texts, ["hi", "", "done"]);
        assert!(page.messages.iter().all(|m| !m.text_truncated));
    }

    #[test]
    fn search_snippet_tolerates_a_thinking_only_newest_answer() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = uuid::Uuid::now_v7();
        insert_project(&store, project, now);
        let mut archived = thread(project, "Thinking only", now);
        archived.status = ThreadStatus::Archived;
        store.thread_upsert(&archived).unwrap();
        let turn = Some(uuid::Uuid::now_v7());
        for payload in [
            serde_json::json!({ "kind": "turn_started", "message_id": uuid::Uuid::now_v7(), "message": { "parts": [{ "type": "text", "text": "needle in a turn" }] } }),
            serde_json::json!({ "kind": "assistant_message_completed", "message_id": uuid::Uuid::now_v7(), "text": "", "thinking": "only thoughts" }),
        ] {
            store.event_append(archived.id, turn, serde_json::from_value(payload).unwrap()).unwrap();
        }

        let archived_only = ThreadSearchFilters { archived_only: true, ..Default::default() };

        // Browsing the archive (the exact filter set Archived.tsx sends) picks the newest message, whose `substr` is NULL.
        let page = store.search_thread_history(Some(project), None, None, &archived_only, None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        assert!(page.threads[0].snippet.is_none());

        // A title match shows no message snippet either.
        let page = store.search_thread_history(Some(project), None, Some("thinking"), &archived_only, None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        assert!(page.threads[0].snippet.is_none());

        // A message match still returns the text-bearing row.
        let page = store.search_thread_history(Some(project), None, Some("needle"), &archived_only, None, 10).unwrap();
        assert_eq!(page.threads[0].snippet.as_deref(), Some("needle in a turn"));

        // A media-only `turn_started` produces "" from `user_text_sql`, so `substr` is also NULL.
        let mut media_only = thread(project, "Media only", now + chrono::Duration::seconds(1));
        media_only.status = ThreadStatus::Archived;
        store.thread_upsert(&media_only).unwrap();
        let media_payload = serde_json::json!({
            "kind": "turn_started",
            "message_id": uuid::Uuid::now_v7(),
            "message": { "parts": [{ "type": "media", "media": { "hash": "0".repeat(64), "mime": "image/png", "size": 1 } }] }
        });
        store.event_append(media_only.id, Some(uuid::Uuid::now_v7()), serde_json::from_value(media_payload).unwrap()).unwrap();

        let page = store.search_thread_history(Some(project), None, None, &archived_only, None, 10).unwrap();
        assert_eq!(page.threads.len(), 2);
        assert!(page.threads.iter().all(|hit| hit.snippet.is_none()));

        let page = store.search_thread_history(Some(project), None, Some("media"), &archived_only, None, 10).unwrap();
        assert_eq!(page.threads.len(), 1);
        assert_eq!(page.threads[0].thread.id, media_only.id);
        assert!(page.threads[0].snippet.is_none());
    }
}
