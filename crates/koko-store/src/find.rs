//! Find in thread (`threads.find`, issue #297): every match of a query in one thread's persisted history, in transcript
//! order. It reads the thread's projected rows (the same rows `threads.get` pages come from, so a hit's `seq` is a row the
//! client can page in) and, for the large tool results those rows leave out, the full result from the event log through
//! `event_output_stubs`. Stored images and files (`MediaRef`s, inline image bytes) are never searched.

use std::borrow::Cow;
use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::methods::{ThreadFindHit, ThreadFindPart, ThreadFindRole};
use koko_protocol::{ContentPart, EventPayload, EventSeq, ThreadId, TranscriptEntry, TurnId};
use rusqlite::params;
use serde_json::{Map, Value};

use crate::{Store, TOOL_OUTPUT_AT_START_SQL, read_tool_output_at_start};

pub const FIND_DEFAULT_LIMIT: usize = 500;
pub const FIND_MAX_LIMIT: usize = 1000;
pub const FIND_MAX_QUERY_CHARS: usize = 1000;
/// Text kept on each side of a match in its snippet.
const SNIPPET_BEFORE: usize = 40;
const SNIPPET_AFTER: usize = 80;

/// A query folded once for matching. Matches never cross a line, as in browser find and GPUIX's `highlight`.
pub struct FindQuery {
    raw: String,
    needle: String,
    fold: Fold,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fold {
    /// Case-sensitive.
    Exact,
    /// Case-insensitive with an ASCII needle: an ASCII-lowercased copy keeps every byte offset.
    Ascii,
    /// Case-insensitive with a non-ASCII needle: Unicode lowercase, offsets mapped back.
    Unicode,
}

impl FindQuery {
    /// `None` for an empty query or one with a line break.
    pub fn new(query: &str, case_sensitive: bool) -> Option<Self> {
        if query.is_empty() || query.contains(['\n', '\r']) {
            return None;
        }
        let fold = if case_sensitive {
            Fold::Exact
        } else if query.is_ascii() {
            Fold::Ascii
        } else {
            Fold::Unicode
        };
        let needle = match fold {
            Fold::Exact => query.to_owned(),
            Fold::Ascii => query.to_ascii_lowercase(),
            Fold::Unicode => query.to_lowercase(),
        };
        Some(Self { raw: query.to_owned(), needle, fold })
    }

    /// Byte ranges of the non-overlapping matches in `text`, in order.
    pub fn ranges(&self, text: &str) -> Vec<(usize, usize)> {
        let within_line = |(start, end): &(usize, usize)| !text[*start..*end].contains('\n');
        match self.fold {
            Fold::Exact => text.match_indices(&self.needle).map(|(at, m)| (at, at + m.len())).filter(within_line).collect(),
            Fold::Ascii => {
                if text.len() < self.needle.len() {
                    return Vec::new();
                }
                let lowered = text.to_ascii_lowercase();
                lowered.match_indices(&self.needle).map(|(at, m)| (at, at + m.len())).filter(within_line).collect()
            }
            Fold::Unicode => {
                // `origin[i]` is the byte in `text` of the character that produced lowered byte `i`.
                let mut lowered = String::with_capacity(text.len());
                let mut origin = Vec::with_capacity(text.len() + 1);
                for (at, ch) in text.char_indices() {
                    for lower in ch.to_lowercase() {
                        let before = lowered.len();
                        lowered.push(lower);
                        origin.extend(std::iter::repeat_n(at, lowered.len() - before));
                    }
                }
                origin.push(text.len());
                lowered
                    .match_indices(&self.needle)
                    .map(|(at, m)| (origin[at], origin[at + m.len()]))
                    .filter(|(start, end)| start < end)
                    .filter(within_line)
                    .collect()
            }
        }
    }

    /// Whether a JSON document can hold a match in one of its strings. serde_json escapes only `"`, `\` and control
    /// characters, so for a needle without those a match in a decoded string is a match in the raw text too.
    fn may_match_json(&self, json: &str, scratch: &mut String) -> bool {
        if self.raw.chars().any(|ch| ch == '"' || ch == '\\' || ch.is_control()) {
            return true;
        }
        match self.fold {
            Fold::Exact => json.contains(&self.needle),
            Fold::Ascii => {
                scratch.clear();
                scratch.push_str(json);
                scratch.make_ascii_lowercase();
                scratch.contains(&self.needle)
            }
            Fold::Unicode => json.to_lowercase().contains(&self.needle),
        }
    }
}

/// What a search found: hits in transcript order, and whether more matches exist than were returned.
#[derive(Debug, Default)]
pub struct FindOutcome {
    pub hits: Vec<ThreadFindHit>,
    pub truncated: bool,
    /// Every match in the searched history, beyond this page too.
    pub total: u32,
}

struct Collector {
    hits: Vec<ThreadFindHit>,
    offset: usize,
    limit: usize,
    total: usize,
}

impl Collector {
    /// Whether the next match falls in the page being returned.
    fn wants_next(&self) -> bool {
        self.total >= self.offset && self.hits.len() < self.limit
    }
    /// Count one match; keep it when the caller built it for this page.
    fn record(&mut self, hit: Option<ThreadFindHit>) {
        self.total += 1;
        if let Some(hit) = hit {
            self.hits.push(hit);
        }
    }
    fn truncated(&self) -> bool {
        self.total > self.offset + self.hits.len()
    }
}

/// Where in a row a part's text came from.
struct Origin {
    seq: EventSeq,
    turn_id: TurnId,
    part: ThreadFindPart,
    item_id: String,
    role: ThreadFindRole,
    at: DateTime<Utc>,
}

impl Origin {
    fn hit(&self, offset: u32, length: u32, snippet: String) -> ThreadFindHit {
        ThreadFindHit {
            seq: self.seq,
            turn_id: Some(self.turn_id),
            part: self.part,
            item_id: self.item_id.clone(),
            offset,
            length,
            snippet,
            role: Some(self.role),
            at: Some(self.at),
        }
    }
}

/// Every match of `query` in `text`, counted in `out`; only matches in the returned page are built.
fn part_hits(query: &FindQuery, text: &str, origin: &Origin, out: &mut Collector) {
    let (mut byte, mut units) = (0usize, 0u32);
    let mut units_known = true;
    for (start, end) in query.ranges(text) {
        if !out.wants_next() {
            units_known = false;
            out.record(None);
            continue;
        }
        if units_known {
            units += text[byte..start].encode_utf16().count() as u32;
        } else {
            units = text[..start].encode_utf16().count() as u32;
            units_known = true;
        }
        byte = start;
        let length = text[start..end].encode_utf16().count() as u32;
        out.record(Some(origin.hit(units, length, snippet(text, start, end))));
    }
}

/// One date-only result: the message itself, opening text as its snippet.
fn message_hit(text: &str, origin: &Origin, out: &mut Collector) {
    if text.trim().is_empty() {
        return;
    }
    let hit = out.wants_next().then(|| origin.hit(0, 0, snippet(text, 0, 0)));
    out.record(hit);
}

/// The match's line, cut to some text either side. The window counts
/// grapheme clusters and its edges land on cluster boundaries, widened
/// outward when the match itself starts or ends mid-cluster.
fn snippet(text: &str, start: usize, end: usize) -> String {
    let line_start = text[..start].rfind('\n').map_or(0, |at| at + 1);
    let line_end = text[end..].find('\n').map_or(text.len(), |at| end + at);
    let line = &text[line_start..line_end];
    let start = crate::text::grapheme_floor(line, start - line_start) + line_start;
    let end = crate::text::grapheme_ceil(line, end - line_start) + line_start;
    let before = crate::text::grapheme_count_up_to(&text[line_start..start], usize::MAX);
    let from = crate::text::grapheme_byte(line, before.saturating_sub(SNIPPET_BEFORE)) + line_start;
    let to = crate::text::grapheme_byte(&text[end..line_end], SNIPPET_AFTER) + end;
    let mut out = String::new();
    if from > line_start {
        out.push('…');
    }
    out.extend(text[from..to].chars().map(|ch| if ch.is_whitespace() { ' ' } else { ch }));
    if to < line_end {
        out.push('…');
    }
    out
}

/// A prompt's text: its text parts, one line each so no match spans a mention between them.
fn user_text(parts: &[ContentPart]) -> String {
    let mut out = String::new();
    for part in parts {
        if let ContentPart::Text { text } = part {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(text);
        }
    }
    out
}

/// A tool result as the clients' text view shows it (`outputText`): a string result, the first text field of an
/// object (`output`, `stdout`, `content`, `text`, `result`), else every string in it. Image bytes and stored media
/// never count.
pub fn output_text(output: &Value) -> Cow<'_, str> {
    match output {
        Value::String(text) => Cow::Borrowed(text),
        Value::Object(map) => {
            for key in ["output", "stdout", "content", "text", "result"] {
                if let Some(Value::String(text)) = map.get(key) {
                    return if is_image_bytes(Some(map), key, text) { Cow::Borrowed("") } else { Cow::Borrowed(text) };
                }
            }
            Cow::Owned(string_leaves(output))
        }
        Value::Array(_) => Cow::Owned(string_leaves(output)),
        Value::Null => Cow::Borrowed(""),
        other => Cow::Owned(other.to_string()),
    }
}

/// Every string value in `value`, one per line, without image bytes, stored media or the `type` tags of content blocks.
fn string_leaves(value: &Value) -> String {
    fn walk(value: &Value, parent: Option<&Map<String, Value>>, key: &str, out: &mut String) {
        match value {
            Value::String(text) if key != "type" && !is_image_bytes(parent, key, text) => {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(text);
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, None, "", out)),
            Value::Object(map) if !map.contains_key("koko_media") => map.iter().for_each(|(key, child)| walk(child, Some(map), key, out)),
            _ => {}
        }
    }
    let mut out = String::new();
    walk(value, None, "", &mut out);
    out
}

/// `isImageBytes` in `packages/koko-client/src/responseImages.ts`.
fn is_image_bytes(record: Option<&Map<String, Value>>, key: &str, text: &str) -> bool {
    let kind = record.and_then(|map| map.get("type")).and_then(Value::as_str).unwrap_or("");
    text.starts_with("data:image/")
        || (key == "data" && (kind == "base64" || kind == "image"))
        || (key == "result" && kind == "imageGeneration")
        || (key == "base64" && kind.starts_with("image/"))
}

impl Store {
    /// Search `rows`, the thread's projection through `through_seq`: one page (`offset`, `limit`) of the matches in
    /// order, with every match in the whole history counted, so paging never narrows what was searched. A `None`
    /// query is a date-only search: each user or assistant message in range is one result. Large results the rows
    /// leave out are read one at a time as the walk reaches them, and the store is never held for the whole walk.
    #[allow(clippy::too_many_arguments)]
    pub fn find_in_transcript(
        &self,
        thread_id: ThreadId,
        rows: &[TranscriptEntry],
        through_seq: EventSeq,
        query: Option<&FindQuery>,
        from_at: Option<DateTime<Utc>>,
        to_at: Option<DateTime<Utc>>,
        offset: usize,
        limit: usize,
    ) -> Result<FindOutcome> {
        let in_range = |at: DateTime<Utc>| from_at.is_none_or(|from| at >= from) && to_at.is_none_or(|to| at < to);
        let completions = if query.is_some() { self.omitted_completions(thread_id, rows, through_seq)? } else { HashMap::new() };
        let mut scratch = String::new();
        let mut out = Collector { hits: Vec::new(), offset, limit, total: 0 };
        for row in rows {
            let mut parts: Vec<(Origin, Cow<'_, str>)> = Vec::new();
            let mut stored: Option<Value> = None;
            let mut stored_origin: Option<Origin> = None;
            match row {
                TranscriptEntry::User { id, turn_id, seq, message, at } if in_range(*at) => {
                    let origin = Origin {
                        seq: *seq,
                        turn_id: *turn_id,
                        part: ThreadFindPart::Message,
                        item_id: id.to_string(),
                        role: ThreadFindRole::User,
                        at: *at,
                    };
                    parts.push((origin, Cow::Owned(user_text(&message.parts))));
                }
                TranscriptEntry::Assistant { id, turn_id, seq, text, thinking, at, .. } if in_range(*at) => {
                    let origin = |part| Origin {
                        seq: *seq,
                        turn_id: *turn_id,
                        part,
                        item_id: id.to_string(),
                        role: ThreadFindRole::Assistant,
                        at: *at,
                    };
                    if query.is_some() {
                        if let Some(thinking) = thinking {
                            parts.push((origin(ThreadFindPart::Reasoning), Cow::Borrowed(thinking.as_str())));
                        }
                    }
                    parts.push((origin(ThreadFindPart::Message), Cow::Borrowed(text.as_str())));
                }
                TranscriptEntry::ToolCall { turn_id, seq, call, output, output_omitted, at, .. } if query.is_some() && in_range(*at) => {
                    let origin =
                        |part| Origin { seq: *seq, turn_id: *turn_id, part, item_id: call.id.clone(), role: ThreadFindRole::Tool, at: *at };
                    parts.push((origin(ThreadFindPart::ToolInput), Cow::Owned(string_leaves(&call.input))));
                    if *output_omitted {
                        stored = self.omitted_output(
                            thread_id,
                            &call.id,
                            *seq,
                            completions.get(seq).copied(),
                            through_seq,
                            query.expect("tool rows are keyword-only"),
                            &mut scratch,
                        )?;
                        stored_origin = Some(origin(ThreadFindPart::ToolOutput));
                    } else if let Some(output) = output {
                        parts.push((origin(ThreadFindPart::ToolOutput), output_text(output)));
                    }
                }
                _ => {}
            }
            for (origin, text) in parts {
                match query {
                    Some(query) => part_hits(query, &text, &origin, &mut out),
                    None => message_hit(&text, &origin, &mut out),
                }
            }
            if let (Some(query), Some(output), Some(origin)) = (query, stored, stored_origin) {
                part_hits(query, &output_text(&output), &origin, &mut out);
            }
        }
        Ok(FindOutcome { truncated: out.truncated(), total: u32::try_from(out.total).unwrap_or(u32::MAX), hits: out.hits })
    }

    /// For each row whose result the projection left out (by its start `seq`), the completion event holding the result,
    /// from `event_output_stubs`. Rows written before that table existed are missing; they are read by their start.
    fn omitted_completions(
        &self,
        thread_id: ThreadId,
        rows: &[TranscriptEntry],
        through_seq: EventSeq,
    ) -> Result<HashMap<EventSeq, EventSeq>> {
        let mut starts: HashMap<&str, Vec<EventSeq>> = HashMap::new();
        for row in rows {
            if let TranscriptEntry::ToolCall { seq, call, output_omitted: true, .. } = row {
                starts.entry(call.id.as_str()).or_default().push(*seq);
            }
        }
        if starts.is_empty() {
            return Ok(HashMap::new());
        }
        starts.values_mut().for_each(|list| list.sort_unstable());
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT s.seq, s.tool_call_id FROM event_output_stubs s JOIN events e ON e.seq = s.seq
                 WHERE e.thread_id = ?1 AND s.seq <= ?2 ORDER BY s.seq",
            )?;
            let mut stubs = statement.query(params![thread_id.to_string(), through_seq])?;
            let mut found = HashMap::new();
            while let Some(stub) = stubs.next()? {
                let seq: EventSeq = stub.get(0)?;
                let id = stub.get_ref(1)?.as_str()?;
                let Some(list) = starts.get(id) else { continue };
                // The completion belongs to the newest start of its call before it; a later completion replaces it.
                let index = list.partition_point(|start| *start < seq);
                if let Some(&start) = index.checked_sub(1).and_then(|index| list.get(index)) {
                    found.insert(start, seq);
                }
            }
            Ok(found)
        })
    }

    /// The full result of one left-out row, or None when it cannot hold a match (or is gone).
    #[allow(clippy::too_many_arguments)]
    fn omitted_output(
        &self,
        thread_id: ThreadId,
        tool_call_id: &str,
        start: EventSeq,
        completion: Option<EventSeq>,
        through_seq: EventSeq,
        query: &FindQuery,
        scratch: &mut String,
    ) -> Result<Option<Value>> {
        self.with(|c| {
            let Some(completion) = completion else {
                let mut statement = c.prepare_cached(TOOL_OUTPUT_AT_START_SQL)?;
                return Ok(
                    read_tool_output_at_start(&mut statement, thread_id, tool_call_id, start, through_seq)?.map(|(output, _)| output)
                );
            };
            let mut statement = c.prepare_cached("SELECT payload FROM events WHERE seq = ?1")?;
            let mut rows = statement.query([completion])?;
            let Some(row) = rows.next()? else { return Ok(None) };
            let payload = row.get_ref(0)?.as_str()?;
            if !query.may_match_json(payload, scratch) {
                return Ok(None);
            }
            Ok(match serde_json::from_str::<EventPayload>(payload) {
                Ok(EventPayload::ToolCallCompleted { output, .. }) => Some(output),
                _ => None,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matching_folds_case_and_keeps_utf16_offsets() {
        let query = FindQuery::new("needle", false).unwrap();
        let text = "é😀 NEEDLE then needle\nneed\nle";
        let origin = Origin {
            seq: 7,
            turn_id: TurnId::nil(),
            part: ThreadFindPart::Message,
            item_id: "m".into(),
            role: ThreadFindRole::Assistant,
            at: DateTime::UNIX_EPOCH,
        };
        let mut out = Collector { hits: Vec::new(), offset: 0, limit: 10, total: 0 };
        part_hits(&query, text, &origin, &mut out);
        let hits = out.hits;
        // "é😀 " is 1 + 2 + 1 UTF-16 units; a match never crosses the line break.
        assert_eq!(hits.iter().map(|hit| (hit.offset, hit.length)).collect::<Vec<_>>(), vec![(4, 6), (16, 6)]);
        assert_eq!(hits[0].snippet, "é😀 NEEDLE then needle");
        let unicode = FindQuery::new("ÉTÉ", false).unwrap();
        assert_eq!(unicode.ranges("un été chaud"), vec![(3, 8)]);
        assert!(FindQuery::new("Needle", true).unwrap().ranges(text).is_empty());
        assert!(FindQuery::new("a\nb", false).is_none());
    }

    #[test]
    fn paging_counts_every_match_and_builds_only_the_page() {
        let query = FindQuery::new("needle", false).unwrap();
        let origin = Origin {
            seq: 7,
            turn_id: TurnId::nil(),
            part: ThreadFindPart::Message,
            item_id: "m".into(),
            role: ThreadFindRole::User,
            at: DateTime::UNIX_EPOCH,
        };
        // The second page of five matches: counted in full, built from the offset, offsets still exact.
        let mut out = Collector { hits: Vec::new(), offset: 2, limit: 2, total: 0 };
        part_hits(&query, "needle needle needle needle needle", &origin, &mut out);
        assert_eq!(out.total, 5);
        assert!(out.truncated());
        assert_eq!(out.hits.iter().map(|hit| hit.offset).collect::<Vec<_>>(), vec![14, 21]);
        assert_eq!(out.hits[0].role, Some(ThreadFindRole::User));
        // A date-only result is the message itself; an empty one is not a result.
        let mut out = Collector { hits: Vec::new(), offset: 0, limit: 10, total: 0 };
        message_hit("  \n", &origin, &mut out);
        message_hit("first line\nsecond", &origin, &mut out);
        assert_eq!(out.total, 1);
        assert_eq!((out.hits[0].offset, out.hits[0].length, out.hits[0].snippet.as_str()), (0, 0, "first line"));
    }

    #[test]
    fn tool_output_text_skips_image_bytes_and_stored_media() {
        let output = serde_json::json!([
            { "type": "image", "data": "bmVlZGxlIGluIGJhc2U2NA==" },
            { "koko_media": { "hash": "x", "mime": "image/png", "size": 1 } },
            { "type": "text", "text": "the needle is here" },
        ]);
        assert_eq!(output_text(&output), "the needle is here");
        assert_eq!(output_text(&serde_json::json!({ "stdout": "out", "stderr": "err" })), "out");
    }
}
