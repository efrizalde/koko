// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! The full-text index over every memory scope: one SQLite database with an
//! FTS5 table keyed by scope and entry name, and the upstream ranking
//! (`packages/maker-core/src/memory/fts.ts`): an exact phrase match first, a
//! substring pass for text the tokenizer splits poorly (CJK), then a per-term
//! fallback that keeps hits covering at least half of the terms.
//!
//! The entry files are the source of truth. Each scope's rows record a
//! fingerprint of its files; a scope whose files changed (a hand edit) is
//! rebuilt before it is searched.

use std::path::Path;

use koko_protocol::MemoryType;
use rusqlite::{Connection, params, params_from_iter};

use super::MemoryError;
use super::shard::Shard;

const TABLE: &str = "memory_fts";
const SNIPPET_TOKEN_RADIUS: u32 = 8;
pub(crate) const DEFAULT_LIMIT: usize = 10;
pub(crate) const MAX_LIMIT: usize = 50;
const MAX_QUERY_CHARS: usize = 200;
const MAX_QUERY_TERMS: usize = 8;
/// Substring hits score from here down, so they always rank after phrase
/// matches (BM25 scores are negative; lower is better).
const LIKE_SCORE_BASE: f64 = 1_000_000_000.0;
const LIKE_CANDIDATE_LIMIT: usize = 500;
const SNIPPET_BEFORE: usize = 60;
const SNIPPET_AFTER: usize = 120;
const SNIPPET_MAX_LEN: usize = 200;
const MULTI_WINDOW_BEFORE: usize = 24;
const MULTI_WINDOW_AFTER: usize = 36;
const MULTI_WINDOW_MERGE_GAP: usize = 20;
const MULTI_WINDOW_MAX_SEGMENTS: usize = 3;
const SNIPPET_MARKED_MAX_LEN: usize = 240;
const MARK: &str = "**";

/// One scope's hit before the engine attaches the entry's summary. Lower
/// scores rank first.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RawHit {
    pub name: String,
    pub snippet: String,
    pub score: f64,
}

pub(crate) struct Index {
    conn: Connection,
}

fn io(error: rusqlite::Error) -> MemoryError {
    MemoryError::Io(format!("the memory index failed: {error}"))
}

impl Index {
    pub fn open(path: &Path) -> Result<Self, MemoryError> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|error| MemoryError::Io(format!("couldn't create the memory folder: {error}")))?;
        }
        let conn = Connection::open(path).map_err(io)?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(io)?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(io)?;
        conn.execute_batch(&format!(
            "CREATE VIRTUAL TABLE IF NOT EXISTS {TABLE} USING fts5(
                scope UNINDEXED, name UNINDEXED, type UNINDEXED, title, description, body,
                tokenize='porter unicode61');
             CREATE TABLE IF NOT EXISTS memory_scopes(scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);"
        ))
        .map_err(io)?;
        Ok(Self { conn })
    }

    /// The fingerprint recorded when the scope's rows were last rebuilt.
    pub fn fingerprint(&self, scope: &str) -> Result<Option<String>, MemoryError> {
        let mut statement = self.conn.prepare_cached("SELECT fingerprint FROM memory_scopes WHERE scope = ?1").map_err(io)?;
        let mut rows = statement.query(params![scope]).map_err(io)?;
        match rows.next().map_err(io)? {
            Some(row) => Ok(Some(row.get(0).map_err(io)?)),
            None => Ok(None),
        }
    }

    /// Replaces every row of `scope` with `shards`, in one transaction.
    pub fn replace_scope(&mut self, scope: &str, shards: &[Shard], fingerprint: &str) -> Result<(), MemoryError> {
        let tx = self.conn.transaction().map_err(io)?;
        tx.execute(&format!("DELETE FROM {TABLE} WHERE scope = ?1"), params![scope]).map_err(io)?;
        {
            let mut insert = tx
                .prepare_cached(&format!(
                    "INSERT INTO {TABLE}(scope, name, type, title, description, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
                ))
                .map_err(io)?;
            for shard in shards {
                insert
                    .execute(params![scope, shard.name(), shard.kind.as_str(), shard.title, shard.description, shard.body])
                    .map_err(io)?;
            }
        }
        tx.execute(
            "INSERT INTO memory_scopes(scope, fingerprint) VALUES (?1, ?2)
             ON CONFLICT(scope) DO UPDATE SET fingerprint = excluded.fingerprint",
            params![scope, fingerprint],
        )
        .map_err(io)?;
        tx.commit().map_err(io)
    }

    /// Upstream search over one scope.
    pub fn search(&self, scope: &str, query: &str, kind: Option<MemoryType>, limit: usize) -> Result<Vec<RawHit>, MemoryError> {
        let parsed = parse_query(query);
        if parsed.terms.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, MAX_LIMIT);
        let escaped = escape_fts_query(&parsed.match_query);
        let top = self.search_match(scope, &escaped, kind, limit)?;
        let exclude = (!top.is_empty()).then_some(escaped.as_str());
        let phrase_hits = self.search_like(scope, std::slice::from_ref(&parsed.match_query), kind, limit, exclude)?;
        if !top.is_empty() || !phrase_hits.is_empty() {
            if limit > 1 && top.len() >= limit && !phrase_hits.is_empty() {
                // Guarantee one substring hit a slot.
                let mut hits: Vec<RawHit> = top.into_iter().take(limit - 1).collect();
                hits.extend(phrase_hits.into_iter().take(1));
                return Ok(hits);
            }
            let mut hits = top;
            hits.extend(phrase_hits);
            hits.truncate(limit);
            return Ok(hits);
        }
        if parsed.terms.len() == 1 && parsed.terms[0] == parsed.match_query {
            return Ok(Vec::new());
        }
        self.search_like(scope, &parsed.terms, kind, limit, None)
    }

    fn search_match(&self, scope: &str, escaped: &str, kind: Option<MemoryType>, limit: usize) -> Result<Vec<RawHit>, MemoryError> {
        let mut sql = format!(
            "SELECT name, snippet({TABLE}, -1, '{MARK}', '{MARK}', '…', {SNIPPET_TOKEN_RADIUS}) AS snippet, bm25({TABLE}) AS score
             FROM {TABLE} WHERE {TABLE} MATCH ?1 AND scope = ?2"
        );
        let mut values = vec![escaped.to_string(), scope.to_string()];
        if let Some(kind) = kind {
            sql.push_str(" AND type = ?3");
            values.push(kind.as_str().to_string());
        }
        sql.push_str(&format!(" ORDER BY score LIMIT {limit}"));
        let result = (|| -> rusqlite::Result<Vec<RawHit>> {
            let mut statement = self.conn.prepare(&sql)?;
            let rows = statement.query_map(params_from_iter(values.iter()), |row| {
                Ok(RawHit { name: row.get(0)?, snippet: row.get(1)?, score: row.get(2)? })
            })?;
            rows.collect()
        })();
        match result {
            Ok(hits) => Ok(hits),
            Err(error) => {
                let message = error.to_string();
                if message.contains("syntax error") || message.contains("malformed MATCH") || message.contains("fts5:") {
                    Ok(Vec::new())
                } else {
                    Err(io(error))
                }
            }
        }
    }

    fn search_like(
        &self,
        scope: &str,
        terms: &[String],
        kind: Option<MemoryType>,
        limit: usize,
        exclude_match: Option<&str>,
    ) -> Result<Vec<RawHit>, MemoryError> {
        let patterns: Vec<String> = terms.iter().map(|term| format!("%{}%", escape_like(term))).collect();
        let like = |column: &str| format!("{column} LIKE ? ESCAPE '!'");
        let any = format!("({} OR {} OR {})", like("title"), like("description"), like("body"));
        let clauses: Vec<String> = terms.iter().map(|_| any.clone()).collect();
        let matched: Vec<String> = terms.iter().map(|_| format!("(CASE WHEN {any} THEN 1 ELSE 0 END)")).collect();
        let coarse: Vec<String> = terms
            .iter()
            .map(|_| {
                format!(
                    "(CASE WHEN {} THEN 12 ELSE 0 END + CASE WHEN {} THEN 6 ELSE 0 END + CASE WHEN {} THEN 6 ELSE 0 END)",
                    like("title"),
                    like("description"),
                    like("body")
                )
            })
            .collect();
        let triple: Vec<String> = patterns.iter().flat_map(|pattern| [pattern.clone(), pattern.clone(), pattern.clone()]).collect();
        let mut values: Vec<String> = Vec::new();
        values.extend(triple.iter().cloned()); // matchedCount
        values.extend(triple.iter().cloned()); // coarse
        values.extend(triple.iter().cloned()); // WHERE
        let mut sql = format!(
            "SELECT name, title, description, body, ({}) AS matched_count, ({}) AS coarse
             FROM {TABLE} WHERE ({}) AND scope = ?",
            matched.join(" + "),
            coarse.join(" + "),
            clauses.join(" OR ")
        );
        values.push(scope.to_string());
        if let Some(kind) = kind {
            sql.push_str(" AND type = ?");
            values.push(kind.as_str().to_string());
        }
        if let Some(exclude) = exclude_match {
            sql.push_str(&format!(" AND name NOT IN (SELECT name FROM {TABLE} WHERE {TABLE} MATCH ? AND scope = ?)"));
            values.push(exclude.to_string());
            values.push(scope.to_string());
        }
        sql.push_str(&format!(" ORDER BY matched_count DESC, coarse DESC, length(body) ASC, name ASC LIMIT {LIKE_CANDIDATE_LIMIT}"));
        let rows = (|| -> rusqlite::Result<Vec<LikeRow>> {
            let mut statement = self.conn.prepare(&sql)?;
            let rows = statement.query_map(params_from_iter(values.iter()), |row| {
                Ok(LikeRow { name: row.get(0)?, title: row.get(1)?, description: row.get(2)?, body: row.get(3)? })
            })?;
            rows.collect()
        })()
        .map_err(io)?;
        Ok(rank_like_rows(rows, terms, limit))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct LikeRow {
    pub name: String,
    pub title: String,
    pub description: String,
    pub body: String,
}

struct Scored {
    row: LikeRow,
    score: f64,
    matched: usize,
    body_hits: Vec<BodyHit>,
}

/// A term's first occurrence in the body, in characters.
#[derive(Debug, Clone, Copy)]
struct BodyHit {
    at: usize,
    len: usize,
}

/// Upstream rescoring of substring candidates: title +12, description +6, the
/// body by occurrence density normalized by length; keep hits covering at
/// least half the terms.
pub(crate) fn rank_like_rows(rows: Vec<LikeRow>, terms: &[String], limit: usize) -> Vec<RawHit> {
    let lowered: Vec<String> = terms.iter().map(|term| term.to_ascii_lowercase()).collect();
    let required = if lowered.len() <= 1 { 1 } else { lowered.len().div_ceil(2) };
    let scored: Vec<Scored> = rows.into_iter().filter_map(|row| score_like_hit(row, &lowered)).collect();
    let mut qualified: Vec<&Scored> = scored.iter().filter(|hit| hit.matched >= required).collect();
    if terms.len() == 2 && !qualified.is_empty() {
        let top = scored.iter().map(|hit| hit.score).fold(0.0_f64, f64::max);
        qualified.retain(|hit| hit.matched >= 2 || hit.score >= top * 0.5);
    }
    let mut ordered: Vec<&Scored> = if qualified.is_empty() { scored.iter().collect() } else { qualified };
    ordered.sort_by(|a, b| b.matched.cmp(&a.matched).then(b.score.total_cmp(&a.score)).then_with(|| a.row.name.cmp(&b.row.name)));
    ordered
        .into_iter()
        .take(limit.clamp(1, MAX_LIMIT))
        .map(|hit| RawHit {
            name: hit.row.name.clone(),
            snippet: build_like_snippet(&hit.row, terms, &hit.body_hits),
            score: LIKE_SCORE_BASE - (hit.score * 1000.0).round(),
        })
        .collect()
}

fn score_like_hit(row: LikeRow, terms: &[String]) -> Option<Scored> {
    let title = row.title.to_ascii_lowercase();
    let description = row.description.to_ascii_lowercase();
    let body = row.body.to_ascii_lowercase();
    let body_chars = body.chars().count();
    let mut score = 0.0;
    let mut matched = 0;
    let mut body_hits = Vec::new();
    for term in terms {
        let mut hit = false;
        if title.contains(term.as_str()) {
            score += 12.0;
            hit = true;
        }
        if description.contains(term.as_str()) {
            score += 6.0;
            hit = true;
        }
        if let Some(byte) = body.find(term.as_str()) {
            hit = true;
            let count = body.match_indices(term.as_str()).take(6).count();
            let density = 1.0 + (count.saturating_sub(1).min(4) as f64) * 0.5;
            score += density * 6.0 / (body_chars as f64 / 1000.0).max(1.0).sqrt();
            body_hits.push(BodyHit { at: body[..byte].chars().count(), len: term.chars().count() });
        }
        if hit {
            matched += 1;
        }
    }
    (matched > 0).then_some(Scored { row, score, matched, body_hits })
}

fn build_like_snippet(row: &LikeRow, terms: &[String], body_hits: &[BodyHit]) -> String {
    if let Some(first) = body_hits.first() {
        let body: Vec<char> = row.body.chars().collect();
        if terms.len() <= 1 {
            return single_window_snippet(&body, first.at, terms);
        }
        return multi_window_snippet(&body, body_hits, terms);
    }
    let source =
        [&row.description, &row.title].into_iter().find(|field| !field.is_empty() && contains_any_term(field, terms)).unwrap_or(&row.title);
    mark_terms(&truncate(source, SNIPPET_MAX_LEN), terms)
}

fn slice(body: &[char], start: usize, end: usize) -> String {
    let text: String = body[start..end].iter().collect();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn single_window_snippet(body: &[char], at: usize, terms: &[String]) -> String {
    let start = at.saturating_sub(SNIPPET_BEFORE);
    let end = (at + SNIPPET_AFTER).min(body.len());
    let head = if start > 0 { "…" } else { "" };
    let tail = if end < body.len() { "…" } else { "" };
    let text = format!("{head}{}{tail}", slice(body, start, end));
    mark_terms(&truncate(&text, SNIPPET_MAX_LEN), terms)
}

struct Window {
    start: usize,
    end: usize,
    hits: Vec<BodyHit>,
}

fn multi_window_snippet(body: &[char], body_hits: &[BodyHit], terms: &[String]) -> String {
    let mut windows: Vec<Window> = body_hits
        .iter()
        .map(|hit| Window {
            start: hit.at.saturating_sub(MULTI_WINDOW_BEFORE),
            end: (hit.at + hit.len + MULTI_WINDOW_AFTER).min(body.len()),
            hits: vec![*hit],
        })
        .collect();
    windows.sort_by(|a, b| a.start.cmp(&b.start).then(a.hits[0].at.cmp(&b.hits[0].at)));
    let mut merged: Vec<Window> = Vec::new();
    for window in windows {
        match merged.last_mut() {
            Some(last) if window.start.saturating_sub(last.end) < MULTI_WINDOW_MERGE_GAP => {
                last.end = last.end.max(window.end);
                last.hits.extend(window.hits);
            }
            _ => merged.push(window),
        }
    }
    merged.truncate(MULTI_WINDOW_MAX_SEGMENTS);
    let count = merged.len().max(1);
    let mut budget = ((SNIPPET_MAX_LEN - (count - 1)) / count).max(16);
    loop {
        let parts: Vec<(String, usize, usize)> = merged.iter().map(|window| slice_window(body, window, budget)).collect();
        let head = if parts.first().is_some_and(|part| part.1 > 0) { "…" } else { "" };
        let tail = if parts.last().is_some_and(|part| part.2 < body.len()) { "…" } else { "" };
        let joined = parts.iter().map(|part| part.0.as_str()).collect::<Vec<_>>().join("…");
        let snippet = mark_terms(&format!("{head}{joined}{tail}"), terms);
        if snippet.chars().count() <= SNIPPET_MARKED_MAX_LEN || budget <= 12 {
            return snippet;
        }
        budget = ((budget as f64 * 0.75).floor() as usize).max(12);
    }
}

fn slice_window(body: &[char], window: &Window, budget: usize) -> (String, usize, usize) {
    let mut start = window.start;
    let mut end = window.end;
    if end - start > budget {
        let hit_start = window.hits.iter().map(|hit| hit.at).min().unwrap_or(window.start);
        let hit_end = window.hits.iter().map(|hit| hit.at + hit.len).max().unwrap_or(window.end);
        if hit_end - hit_start >= budget {
            start = hit_start;
            end = window.end.min(hit_start + budget);
        } else {
            let spare = budget - (hit_end - hit_start);
            let lower = window.start.max(hit_end.saturating_sub(budget));
            let upper = hit_start.min(window.end.saturating_sub(budget));
            start = lower.max(upper.min(hit_start.saturating_sub(spare / 2)));
            end = (start + budget).min(body.len());
        }
    }
    (slice(body, start, end), start, end)
}

/// Wraps every case-insensitive occurrence of a term in `**`, longest terms first.
pub(crate) fn mark_terms(text: &str, terms: &[String]) -> String {
    let mut ordered: Vec<String> = terms.iter().filter(|term| !term.is_empty()).map(|term| term.to_ascii_lowercase()).collect();
    ordered.sort_by_key(|term| std::cmp::Reverse(term.len()));
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len() + 8);
    let mut index = 0;
    while index < text.len() {
        if let Some(term) = ordered.iter().find(|term| lower[index..].starts_with(term.as_str())) {
            out.push_str(MARK);
            out.push_str(&text[index..index + term.len()]);
            out.push_str(MARK);
            index += term.len();
            continue;
        }
        let Some(ch) = text[index..].chars().next() else { break };
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn contains_any_term(text: &str, terms: &[String]) -> bool {
    let lower = text.to_ascii_lowercase();
    terms.iter().any(|term| lower.contains(&term.to_ascii_lowercase()))
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

struct ParsedQuery {
    match_query: String,
    terms: Vec<String>,
}

fn parse_query(query: &str) -> ParsedQuery {
    let match_query: String = query.trim().chars().take(MAX_QUERY_CHARS).collect();
    let mut seen = std::collections::HashSet::new();
    let mut terms = Vec::new();
    for raw in match_query.split_whitespace() {
        if !seen.insert(raw.to_ascii_lowercase()) || terms.len() >= MAX_QUERY_TERMS {
            continue;
        }
        terms.push(raw.to_string());
    }
    ParsedQuery { match_query, terms }
}

fn escape_fts_query(query: &str) -> String {
    format!("\"{}\"", query.trim().replace('"', "\"\""))
}

fn escape_like(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for ch in term.chars() {
        if matches!(ch, '!' | '%' | '_') {
            out.push('!');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
#[path = "fts_tests.rs"]
mod tests;
