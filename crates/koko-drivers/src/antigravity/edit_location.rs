//! Where an Antigravity edit sits in its file (T3 Code's `AntigravityEditLocation.ts` and
//! `withAntigravityEditPatches` in `AntigravityProtocol.ts`, ported line by line).
//!
//! agy reports some edits as bare old/new snippets (`TargetContent` / `ReplacementContent`), which a diff
//! view would number from line 1. While the edit is pending the file still holds the old text, so each
//! chunk is placed at its one whole-line match there and the diff gets a patch with real line numbers.
//! An edit that can't be placed gets a `snippet` patch (line unknown), and one whose text T3 Code's tool
//! payload bounds cut, or that is too large to preview cheaply, an `omitted` patch.
//!
//! Koko differs from T3 Code in one way the owner asked for: the file is read only inside the
//! session's workspace ([`read_pre_edit_file`]).

use std::path::Path;

use serde_json::{Map, Value, json};

use crate::acp::diff::{self, Hunk};

/// The largest file read to place a snippet (T3 Code's `PRE_EDIT_FILE_LIMIT`).
const PRE_EDIT_FILE_LIMIT: u64 = 1024 * 1024;
/// Changed lines every chunk of one call may add up to (`EDIT_DIFF_BUDGET`).
const EDIT_DIFF_BUDGET: usize = 1_000;
/// The most old and new text, in UTF-16 units, a call's chunks may carry (`EDIT_TEXT_BUDGET`).
const EDIT_TEXT_BUDGET: usize = 256 * 1024;
/// jsdiff's default `structuredPatch` context, which T3 Code's snippet hunks use.
const SNIPPET_CONTEXT: usize = 4;
const SNIPPET_LABEL: &str = " snippet, line unknown";

/// T3 Code's `TOOL_TEXT_LIMIT`: the most UTF-16 units one tool text keeps, and the longest patch.
const TOOL_TEXT_LIMIT: usize = 8_000;
/// What T3 Code puts before the tail it keeps of a longer text (`TOOL_TEXT_TRUNCATED`).
const TOOL_TEXT_TRUNCATED: &str = "[Earlier output truncated]\n\n";
const COMMAND_LINE_TRUNCATED: &str = "\n\n[Command truncated]";

/// Reads the file an edit names as it is before the edit ([`read_pre_edit_file`]).
pub(crate) type ReadFile<'a> = &'a dyn Fn(&str) -> Option<String>;

/// What [`edit_patch`] made of an edit.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EditPatch {
    /// Not a replacement edit: its diff stays as it came.
    None,
    /// Too large to preview cheaply, or not one T3 Code can draw (`ANTIGRAVITY_EDIT_DIFF_OMITTED`).
    Omitted,
    /// A unified diff: located, or labeled as snippets ([`is_snippet_patch`]).
    Text(String),
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// True when no chunk could be placed; a patch never mixes placed and unplaced chunks.
pub(crate) fn is_snippet_patch(patch: &str) -> bool {
    patch.lines().find(|line| is_hunk_header(line)).is_some_and(|line| line.ends_with(SNIPPET_LABEL))
}

/// A line `/^@@ .* @@.*$/` matches.
fn is_hunk_header(line: &str) -> bool {
    line.strip_prefix("@@ ").is_some_and(|rest| rest.contains(" @@"))
}

/// A positive whole number (T3 Code's `PositiveInt`); anything else is unspecified.
fn line_of(value: Option<&Value>) -> Option<usize> {
    let number = value?.as_f64()?;
    (number >= 1.0 && number.fract() == 0.0 && number <= usize::MAX as f64).then_some(number as usize)
}

/// agy accepts edit arguments in either casing; a present PascalCase value wins (`pascalKeys`).
fn pascal_keys(value: &Value) -> Value {
    const PASCAL: [(&str, &str); 5] = [
        ("replacement_chunks", "ReplacementChunks"),
        ("target_content", "TargetContent"),
        ("replacement_content", "ReplacementContent"),
        ("start_line", "StartLine"),
        ("end_line", "EndLine"),
    ];
    match value {
        Value::Array(items) => Value::Array(items.iter().map(pascal_keys).collect()),
        Value::Object(fields) => {
            let mut result = Map::new();
            for (key, entry) in fields {
                match PASCAL.iter().find(|(snake, _)| snake == key) {
                    None => {
                        if result.get(key).is_none_or(Value::is_null) {
                            result.insert(key.clone(), pascal_keys(entry));
                        }
                    }
                    Some((_, pascal)) => {
                        if fields.get(*pascal).is_none_or(Value::is_null) {
                            result.insert((*pascal).to_owned(), pascal_keys(entry));
                        }
                    }
                }
            }
            Value::Object(result)
        }
        other => other.clone(),
    }
}

struct Chunk {
    target: String,
    replacement: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
}

/// One replacement chunk: both texts are strings (`ReplacementChunk`).
fn chunk_of(value: &Value) -> Option<Chunk> {
    let object = value.as_object()?;
    Some(Chunk {
        target: object.get("TargetContent")?.as_str()?.to_owned(),
        replacement: object.get("ReplacementContent")?.as_str()?.to_owned(),
        start_line: line_of(object.get("StartLine")),
        end_line: line_of(object.get("EndLine")),
    })
}

/// `replace_file_content` sends one chunk at the top level; `multi_replace_file_content` a list.
fn decode_chunks(raw_input: &Value) -> Option<Vec<Chunk>> {
    let input = pascal_keys(raw_input);
    if let Some(list) = input.get("ReplacementChunks").and_then(Value::as_array)
        && !list.is_empty()
        && let Some(chunks) = list.iter().map(chunk_of).collect::<Option<Vec<_>>>()
    {
        return Some(chunks);
    }
    chunk_of(&input).map(|chunk| vec![chunk])
}

/// The first location's line, when every location is an object (`decodeLocations`).
fn announced_line(locations: Option<&Value>) -> Option<usize> {
    let locations = locations?.as_array()?;
    if !locations.iter().all(Value::is_object) {
        return None;
    }
    line_of(locations.first()?.get("line"))
}

/// The line of the snippet's only match starting within `from..=to`, if it spans whole lines
/// (`uniqueStartLine`).
fn unique_start_line(text: Option<&str>, snippet: &str, from: usize, to: usize) -> Option<usize> {
    let text = text?;
    if snippet.is_empty() {
        return None;
    }
    let mut found: Option<(usize, bool)> = None;
    let (mut line, mut line_start) = (1, 0);
    let mut next_break = text.find('\n');
    let mut search = 0;
    while let Some(offset) = text[search..].find(snippet) {
        let index = search + offset;
        while let Some(at) = next_break.filter(|&at| at < index) {
            line += 1;
            line_start = at + 1;
            next_break = text[line_start..].find('\n').map(|found| line_start + found);
        }
        // Overlapping matches count too: search again one character on.
        search = index + text[index..].chars().next().map_or(1, char::len_utf8);
        if line > to {
            break;
        }
        if line < from {
            continue;
        }
        if found.is_some() {
            return None;
        }
        let end = index + snippet.len();
        // A hunk replaces whole lines.
        let whole = index == line_start && (end == text.len() || snippet.ends_with('\n') || text.as_bytes().get(end) == Some(&b'\n'));
        found = Some((line, whole));
    }
    found.filter(|&(_, whole)| whole).map(|(line, _)| line)
}

fn snippet_hunks(old: &str, new: &str, max_edits: usize) -> Option<Vec<Hunk>> {
    let before = old.replace("\r\n", "\n");
    let after = new.replace("\r\n", "\n");
    // A target without its newline keeps the line's own newline, on both sides.
    let eol = if before.ends_with('\n') { "" } else { "\n" };
    diff::structured_patch(&(before + eol), &(after + eol), SNIPPET_CONTEXT, Some(max_edits))
}

fn changed_lines(hunks: &[Hunk]) -> usize {
    hunks.iter().map(|hunk| hunk.lines.iter().filter(|line| line.starts_with('+') || line.starts_with('-')).count()).sum()
}

/// agy reports replacements as bare old/new snippets. `StartLine` only starts agy's search range, so a
/// chunk is placed at its unique match in the pre-edit file within that range. All-unplaced chunks get
/// hunks labeled as snippets; a mix is omitted (`antigravityEditPatch`). `read` is passed only while the
/// edit is pending, when the file still holds the old text.
pub(crate) fn edit_patch(path: &str, raw_input: &Value, locations: Option<&Value>, read: Option<ReadFile<'_>>) -> EditPatch {
    let Some(listed) = decode_chunks(raw_input) else { return EditPatch::None };
    let announced = announced_line(locations);
    let single = listed.len() == 1;
    let chunks: Vec<Chunk> =
        listed.into_iter().map(|chunk| Chunk { start_line: chunk.start_line.or(if single { announced } else { None }), ..chunk }).collect();
    let text_size: usize = chunks.iter().map(|chunk| utf16_len(&chunk.target) + utf16_len(&chunk.replacement)).sum();
    if text_size > EDIT_TEXT_BUDGET {
        return EditPatch::Omitted;
    }
    let mut budget = EDIT_DIFF_BUDGET;
    let mut file: Option<Option<String>> = None;
    let mut placed: Vec<(usize, Vec<Hunk>)> = Vec::new();
    let mut snippets: Vec<Hunk> = Vec::new();
    for chunk in chunks {
        // Whether a changed final line break, or a cleared line, splits, joins or removes lines
        // depends on what follows the match. Only a whole-line delete is certain.
        let target_ends_line = chunk.target.ends_with('\n');
        let uncertain =
            if chunk.replacement.is_empty() { !target_ends_line } else { target_ends_line != chunk.replacement.ends_with('\n') };
        if uncertain {
            return EditPatch::Omitted;
        }
        let Some(hunks) = snippet_hunks(&chunk.target, &chunk.replacement, budget) else { return EditPatch::Omitted };
        // A change to the line ending alone leaves no LF hunk to show.
        if hunks.is_empty() && chunk.target != chunk.replacement {
            return EditPatch::Omitted;
        }
        let Some(left) = budget.checked_sub(changed_lines(&hunks)) else { return EditPatch::Omitted };
        budget = left;
        let mut start = None;
        if let Some(read) = read {
            // Line numbers do not depend on CRLF, so search with LF on both sides.
            let file = file.get_or_insert_with(|| read(path).map(|text| text.replace("\r\n", "\n")));
            start = unique_start_line(
                file.as_deref(),
                &chunk.target.replace("\r\n", "\n"),
                chunk.start_line.unwrap_or(1),
                chunk.end_line.unwrap_or(usize::MAX),
            );
        }
        match start {
            Some(start) => placed.push((start, hunks)),
            None => snippets.extend(hunks),
        }
    }
    // A placed hunk beside an unplaced one would still number the unplaced one from line 1.
    if !placed.is_empty() && !snippets.is_empty() {
        return EditPatch::Omitted;
    }
    placed.sort_by_key(|(start, _)| *start);
    let mut shift: isize = 0;
    let mut placed_hunks = Vec::new();
    for (start, hunks) in placed {
        for hunk in &hunks {
            placed_hunks.push(Hunk {
                old_start: hunk.old_start + start - 1,
                new_start: (hunk.new_start as isize + start as isize - 1 + shift).max(0) as usize,
                ..hunk.clone()
            });
        }
        for hunk in &hunks {
            shift += hunk.new_lines as isize - hunk.old_lines as isize;
        }
    }
    let section = |hunks: &[Hunk]| if hunks.is_empty() { String::new() } else { diff::format_patch(path, path, hunks) };
    let labeled = section(&snippets)
        .split('\n')
        .map(|line| if line.starts_with("@@ ") && line.ends_with(" @@") { format!("{line}{SNIPPET_LABEL}") } else { line.to_owned() })
        .collect::<Vec<_>>()
        .join("\n");
    let patch = [section(&placed_hunks), labeled].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
    if patch.is_empty() { EditPatch::None } else { EditPatch::Text(patch) }
}

/// The file as it is before the edit, for snippet matching: only a regular file of at most 1 MiB inside
/// the workspace, after following symlinks. Anything else stays unlocated (`readAntigravityPreEditFile`).
pub(crate) fn read_pre_edit_file(workspace: &Path, path: &str) -> Option<String> {
    let root = workspace.canonicalize().ok()?;
    let path = Path::new(path);
    let path = if path.is_absolute() { path.to_path_buf() } else { workspace.join(path) };
    let real = path.canonicalize().ok()?;
    if !real.starts_with(&root) {
        return None;
    }
    let meta = std::fs::metadata(&real).ok()?;
    if !meta.is_file() || meta.len() > PRE_EDIT_FILE_LIMIT {
        return None;
    }
    use std::io::Read;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(&real).ok()?.take(PRE_EDIT_FILE_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > PRE_EDIT_FILE_LIMIT {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

// ---------------------------------------------------------------------------------------------------
// T3 Code's tool payload bounds (`sanitizeAntigravityToolPayload`), which decide when an edit's text
// was cut. Koko keeps the whole text; these copies only decide what T3 Code would have shown.

/// The tail of `text` past `limit` UTF-16 units, behind T3 Code's marker (`boundText`).
fn bound_text(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= limit {
        return text.to_owned();
    }
    format!("{TOOL_TEXT_TRUNCATED}{}", String::from_utf16_lossy(&units[units.len() - limit..]))
}

/// `boundCommandText`: as [`bound_text`], but a text it already bounded stays as it is.
fn bound_command_text(text: &str, limit: usize) -> String {
    let length = utf16_len(text);
    if length <= limit || (length <= limit + utf16_len(TOOL_TEXT_TRUNCATED) && text.starts_with(TOOL_TEXT_TRUNCATED)) {
        return text.to_owned();
    }
    bound_text(text, limit)
}

/// `boundCommandLine`: a command line keeps its head.
fn bound_command_line(text: &str, limit: usize) -> String {
    let length = utf16_len(text);
    if length <= limit || (length <= limit + utf16_len(COMMAND_LINE_TRUNCATED) && text.ends_with(COMMAND_LINE_TRUNCATED)) {
        return text.to_owned();
    }
    let units: Vec<u16> = text.encode_utf16().take(limit).collect();
    format!("{}{COMMAND_LINE_TRUNCATED}", String::from_utf16_lossy(&units))
}

struct Budget {
    nodes: isize,
    text: isize,
}

fn sanitize(value: &Value, budget: &mut Budget, depth: usize, field: Option<&str>) -> Option<Value> {
    if depth > 12 {
        return None;
    }
    budget.nodes -= 1;
    if budget.nodes < 0 {
        return None;
    }
    match value {
        Value::String(text) => {
            if text.get(..11).is_some_and(|head| head.eq_ignore_ascii_case("data:image/")) || budget.text <= 0 {
                return None;
            }
            let limit = TOOL_TEXT_LIMIT.min(budget.text as usize);
            let text = match field {
                Some("CommandLine" | "command_line" | "commandLine" | "command") => bound_command_line(text, limit),
                Some("aggregatedOutput" | "combinedOutput" | "combined_output" | "output" | "text") => bound_command_text(text, limit),
                _ => bound_text(text, limit),
            };
            budget.text -= utf16_len(&text) as isize;
            Some(Value::String(text))
        }
        Value::Array(items) => {
            let mut result = Vec::new();
            for item in items {
                if budget.nodes <= 0 {
                    break;
                }
                if let Some(item) = sanitize(item, budget, depth + 1, None) {
                    result.push(item);
                }
            }
            Some(Value::Array(result))
        }
        Value::Object(fields) => {
            let image = fields.get("type").and_then(Value::as_str) == Some("image");
            let image_mime = fields.get("mimeType").and_then(Value::as_str).is_some_and(|mime| mime.starts_with("image/"));
            let mut result = Map::new();
            for (key, entry) in fields {
                if budget.nodes <= 0 {
                    break;
                }
                // Image bytes are kept, or dropped, outside the text budget.
                let duplicate_output = matches!(key.as_str(), "formatted_output" | "formattedOutput")
                    && (Some(entry) == fields.get("combinedOutput") || Some(entry) == fields.get("combined_output"));
                if (image && matches!(key.as_str(), "data" | "blob")) || (key == "blob" && image_mime) || duplicate_output {
                    continue;
                }
                if let Some(entry) = sanitize(entry, budget, depth + 1, Some(key)) {
                    result.insert(key.clone(), entry);
                }
            }
            Some(Value::Object(result))
        }
        other => Some(other.clone()),
    }
}

/// `sanitizeAntigravityToolPayload`.
fn sanitize_payload(data: &Value) -> Value {
    sanitize(data, &mut Budget { nodes: 512, text: 64_000 }, 0, None).unwrap_or(Value::Null)
}

/// `hasTruncatedText`.
fn has_truncated_text(value: Option<&Value>) -> bool {
    match value {
        Some(Value::String(text)) => text.starts_with(TOOL_TEXT_TRUNCATED),
        Some(Value::Array(items)) => items.iter().any(|item| has_truncated_text(Some(item))),
        Some(Value::Object(fields)) => fields.values().any(|item| has_truncated_text(Some(item))),
        _ => false,
    }
}

// ---------------------------------------------------------------------------------------------------
// One tool call's state as T3 Code keeps it across notifications (`makeToolCallState`,
// `mergeToolCallState`), normalized by `normalizeAntigravityToolCall` for edits.

/// A tool call's merged state: its `data` (normalized once it is an edit) and its status.
#[derive(Default, Debug)]
pub(crate) struct CallState {
    data: Map<String, Value>,
    status: Option<&'static str>,
}

/// T3 Code's bounding of a tool call's content as it arrives (`extractTextContentFromToolCallContent`,
/// `sanitizeAcpToolCallContent`): text entries keep their last 8 000 units, a V1 diff its path and texts.
fn arrived_content(content: &[Value]) -> Vec<Value> {
    content
        .iter()
        .filter_map(|entry| match entry.get("type").and_then(Value::as_str)? {
            "content" => {
                let text = entry.pointer("/content/text").and_then(Value::as_str).unwrap_or_default();
                let text = if utf16_len(text) > TOOL_TEXT_LIMIT { bound_text(text.trim(), TOOL_TEXT_LIMIT) } else { text.to_owned() };
                Some(json!({ "type": "content", "content": { "type": "text", "text": text } }))
            }
            "diff" if entry.get("changes").is_some() => {
                let mut diff = json!({ "type": "diff", "changes": entry["changes"] });
                if let Some(patch) = entry.get("patch") {
                    diff["patch"] = patch.clone();
                }
                Some(diff)
            }
            "diff" => {
                let mut diff = Map::new();
                diff.insert("type".into(), json!("diff"));
                diff.insert("path".into(), entry.get("path").cloned().unwrap_or(Value::Null));
                if let Some(old) = entry.get("oldText").filter(|old| !old.is_null()) {
                    diff.insert("oldText".into(), old.clone());
                }
                diff.insert("newText".into(), entry.get("newText").cloned().unwrap_or(Value::Null));
                Some(Value::Object(diff))
            }
            "terminal" => Some(json!({ "type": "terminal", "terminalId": entry.get("terminalId") })),
            _ => None,
        })
        .collect()
}

/// `boundToolCallRawOutput`.
fn bounded_raw_output(raw: &Value) -> Value {
    let mut raw = raw.clone();
    if let Some(fields) = raw.as_object_mut() {
        for key in ["content", "stdout", "stderr", "output"] {
            if let Some(Value::String(text)) = fields.get(key)
                && utf16_len(text) > TOOL_TEXT_LIMIT
            {
                let bounded = bound_text(text, TOOL_TEXT_LIMIT);
                fields.insert(key.into(), Value::String(bounded));
            }
        }
    }
    raw
}

fn trimmed_path(value: Option<&Value>) -> Option<String> {
    value?.as_str().map(str::trim).filter(|path| !path.is_empty()).map(str::to_owned)
}

/// `locationsFromToolCallInput`.
fn locations_of(update: &Value) -> Option<Value> {
    match update.get("locations") {
        Some(Value::Null) => return Some(json!([])),
        Some(Value::Array(items)) if items.is_empty() => return Some(json!([])),
        _ => {}
    }
    let mut locations: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |location: Map<String, Value>, path: String| {
        if seen.insert(path.clone()) {
            let mut location = location;
            location.insert("path".into(), Value::String(path));
            locations.push(Value::Object(location));
        }
    };
    for location in update.get("locations").and_then(Value::as_array).into_iter().flatten() {
        if let Some(path) = trimmed_path(location.get("path")) {
            push(location.as_object().cloned().unwrap_or_default(), path);
        }
    }
    for entry in update.get("content").and_then(Value::as_array).into_iter().flatten() {
        if entry.get("type").and_then(Value::as_str) == Some("diff")
            && let Some(path) = trimmed_path(entry.get("path"))
        {
            push(Map::new(), path);
        }
    }
    for source in ["rawInput", "rawOutput"] {
        if let Some(fields) = update.get(source).and_then(Value::as_object) {
            for key in ["path", "filePath", "file_path"] {
                if let Some(path) = trimmed_path(fields.get(key)) {
                    push(Map::new(), path);
                }
            }
        }
    }
    (!locations.is_empty()).then_some(Value::Array(locations))
}

/// A notification's own `data` (`makeToolCallState`), in T3 Code's key order.
fn arrived_data(update: &Value) -> Map<String, Value> {
    let mut data = Map::new();
    data.insert("toolCallId".into(), json!(update.get("toolCallId").and_then(Value::as_str).unwrap_or_default().trim()));
    // A null clears the field (`mergeToolCallState`).
    for (key, field) in [
        ("name", "name"),
        ("title", "title"),
        ("kind", "kind"),
        ("status", "status"),
        ("content", "content"),
        ("rawInput", "rawInput"),
        ("meta", "_meta"),
    ] {
        if update.get(field).is_some_and(Value::is_null) {
            data.insert(key.into(), Value::Null);
        }
    }
    if let Some(name) = update.get("name").filter(|name| !name.is_null()) {
        data.insert("name".into(), name.clone());
    }
    if let Some(kind) = update.get("kind").and_then(Value::as_str).map(str::trim).filter(|kind| !kind.is_empty()) {
        data.insert("kind".into(), json!(kind));
    }
    if let Some(title) = update.get("title").and_then(Value::as_str).map(str::trim).filter(|title| !title.is_empty()) {
        data.insert("title".into(), json!(title));
    }
    if let Some(input) = update.get("rawInput") {
        data.insert("rawInput".into(), input.clone());
    }
    if let Some(meta) = update.get("_meta").filter(|meta| meta.is_object()) {
        data.insert("meta".into(), meta.clone());
    }
    if let Some(raw) = update.get("rawOutput") {
        data.insert("rawOutput".into(), bounded_raw_output(raw));
    }
    if let Some(content) = update.get("content").and_then(Value::as_array) {
        data.insert("content".into(), Value::Array(arrived_content(content)));
    }
    if let Some(locations) = locations_of(update) {
        data.insert("locations".into(), locations);
    }
    data
}

fn has_keys(value: Option<&Value>) -> bool {
    value.and_then(Value::as_object).is_some_and(|fields| !fields.is_empty())
}

/// `mergeToolActivityData`.
fn merge_data(previous: &Map<String, Value>, next: Map<String, Value>) -> Map<String, Value> {
    let input_cleared = next.get("rawInput").is_some_and(Value::is_null);
    let next_input = next.get("rawInput").cloned();
    let mut merged = previous.clone();
    for (key, value) in next {
        merged.insert(key, value);
    }
    merged.retain(|_, value| !value.is_null());
    if previous.is_empty() || input_cleared {
        return merged;
    }
    let input = if has_keys(next_input.as_ref()) { next_input } else { previous.get("rawInput").cloned().or(next_input) };
    match input {
        Some(input) if has_keys(Some(&input)) => {
            merged.insert("rawInput".into(), input);
        }
        _ => {
            merged.shift_remove("rawInput");
        }
    }
    merged
}

/// `normalizeToolCallStatus`; a `tool_call` without one is pending.
fn status_of(update: &Value) -> Option<&'static str> {
    match update.get("status").and_then(Value::as_str) {
        Some("pending") => Some("pending"),
        Some("in_progress" | "inProgress") => Some("inProgress"),
        Some("completed") => Some("completed"),
        Some("failed" | "cancelled") => Some("failed"),
        _ if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call") => Some("pending"),
        _ => None,
    }
}

impl CallState {
    /// Fold one `tool_call` or `tool_call_update` into the call and normalize it as T3 Code does
    /// (`normalizeAntigravityToolCall`). Returns the call's diff entries for Koko's wire
    /// ([`wire_diffs`]) when it is an edit with any. `read` reads the pre-edit file.
    pub(crate) fn apply(&mut self, update: &Value, read: ReadFile<'_>) -> Option<Vec<Value>> {
        let next = arrived_data(update);
        let cleared = next.get("status").is_some_and(Value::is_null);
        self.status = match status_of(update) {
            Some(status) => Some(status),
            None if cleared => None,
            None => self.status,
        };
        let merged = merge_data(&self.data, next);
        let edit = merged.get("kind").and_then(Value::as_str) == Some("edit");
        // T3 Code keeps the bounded payload as the call's state.
        let Value::Object(mut data) = sanitize_payload(&Value::Object(merged)) else { return None };
        let content = data.get("content").and_then(Value::as_array).cloned().unwrap_or_default();
        // Full-access edits report only a path; the checkpoint diff is the review.
        if !edit || !content.iter().any(|entry| entry.get("type").and_then(Value::as_str) == Some("diff")) {
            self.data = data;
            return None;
        }
        let read = (self.status == Some("pending")).then_some(read);
        let snapshot = Value::Object(data.clone());
        let content: Vec<Value> = content.iter().map(|entry| with_edit_patch(entry, &snapshot, read)).collect();
        let diffs = wire_diffs(&content);
        data.insert("content".into(), Value::Array(content));
        self.data = data;
        Some(diffs)
    }
}

/// One content entry with its patch (`withAntigravityEditPatches`).
fn with_edit_patch(entry: &Value, data: &Value, read: Option<ReadFile<'_>>) -> Value {
    let Some(path) = entry.get("path").and_then(Value::as_str).filter(|_| entry.get("type").and_then(Value::as_str) == Some("diff")) else {
        return entry.clone();
    };
    let omitted = || {
        let mut entry = entry.clone();
        entry["patch"] = json!({ "format": "omitted" });
        entry
    };
    // Keep the first patch: once the edit runs, the file no longer holds the old text. A later
    // update's shared text budget can cut or drop it, and a cut patch would misplace the hunk.
    if let Some(patch) = entry.get("patch") {
        let cut = patch.is_object()
            && patch.get("format").and_then(Value::as_str) != Some("omitted")
            && patch.get("text").and_then(Value::as_str).is_none_or(|text| text.starts_with(TOOL_TEXT_TRUNCATED));
        return if cut { omitted() } else { entry.clone() };
    }
    // Bounding keeps only the tail of long text, so a cut snippet cannot be located and a cut old or
    // new text would render the cut as file content.
    if [data.get("rawInput"), entry.get("oldText"), entry.get("newText")].into_iter().any(has_truncated_text) {
        return omitted();
    }
    let raw_input = data.get("rawInput").cloned().unwrap_or(Value::Null);
    match edit_patch(path, &raw_input, data.get("locations"), read) {
        EditPatch::Omitted => omitted(),
        // A truncated patch would no longer parse, and bare snippets would render at line 1.
        EditPatch::Text(text) if utf16_len(&text) > TOOL_TEXT_LIMIT => omitted(),
        EditPatch::None => entry.clone(),
        EditPatch::Text(text) => {
            let mut entry = entry.clone();
            entry["patch"] = if is_snippet_patch(&text) { json!({ "format": "snippet", "text": text }) } else { json!({ "text": text }) };
            entry
        }
    }
}

/// The call's diff entries as Koko's wire carries them to [`crate::acp::diff::content_diff`]: a
/// located patch as text marked [`crate::acp::wire::DIFF`], a `snippet` or `omitted` one as text marked
/// unpreviewable (a snippet with its old and new text as an edit), and a diff without a patch as the V1
/// diff it came as.
pub(crate) fn wire_diffs(content: &[Value]) -> Vec<Value> {
    use crate::acp::wire::{DIFF, SNIPPET_EDIT, UNPREVIEWABLE};
    content
        .iter()
        .filter(|entry| entry.get("type").and_then(Value::as_str) == Some("diff"))
        .filter_map(|entry| {
            let Some(patch) = entry.get("patch") else {
                // A diff T3 Code's bounds dropped the new text of draws nothing.
                return entry.get("newText").is_some_and(Value::is_string).then(|| entry.clone());
            };
            let text = patch.get("text").and_then(Value::as_str).unwrap_or_default();
            let item = |meta: Value| json!({ "type": "content", "content": { "type": "text", "text": text }, "_meta": meta });
            Some(match patch.get("format").and_then(Value::as_str) {
                Some("snippet") => {
                    let mut meta = json!({ UNPREVIEWABLE: true });
                    if let (Some(old), Some(new)) =
                        (entry.get("oldText").and_then(Value::as_str), entry.get("newText").and_then(Value::as_str))
                    {
                        meta[SNIPPET_EDIT] = json!({ "oldText": old, "newText": new });
                    }
                    item(meta)
                }
                Some("omitted") => item(json!({ UNPREVIEWABLE: true })),
                _ => item(json!({ DIFF: true })),
            })
        })
        .collect()
}

#[cfg(test)]
#[path = "edit_location_tests.rs"]
mod tests;
