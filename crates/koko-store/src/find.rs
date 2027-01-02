//! Find in thread (`threads.find`, issue #297): every match of a query in one thread's persisted history, in transcript
//! order. It reads the thread's projected rows (the same rows `threads.get` pages come from, so a hit's `seq` is a row the
//! client can page in) and, for the large tool results those rows leave out, the full result from the event log through
//! `event_output_stubs`. Stored images and files (`MediaRef`s, inline image bytes) are never searched.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::methods::{ThreadFindHit, ThreadFindPart, ThreadFindRole};
use koko_protocol::{ContentPart, EventPayload, EventSeq, ThreadId, TranscriptEntry, TurnId};
use rusqlite::params;
use serde_json::{Map, Value};
use unicode_segmentation::UnicodeSegmentation;

use crate::{Store, TOOL_OUTPUT_AT_START_SQL, TranscriptFold, read_tool_output_at_start};

pub const FIND_DEFAULT_LIMIT: usize = 500;
pub const FIND_MAX_LIMIT: usize = 1000;
pub const FIND_MAX_QUERY_CHARS: usize = 1000;
/// Text kept on each side of a match in its snippet.
const SNIPPET_BEFORE: usize = 40;
const SNIPPET_AFTER: usize = 80;

/// A query folded once for matching. Matches never cross a line, as in browser find and GPUIX's `highlight`.
///
/// Matching is normalization-insensitive: query and text are both decomposed (NFD, after per-character
/// lowercasing when case-insensitive), so a composed spelling finds the decomposed one and the other way
/// round. A match must start and end where a character ends, meaning at the edge of a starter plus its
/// combining marks (a Hangul syllable's jamo count as one character): searching an accented letter never
/// matches the first part of a letter carrying a further mark, and a plain letter never matches inside an
/// accented one. Both rules are read off the decomposed form alone, so which occurrences exist does not
/// depend on how either side happened to be stored. The returned range covers
/// the whole original character(s), however they were stored, widened to whole
/// grapheme clusters so a highlight never splits an Indic syllable from its
/// vowel sign or an emoji from its skin-tone modifier, flag partner, or
/// zero-width-joiner sequence. Widening moves only the range edges; which
/// matches exist, and how many, is unchanged.
pub struct FindQuery {
    raw: String,
    needle: String,
    case_sensitive: bool,
}

/// One character of the decomposed form, remembering the original character it came from so a match maps
/// back to whole original characters even when marks were reordered into canonical order.
struct Decomposed {
    ch: char,
    origin_start: usize,
    origin_end: usize,
    combining_class: u8,
}

fn is_hangul_lead(ch: char) -> bool {
    matches!(ch, '\u{1100}'..='\u{115F}' | '\u{A960}'..='\u{A97C}')
}

fn is_hangul_vowel(ch: char) -> bool {
    matches!(ch, '\u{1160}'..='\u{11A7}' | '\u{D7B0}'..='\u{D7C6}')
}

fn is_hangul_tail(ch: char) -> bool {
    matches!(ch, '\u{11A8}'..='\u{11FF}' | '\u{D7CB}'..='\u{D7FB}')
}

/// `text` decomposed for matching: per-character lowercase when case-insensitive (so query and text fold
/// the same way in every position), canonical decomposition, then combining marks in canonical order.
fn decompose(text: &str, case_sensitive: bool) -> Vec<Decomposed> {
    fn push(out: &mut Vec<Decomposed>, origin_start: usize, origin_end: usize, part: char) {
        out.push(Decomposed {
            ch: part,
            origin_start,
            origin_end,
            combining_class: unicode_normalization::char::canonical_combining_class(part),
        });
    }
    fn decompose_one(out: &mut Vec<Decomposed>, origin_start: usize, origin_end: usize, part: char) {
        // Hangul syllables decompose algorithmically into lead, vowel and optional tail jamo.
        if ('\u{AC00}'..='\u{D7A3}').contains(&part) {
            let syllable = part as u32 - 0xAC00;
            push(out, origin_start, origin_end, char::from_u32(0x1100 + syllable / 588).expect("lead jamo"));
            push(out, origin_start, origin_end, char::from_u32(0x1161 + (syllable % 588) / 28).expect("vowel jamo"));
            if !syllable.is_multiple_of(28) {
                push(out, origin_start, origin_end, char::from_u32(0x11A7 + syllable % 28).expect("tail jamo"));
            }
        } else {
            unicode_normalization::char::decompose_canonical(part, |decomposed| push(out, origin_start, origin_end, decomposed));
        }
    }
    let mut out = Vec::with_capacity(text.len());
    for (at, ch) in text.char_indices() {
        // Lowercasing can expand one character into several (and decomposition each of those), so fold
        // first and decompose what it produced; the origin stays the one original character.
        if case_sensitive {
            decompose_one(&mut out, at, at + ch.len_utf8(), ch);
        } else {
            for part in ch.to_lowercase() {
                // Final sigma is the word-final form of sigma. Case folding
                // maps both to sigma, but per-character lowercasing leaves
                // the final form as itself, so fold it here or a typed
                // final sigma never finds a capital sigma, and the reverse.
                let part = if part == 'ς' { 'σ' } else { part };
                decompose_one(&mut out, at, at + ch.len_utf8(), part);
            }
        }
    }
    // Canonical ordering: each run of combining marks sorts stably by combining class.
    let mut run_start = 0;
    while run_start < out.len() {
        if out[run_start].combining_class == 0 {
            run_start += 1;
            continue;
        }
        let mut run_end = run_start + 1;
        while run_end < out.len() && out[run_end].combining_class != 0 {
            run_end += 1;
        }
        out[run_start..run_end].sort_by_key(|part| part.combining_class);
        run_start = run_end;
    }
    out
}

fn decomposed_string(text: &str, case_sensitive: bool) -> String {
    decompose(text, case_sensitive).into_iter().map(|part| part.ch).collect()
}

impl FindQuery {
    /// `None` for an empty query or one with a line break.
    pub fn new(query: &str, case_sensitive: bool) -> Option<Self> {
        if query.is_empty() || query.contains(['\n', '\r']) {
            return None;
        }
        Some(Self { raw: query.to_owned(), needle: decomposed_string(query, case_sensitive), case_sensitive })
    }

    /// Byte ranges of the non-overlapping matches in `text`, in order.
    pub fn ranges(&self, text: &str) -> Vec<(usize, usize)> {
        // Pure ASCII on both sides cannot hold a combining mark or a decomposed spelling, so every
        // position is a character edge and the literal search is already the whole rule.
        if text.is_ascii() {
            if !self.needle.is_ascii() {
                return Vec::new();
            }
            if self.case_sensitive {
                return text.match_indices(&self.needle).map(|(at, m)| (at, at + m.len())).collect();
            }
            let lowered = text.to_ascii_lowercase();
            return lowered.match_indices(&self.needle).map(|(at, m)| (at, at + m.len())).collect();
        }
        let parts = decompose(text, self.case_sensitive);
        let mut haystack = String::with_capacity(text.len());
        let mut byte_at = Vec::with_capacity(parts.len());
        for part in &parts {
            byte_at.push(haystack.len());
            haystack.push(part.ch);
        }
        // Whether a match may start (or end) before each decomposed character: at a starter that does
        // not continue a Hangul syllable. The end of the text is always an edge.
        let edge_before = |index: usize| -> bool {
            let part = &parts[index];
            if part.combining_class != 0 {
                return false;
            }
            if is_hangul_vowel(part.ch) && index > 0 && is_hangul_lead(parts[index - 1].ch) {
                return false;
            }
            !(is_hangul_tail(part.ch) && index > 1 && is_hangul_vowel(parts[index - 1].ch) && is_hangul_lead(parts[index - 2].ch))
        };
        let char_index = |byte: usize| byte_at.binary_search(&byte).ok();
        // Grapheme boundaries of the original text, segmented once so widening
        // every match stays linear however many matches a long message holds.
        let mut boundaries: Vec<usize> = text.grapheme_indices(true).map(|(at, _)| at).collect();
        boundaries.push(text.len());
        let widen = |at: usize, up: bool| -> usize {
            match boundaries.binary_search(&at) {
                Ok(found) => boundaries[found],
                Err(found) if up => boundaries.get(found).copied().unwrap_or(text.len()),
                Err(found) => boundaries[found - 1],
            }
        };
        let mut ranges = Vec::new();
        let mut from = 0;
        while let Some(found) = haystack[from..].find(&self.needle) {
            let start = from + found;
            let end = start + self.needle.len();
            let first = char_index(start);
            let past = if end == haystack.len() { Some(parts.len()) } else { char_index(end) };
            let whole = match (first, past) {
                (Some(first), Some(past)) if first < past => {
                    (first == 0 || edge_before(first)) && (past == parts.len() || edge_before(past))
                }
                _ => false,
            };
            if whole {
                let (first, past) = (first.expect("checked"), past.expect("checked"));
                let origin_start = widen(parts[first..past].iter().map(|part| part.origin_start).min().expect("non-empty match"), false);
                let origin_end = widen(parts[first..past].iter().map(|part| part.origin_end).max().expect("non-empty match"), true);
                if !text[origin_start..origin_end].contains('\n') {
                    ranges.push((origin_start, origin_end));
                }
                from = end;
            } else {
                // A refused candidate may overlap a real match, so step one character, not past it.
                from = start + haystack[start..].chars().next().map_or(1, char::len_utf8);
            }
        }
        ranges
    }

    /// Whether a JSON document can hold a match in one of its strings. serde_json escapes only `"`, `\` and control
    /// characters, so for a needle without those a match in a decoded string is a match in the raw text too,
    /// once both are decomposed the same way the matcher decomposes them.
    fn may_match_json(&self, json: &str, scratch: &mut String) -> bool {
        if self.raw.chars().any(|ch| ch == '"' || ch == '\\' || ch.is_control()) {
            return true;
        }
        if json.is_ascii() {
            if !self.needle.is_ascii() {
                return false;
            }
            if self.case_sensitive {
                return json.contains(&self.needle);
            }
            scratch.clear();
            scratch.push_str(json);
            scratch.make_ascii_lowercase();
            return scratch.contains(&self.needle);
        }
        decomposed_string(json, self.case_sensitive).contains(&self.needle)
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

// A missing trigram rules out a row. Collisions and case differences can only
// add candidates. Unicode rows still go through the full normalization path.
#[derive(Clone, Copy, Default)]
pub(crate) struct RowFilter {
    words: [u64; 8],
    completion: Option<EventSeq>,
}

impl RowFilter {
    fn add(&mut self, text: &str) {
        if !text.is_ascii() {
            self.words.fill(u64::MAX);
            return;
        }
        for triple in text.as_bytes().windows(3) {
            let key =
                u32::from_le_bytes([triple[0].to_ascii_lowercase(), triple[1].to_ascii_lowercase(), triple[2].to_ascii_lowercase(), 0]);
            let bit = (key.wrapping_mul(0x9e37_79b9) >> 23) as usize;
            self.words[bit / 64] |= 1 << (bit % 64);
        }
    }

    fn might_contain(&self, needle: &Self) -> bool {
        self.words.iter().zip(needle.words).all(|(row, query)| row & query == query)
    }
}

pub(crate) type FindIndex = OnceLock<Arc<[OnceLock<RowFilter>]>>;

impl TranscriptFold {
    /// Reserve the maximum lazy index size in the projection cache's byte budget.
    pub fn find_index_budget(&self) -> usize {
        self.rows().len() * std::mem::size_of::<OnceLock<RowFilter>>()
    }

    /// Extension can rewrite earlier rows, including on rewind. Reuse only
    /// filters whose searchable fields are identical at the same position.
    pub fn reuse_find_index(&mut self, prior: &Self) {
        let Some(old) = prior.find_index.get() else { return };
        self.find_index.get_or_init(|| {
            self.rows()
                .iter()
                .enumerate()
                .map(|(i, row)| {
                    let Some(filter) = old.get(i).and_then(OnceLock::get) else { return OnceLock::new() };
                    use TranscriptEntry::*;
                    let same = match (&prior.rows()[i], row) {
                        (User { message: a, .. }, User { message: b, .. }) => a == b,
                        (Assistant { text: a, thinking: ta, .. }, Assistant { text: b, thinking: tb, .. }) => a == b && ta == tb,
                        (
                            ToolCall { call: a, output: x, output_omitted: ox, seq: s, .. },
                            ToolCall { call: b, output: y, output_omitted: oy, seq: t, .. },
                        ) => s == t && a.id == b.id && a.input == b.input && ox == oy && x == y,
                        _ => false,
                    };
                    if same { OnceLock::from(*filter) } else { OnceLock::new() }
                })
                .collect()
        });
    }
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
        fold: &TranscriptFold,
        through_seq: EventSeq,
        query: Option<&FindQuery>,
        from_at: Option<DateTime<Utc>>,
        to_at: Option<DateTime<Utc>>,
        offset: usize,
        limit: usize,
    ) -> Result<FindOutcome> {
        let rows = fold.rows();
        let index = query.filter(|q| q.needle.len() >= 3 && q.needle.is_ascii()).map(|q| {
            let mut needle = RowFilter::default();
            needle.add(&q.needle);
            let entries = fold.find_index.get_or_init(|| rows.iter().map(|_| OnceLock::new()).collect());
            (entries, needle)
        });
        let in_range = |at: DateTime<Utc>| from_at.is_none_or(|from| at >= from) && to_at.is_none_or(|to| at < to);
        let completions = if query.is_some() { self.omitted_completions(thread_id, rows, through_seq)? } else { HashMap::new() };
        let mut scratch = String::new();
        let mut out = Collector { hits: Vec::new(), offset, limit, total: 0 };
        for (i, row) in rows.iter().enumerate() {
            let omitted = matches!(row, TranscriptEntry::ToolCall { output_omitted: true, .. });
            let completion = match row {
                TranscriptEntry::ToolCall { seq, output_omitted: true, .. } => completions.get(seq).copied(),
                _ => None,
            };
            let slot = index.as_ref().map(|(entries, _)| &entries[i]);
            if let (Some(filter), Some((_, needle))) = (slot.and_then(OnceLock::get), &index)
                && filter.completion == completion
                && !filter.might_contain(needle)
            {
                continue;
            }
            let mut stored = None;
            let mut parts: Vec<(Origin, Cow<'_, str>)> = Vec::new();
            match row {
                TranscriptEntry::User { id, turn_id, seq, message, at, .. } if in_range(*at) => {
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
                    if query.is_some()
                        && let Some(thinking) = thinking
                    {
                        parts.push((origin(ThreadFindPart::Reasoning), Cow::Borrowed(thinking.as_str())));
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
                            completion,
                            through_seq,
                            query.expect("tool rows are keyword-only"),
                            &mut scratch,
                        )?;
                        if let Some(output) = &stored {
                            parts.push((origin(ThreadFindPart::ToolOutput), output_text(output)));
                        }
                    } else if let Some(output) = output {
                        parts.push((origin(ThreadFindPart::ToolOutput), output_text(output)));
                    }
                }
                _ => {}
            }
            // None can mean a query-specific JSON rejection. Never treat that
            // as an empty output, or index a legacy result without a stable key.
            if let Some(slot) = slot
                && !parts.is_empty()
                && (!omitted || (completion.is_some() && stored.is_some()))
            {
                slot.get_or_init(|| {
                    let mut filter = RowFilter { completion, ..RowFilter::default() };
                    for (_, text) in &parts {
                        filter.add(text);
                    }
                    filter
                });
            }
            for (origin, text) in parts {
                match query {
                    Some(query) => part_hits(query, &text, &origin, &mut out),
                    None => message_hit(&text, &origin, &mut out),
                }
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
    use koko_protocol::{ThreadEvent, UserMessage};
    use uuid::Uuid;

    fn prompt(seq: EventSeq, text: &str) -> ThreadEvent {
        ThreadEvent {
            seq,
            thread_id: ThreadId::nil(),
            turn_id: Some(Uuid::new_v4()),
            at: DateTime::UNIX_EPOCH,
            payload: EventPayload::TurnStarted {
                message_id: Uuid::new_v4(),
                message: UserMessage::text(text),
                interaction_mode: Default::default(),
            },
        }
    }

    #[test]
    fn find_index_reuses_unchanged_rows_and_discards_replaced_text() {
        let store = Store::open_in_memory().unwrap();
        let mut prior = TranscriptFold::default();
        let first = prompt(1, "nothing here");
        prior.apply(&first);
        prior.apply(&prompt(2, "old text"));
        let search = |fold: &TranscriptFold, text, case| {
            let q = FindQuery::new(text, case).unwrap();
            store.find_in_transcript(ThreadId::nil(), fold, 3, Some(&q), None, None, 0, 1).unwrap()
        };
        assert_eq!(search(&prior, "he", false).total, 1);
        assert!(prior.find_index.get().is_none());
        assert_eq!(search(&prior, "missing", false).total, 0);
        let mut next = TranscriptFold::default();
        next.apply(&first);
        next.apply(&prompt(2, "NEEDLE needle"));
        next.apply(&prompt(3, "Key café"));
        next.reuse_find_index(&prior);
        let index = next.find_index.get().unwrap();
        assert!(index[0].get().is_some());
        assert!(index[1].get().is_none());
        let page = search(&next, "needle", false);
        assert_eq!((page.total, page.hits.len(), page.truncated), (2, 1, true));
        assert_eq!(search(&next, "needle", true).total, 1);
        assert_eq!(search(&next, "key", false).total, 1);
        assert_eq!(search(&next, "cafe\u{301}", false).total, 1);
        assert_eq!(search(&prior, "old", false).total, 1);
        let mut extended = next.clone();
        extended.apply(&prompt(4, "new text"));
        assert!(extended.find_index.get().is_none());
        extended.reuse_find_index(&next);
        assert_eq!(search(&extended, "new", false).total, 1);
    }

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
        // A Greek word typed with a final sigma finds its capital spelling,
        // and the capital query finds the final-sigma spelling. Each Greek
        // letter is two bytes, so the words span 0..8 and 9..17.
        let greek = "ΟΔΟΣ οδος";
        assert_eq!(FindQuery::new("οδος", false).unwrap().ranges(greek), vec![(0, 8), (9, 17)]);
        assert_eq!(FindQuery::new("ΟΔΟΣ", false).unwrap().ranges(greek), vec![(0, 8), (9, 17)]);
        // Case-sensitive search keeps the final form distinct.
        assert_eq!(FindQuery::new("οδος", true).unwrap().ranges(greek), vec![(9, 17)]);
        assert!(FindQuery::new("a\nb", false).is_none());
    }

    #[test]
    fn composed_and_decomposed_spellings_match_each_other_whole() {
        // The same word stored composed, decomposed, and composed in capitals.
        let text = "café cafe\u{301} CAFÉ";
        let whole = vec![(0, 5), (6, 12), (13, 18)];
        for query in ["café", "cafe\u{301}", "CAFÉ", "CAFE\u{301}"] {
            assert_eq!(FindQuery::new(query, false).unwrap().ranges(text), whole, "query {query:?}");
        }
        // Case-sensitive and case-insensitive agree on which occurrences exist.
        assert_eq!(FindQuery::new("café", true).unwrap().ranges(text), vec![(0, 5), (6, 12)]);
        assert_eq!(FindQuery::new("cafe\u{301}", true).unwrap().ranges(text), vec![(0, 5), (6, 12)]);
        // Marks stored out of canonical order still match, and the range covers every original byte.
        assert_eq!(FindQuery::new("a\u{300}\u{315}", true).unwrap().ranges("a\u{315}\u{300}"), vec![(0, 5)]);
        // A match never crosses a line, in either spelling.
        assert_eq!(FindQuery::new("café", false).unwrap().ranges("café\ncafe\u{301}"), vec![(0, 5), (6, 12)]);
        assert!(FindQuery::new("café", false).unwrap().ranges("caf\né").is_empty());
    }

    #[test]
    fn a_query_never_matches_the_first_part_of_a_longer_character() {
        // An accented letter carrying a further mark, composed and decomposed.
        for text in ["ế", "e\u{302}\u{301}"] {
            assert!(FindQuery::new("ê", false).unwrap().ranges(text).is_empty(), "text {text:?}");
            assert!(FindQuery::new("e\u{302}", false).unwrap().ranges(text).is_empty(), "text {text:?}");
        }
        // A plain letter does not match inside an accented one, in either spelling or case mode.
        for case_sensitive in [true, false] {
            assert!(FindQuery::new("e", case_sensitive).unwrap().ranges("café cafe\u{301}").is_empty());
        }
        // A letter with a mark that has no composed form is still one character.
        assert!(FindQuery::new("q", true).unwrap().ranges("q\u{301}").is_empty());
        assert_eq!(FindQuery::new("q\u{301}", true).unwrap().ranges("q\u{301}"), vec![(0, 3)]);
        // A Hangul syllable without its tail does not match inside the syllable with one, and the
        // jamo spelling of a whole syllable matches the composed one whole.
        assert!(FindQuery::new("가", false).unwrap().ranges("각").is_empty());
        assert!(FindQuery::new("\u{1100}\u{1161}", false).unwrap().ranges("각").is_empty());
        assert!(FindQuery::new("\u{1100}\u{1161}", false).unwrap().ranges("\u{1100}\u{1161}\u{11a8}").is_empty());
        assert_eq!(FindQuery::new("가", false).unwrap().ranges("\u{1100}\u{1161}"), vec![(0, 6)]);
        assert_eq!(FindQuery::new("\u{1100}\u{1161}\u{11a8}", false).unwrap().ranges("각"), vec![(0, 3)]);
        // A lone mark does not match inside a character, and case folding that adds a mark
        // (İ folds to i plus a combining dot) does not let the plain letter match either.
        assert!(FindQuery::new("\u{301}", true).unwrap().ranges("café").is_empty());
        assert!(FindQuery::new("i", false).unwrap().ranges("İ").is_empty());
        assert_eq!(FindQuery::new("İ", false).unwrap().ranges("i\u{307}"), vec![(0, 3)]);
    }

    #[test]
    fn highlight_ranges_widen_to_whole_grapheme_clusters() {
        // क़ि is one cluster (base + nukta + vowel sign): matching क़ covers
        // the vowel sign too, in bytes (3 + 3 + 3).
        assert_eq!(FindQuery::new("क़", false).unwrap().ranges("क़िताब"), vec![(0, 9)]);
        // A base emoji query covers its skin-tone modifier, and the count
        // of matches does not change.
        assert_eq!(FindQuery::new("👍", false).unwrap().ranges("👍🏽 ok 👍🏽"), vec![(0, 8), (12, 20)]);
        // A flag highlights whole, never one regional indicator.
        assert_eq!(FindQuery::new("🇮", false).unwrap().ranges("🇮🇳 flag"), vec![(0, 8)]);
        // A zero-width-joiner family highlights whole from any member query.
        let family = "👨\u{200d}👩\u{200d}👧\u{200d}👦";
        assert_eq!(FindQuery::new("👨", false).unwrap().ranges(&format!("{family} family")), vec![(0, family.len())]);
        // Match finding itself is unchanged: a query ending inside a
        // character still refuses, cluster or not.
        assert!(FindQuery::new("क", false).unwrap().ranges("क्ष").is_empty());
    }

    #[test]
    fn offsets_and_snippets_stay_correct_around_decomposed_matches() {
        let query = FindQuery::new("café", false).unwrap();
        let origin = Origin {
            seq: 7,
            turn_id: TurnId::nil(),
            part: ThreadFindPart::Message,
            item_id: "m".into(),
            role: ThreadFindRole::Assistant,
            at: DateTime::UNIX_EPOCH,
        };
        let mut out = Collector { hits: Vec::new(), offset: 0, limit: 10, total: 0 };
        // Emoji (2 UTF-16 units), then the decomposed spelling (5 units), then the composed (4).
        part_hits(&query, "😀 cafe\u{301} café", &origin, &mut out);
        assert_eq!(out.hits.iter().map(|hit| (hit.offset, hit.length)).collect::<Vec<_>>(), vec![(3, 5), (9, 4)]);
        assert_eq!(out.hits[0].snippet, "😀 cafe\u{301} café");
    }

    #[test]
    fn the_json_prefilter_sees_through_normalization() {
        let mut scratch = String::new();
        let decomposed = FindQuery::new("cafe\u{301}", false).unwrap();
        assert!(decomposed.may_match_json("{\"output\":\"café\"}", &mut scratch));
        let composed = FindQuery::new("café", false).unwrap();
        assert!(composed.may_match_json("{\"output\":\"cafe\u{301}\"}", &mut scratch));
        assert!(!composed.may_match_json("{\"output\":\"tea\"}", &mut scratch));
        // A query whose decomposed form is ASCII still finds its composed spelling in stored JSON.
        let kelvin = FindQuery::new("K", true).unwrap();
        assert!(kelvin.may_match_json("{\"output\":\"\u{212a}\"}", &mut scratch));
        assert_eq!(kelvin.ranges("\u{212a}"), vec![(0, 3)]);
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
