use super::*;

pub(super) fn root(context: &ProbeContext) -> Result<PathBuf> {
    Ok(env(context, "CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or(home(context)?.join(".claude")).join("projects"))
}

/// Whether `<root>/<project>/<id>.jsonl` exists in any project folder under `root` (Claude Code's
/// `projects`). Only names are read. A project folder that is a symlink counts, as Claude Code follows it.
/// A missing `root` means Claude Code has no saved sessions at all. Any error other than "not found" makes
/// the answer [`NativeTranscript::Unknown`] unless the file was found elsewhere.
pub(super) fn transcript_in(root: &Path, id: &str) -> NativeTranscript {
    // Claude Code names sessions with UUIDs; anything that could leave the folder is not one of them.
    if id.is_empty() || id.contains(['/', '\\']) || id.starts_with('.') {
        return NativeTranscript::Unknown;
    }
    let file = format!("{id}.jsonl");
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return NativeTranscript::Missing,
        Err(_) => return NativeTranscript::Unknown,
    };
    let mut inconclusive = false;
    for entry in entries {
        let Ok(entry) = entry else {
            inconclusive = true;
            continue;
        };
        // `metadata` follows a symlinked project folder.
        let dir = entry.path();
        match std::fs::metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                inconclusive = true;
                continue;
            }
        }
        match dir.join(&file).try_exists() {
            Ok(true) => return NativeTranscript::Present,
            Ok(false) => {}
            Err(_) => inconclusive = true,
        }
    }
    if inconclusive { NativeTranscript::Unknown } else { NativeTranscript::Missing }
}

pub(super) fn summary(path: &Path, records: &[Value]) -> Option<SavedSession> {
    let first = records.iter().find(|v| v["cwd"].is_string() && v["sessionId"].is_string() && v["isSidechain"] != true)?;
    // A saved title can be the markup of the command that opened the session; that is no title.
    let saved = |key: &str| records.iter().rev().find_map(|v| v[key].as_str()).map(str::trim).filter(|title| plain_title(title));
    // A prompt names the session; a bare command such as `/review` only when nothing else does. Read up to the
    // first prompt, and only when there is no saved title.
    let typed = || {
        let mut command = None;
        for record in records.iter().filter(|v| v["type"] == "user" && v["isMeta"] != true) {
            let Some(typed) = typed_text(&content_text(&record["message"]["content"])) else { continue };
            if !typed.title.is_empty() {
                return Some(typed.title);
            }
            if command.is_none() && !typed.text.is_empty() {
                command = Some(typed.text);
            }
        }
        command
    };
    let name =
        saved("customTitle").or_else(|| saved("aiTitle")).map(str::to_string).or_else(typed).unwrap_or_else(|| "Untitled session".into());
    Some(SavedSession {
        provider: ProviderKind::ClaudeCode,
        id: first["sessionId"].as_str()?.into(),
        title: title(&name),
        cwd: first["cwd"].as_str()?.into(),
        updated_at: path.metadata().and_then(|m| m.modified()).ok().map(DateTime::<Utc>::from).unwrap_or_else(Utc::now),
        model: records
            .iter()
            .rev()
            .find_map(|v| v.pointer("/message/model").and_then(Value::as_str))
            .filter(|m| *m != "<synthetic>")
            .map(str::to_string),
        thread_id: None,
    })
}

pub(super) async fn list(context: &ProbeContext, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
    let root = root(context)?;
    let context = context.clone();
    let start = offset(cursor)?;
    let query = query.to_string();
    tokio::task::spawn_blocking(move || {
        let files = jsonl_files(&root)?;
        Ok(file_page(&files, start, &context, &query, summary).0)
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
}

pub(super) async fn read(context: &ProbeContext, id: &str) -> Result<SessionHistory> {
    let root = root(context)?;
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        let paths = jsonl_files(&root)?.into_iter().filter(|p| p.file_stem().and_then(|s| s.to_str()) == Some(&id)).collect::<Vec<_>>();
        if paths.len() != 1 {
            return Err(DriverError::Protocol(
                "Session is missing or ambiguous. Open it in Claude Code, then refresh the session list.".into(),
            ));
        }
        read_path(&paths[0], &id)
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
}

/// Read the file a listing found for `id`.
pub(super) fn read_path(path: &Path, id: &str) -> Result<SessionHistory> {
    let records = read_records(path)?;
    let session = summary(path, &records)
        .filter(|s| s.id == id)
        .ok_or_else(|| DriverError::Protocol("Claude session has no working folder. Open it in Claude Code first.".into()))?;
    Ok(parse(session, records))
}

pub(super) fn parse(session: SavedSession, records: Vec<Value>) -> SessionHistory {
    let records = records
        .into_iter()
        .filter(|v| v["isSidechain"] != true)
        .map(|mut record| {
            // Native compaction resets parentUuid but retains the historical link.
            if record["subtype"] == "compact_boundary" && record["parentUuid"].is_null() && record["logicalParentUuid"].is_string() {
                record["parentUuid"] = record["logicalParentUuid"].clone();
            }
            record
        })
        .collect::<Vec<_>>();
    let mut history = History::default();
    for record in active_branch(&records, "uuid", "parentUuid") {
        let at = timestamp(&record["timestamp"]).unwrap_or(session.updated_at);
        let message = &record["message"];
        match record["type"].as_str().unwrap_or("") {
            "user" => {
                for part in message["content"].as_array().into_iter().flatten() {
                    if part["type"] == "tool_result"
                        && let Some(id) = part["tool_use_id"].as_str()
                    {
                        history.result(at, id, part["content"].clone(), part["is_error"] == true);
                    }
                }
                let mut user = user_content(&message["content"]);
                if record["isMeta"] != true && record["isCompactSummary"] != true {
                    user = typed_message(user);
                }
                if record["isMeta"] == true || record["isCompactSummary"] == true {
                    let text = user.plain_text();
                    if !text.is_empty() {
                        history.notice(at, text);
                    }
                } else {
                    history.user(at, user);
                }
            }
            "assistant" => {
                for part in message["content"].as_array().into_iter().flatten() {
                    match part["type"].as_str().unwrap_or("") {
                        "text" | "refusal" => history.assistant(at, crate::assistant_block_text(part).unwrap_or("").into(), None),
                        "thinking" => history.assistant(at, String::new(), part["thinking"].as_str().map(str::to_string)),
                        "tool_use" => {
                            if let (Some(id), Some(name)) = (part["id"].as_str(), part["name"].as_str()) {
                                history.tool(at, id, name, part["input"].clone());
                            }
                        }
                        _ => {}
                    }
                }
            }
            "system" if record["subtype"] == "compact_boundary" => history.notice(at, "Conversation compacted in Claude Code.".into()),
            _ => {}
        }
    }
    history.finish(session)
}

/// What a person typed in a Claude Code user turn, and the part of it that may name the session.
#[derive(Debug, PartialEq)]
struct Typed {
    text: String,
    title: String,
}

/// Claude Code records its own UI as user turns: slash commands, `!` shell runs and their output, task
/// notifications and interruptions. `None` for its output, which nobody typed; a command or shell run as
/// it was typed (`/review src`, `!ls`); any other text as is. A prompt Claude Code was woken with
/// (`<wake reason=…>…</wake>`) is titled after the prompt inside.
fn typed_text(text: &str) -> Option<Typed> {
    let trimmed = text.trim();
    const OUTPUT: &[&str] = &[
        "<task-notification>",
        "<local-command-stdout>",
        "<local-command-stderr>",
        "<local-command-caveat>",
        "<bash-stdout>",
        "<bash-stderr>",
    ];
    if OUTPUT.iter().any(|tag| trimmed.starts_with(tag))
        || trimmed == "[Request interrupted by user]"
        || trimmed == "[Request interrupted by user for tool use]"
    {
        return None;
    }
    if let Some(command) = trimmed.strip_prefix("<bash-input>").and_then(|rest| rest.strip_suffix("</bash-input>")) {
        return Some(Typed { text: format!("!{command}"), title: String::new() });
    }
    if trimmed.starts_with("<command-name>") || trimmed.starts_with("<command-message>") {
        let name = tag(trimmed, "command-name")
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("/{}", tag(trimmed, "command-message").unwrap_or("").trim()));
        let args = tag(trimmed, "command-args").unwrap_or("").trim();
        let text = if args.is_empty() { name } else { format!("{name} {args}") };
        return Some(Typed { text, title: args.to_string() });
    }
    let title = woken_prompt(trimmed).unwrap_or(trimmed).to_string();
    Some(Typed { text: text.to_string(), title })
}

/// The text between `<name>` and `</name>`.
fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let start = text.find(&format!("<{name}>"))? + name.len() + 2;
    let end = text[start..].find(&format!("</{name}>"))?;
    Some(&text[start..start + end])
}

/// The prompt inside `<wake reason=… current-time=…>…</wake>`, the envelope of a session an agent started.
fn woken_prompt(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("<wake")?;
    if !rest.starts_with('>') && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let body = &rest[rest.find('>')? + 1..];
    Some(body.split("</wake>").next().unwrap_or(body).trim())
}

/// A saved title that is plain text, not the markup of a turn.
fn plain_title(title: &str) -> bool {
    !title.is_empty() && typed_text(title).is_some_and(|typed| typed.text == title)
}

/// A user turn as the person typed it: Claude Code's output parts dropped, commands and shell runs written
/// out. A turn of nothing but output becomes empty, and the history skips it.
fn typed_message(message: UserMessage) -> UserMessage {
    let parts = message
        .parts
        .into_iter()
        .filter_map(|part| match part {
            ContentPart::Text { text } => typed_text(&text).map(|typed| ContentPart::Text { text: typed.text }),
            other => Some(other),
        })
        .collect();
    UserMessage { parts }
}

/// The most bytes of records an import holds at once: conversation records whole, every other record by
/// the size of the link kept for it. The file itself may be larger: the records an import never reads (API
/// request copies, attachments, structured duplicates of tool results) are kept only as the links that
/// order the conversation.
const MAX_RETAINED_BYTES: u64 = 128 * 1024 * 1024;
/// The largest transcript file an import reads at all, however little of it is conversation.
const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
/// The longest single record an import reads.
const MAX_RECORD_BYTES: usize = 64 * 1024 * 1024;
/// The words that classify a transcript as too large (`classify_read_error`).
pub(super) const TOO_LARGE_TEXT: &str = "too large to import";

/// Read a Claude Code transcript line by line, keeping what `summary` and `parse` read.
fn read_records(path: &Path) -> Result<Vec<Value>> {
    read_records_within(path, MAX_RETAINED_BYTES, MAX_FILE_BYTES)
}

fn read_records_within(path: &Path, budget: u64, file_limit: u64) -> Result<Vec<Value>> {
    use std::io::BufRead;
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > file_limit {
        return Err(file_too_large(file_limit));
    }
    let mut reader = BufReader::with_capacity(1024 * 1024, file);
    let mut records = Vec::new();
    let (mut retained, mut total) = (0u64, 0u64);
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = (&mut reader).take(MAX_RECORD_BYTES as u64 + 1).read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }
        // A file still growing past the limit while it is read.
        total += read as u64;
        if total > file_limit {
            return Err(file_too_large(file_limit));
        }
        let complete = line.last() == Some(&b'\n');
        if !complete && line.len() > MAX_RECORD_BYTES {
            return Err(too_large());
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let record = match serde_json::from_slice::<Value>(&line) {
            Ok(record) => record,
            // The last line of a session Claude Code is still writing.
            Err(_) if !complete && reader.fill_buf()?.is_empty() => {
                return Err(DriverError::Protocol(format!("{STILL_WRITING} Stop the original session and try again.")));
            }
            Err(e) => {
                return Err(DriverError::Protocol(format!(
                    "Unable to read saved history: {e}. Open the session in its harness to repair it."
                )));
            }
        };
        match conversation_record(record) {
            Kept::Whole(record) => {
                retained += line.len() as u64;
                if retained > budget {
                    return Err(too_large());
                }
                records.push(record);
            }
            Kept::Link(record) => {
                // Links are small, but a file of nothing else must not grow memory without bound.
                retained += serde_json::to_vec(&record).map_or(0, |bytes| bytes.len() as u64);
                if retained > budget {
                    return Err(too_large());
                }
                records.push(record);
            }
        }
    }
    Ok(records)
}

fn too_large() -> DriverError {
    DriverError::Unsupported(format!(
        "This conversation is {TOO_LARGE_TEXT} (more than 128 MB of messages). Fork a shorter conversation in Claude Code and import that session."
    ))
}

fn file_too_large(limit: u64) -> DriverError {
    DriverError::Unsupported(format!(
        "This conversation is {TOO_LARGE_TEXT} (its file is over {} MB). Fork a shorter conversation in Claude Code and import that session.",
        limit / (1024 * 1024)
    ))
}

enum Kept {
    Whole(Value),
    /// Only the fields that link it into the conversation and describe the session.
    Link(Value),
}

/// A record `parse` reads whole (user, assistant and system records), less the structured copy of a tool
/// result Claude Code stores beside the result itself; any other record as a link.
fn conversation_record(mut record: Value) -> Kept {
    if matches!(record["type"].as_str(), Some("user" | "assistant" | "system")) {
        if let Some(object) = record.as_object_mut() {
            object.remove("toolUseResult");
        }
        return Kept::Whole(record);
    }
    const LINK_FIELDS: &[&str] = &[
        "type",
        "subtype",
        "uuid",
        "parentUuid",
        "logicalParentUuid",
        "isSidechain",
        "sessionId",
        "cwd",
        "timestamp",
        "customTitle",
        "aiTitle",
    ];
    let link = LINK_FIELDS.iter().filter_map(|key| record.get(*key).map(|value| (key.to_string(), value.clone()))).collect();
    Kept::Link(Value::Object(link))
}

#[cfg(test)]
mod markup_tests {
    use super::*;

    #[test]
    fn claude_code_output_is_hidden_and_commands_read_as_typed() {
        let typed = |text: &str| typed_text(text).map(|typed| (typed.text, typed.title));
        assert_eq!(typed("<local-command-stdout>Cleared</local-command-stdout>"), None);
        assert_eq!(typed("<local-command-caveat>Caveat: generated by a command</local-command-caveat>"), None);
        assert_eq!(typed("<task-notification><task-id>a</task-id></task-notification>"), None);
        assert_eq!(typed("<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>"), None);
        assert_eq!(typed("[Request interrupted by user for tool use]"), None);
        assert_eq!(typed("<bash-input>ls -la</bash-input>"), Some(("!ls -la".into(), String::new())));
        assert_eq!(
            typed(
                "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the auth flow</command-args>"
            ),
            Some(("/review the auth flow".into(), "the auth flow".into()))
        );
        assert_eq!(
            typed("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
            Some(("/clear".into(), String::new()))
        );
        assert_eq!(typed("<command-message>compact</command-message>"), Some(("/compact".into(), String::new())));
        assert_eq!(
            typed("<wake reason=\"schedule\" current-time=\"2026-11-20T09:00\">Check main is green\nthen report</wake>"),
            Some((
                "<wake reason=\"schedule\" current-time=\"2026-11-20T09:00\">Check main is green\nthen report</wake>".into(),
                "Check main is green\nthen report".into()
            ))
        );
        assert_eq!(typed("Fix the <b> tag in README"), Some(("Fix the <b> tag in README".into(), "Fix the <b> tag in README".into())));
        assert!(!plain_title("<command-name>/init</command-name>"));
        assert!(plain_title("Fix login redirect"));
    }

    fn write(lines: &[Value]) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        for line in lines {
            use std::io::Write;
            writeln!(file, "{line}").unwrap();
        }
        file
    }

    fn user(uuid: &str, parent: Option<&str>, content: Value) -> Value {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"sessionId":"s1","cwd":"/work","timestamp":"2026-11-20T09:00:00Z",
               "message":{"role":"user","content":content}})
    }

    fn assistant(uuid: &str, parent: &str, text: &str) -> Value {
        json!({"type":"assistant","uuid":uuid,"parentUuid":parent,"sessionId":"s1","timestamp":"2026-11-20T09:00:01Z",
               "message":{"role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":text}]}})
    }

    /// Recorded shapes of Claude Code 2.1.327: `/clear` and its output, a `!` run, then a prompt.
    #[test]
    fn imported_sessions_show_what_the_user_typed_and_are_titled_after_a_prompt() {
        let records = vec![
            user(
                "u1",
                None,
                json!("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
            ),
            user("u2", Some("u1"), json!("<local-command-stdout></local-command-stdout>")),
            user("u3", Some("u2"), json!("<bash-input>git status</bash-input>")),
            user("u4", Some("u3"), json!("<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>")),
            user("u5", Some("u4"), json!([{"type":"text","text":"Fix the flaky login test"}])),
            assistant("a1", "u5", "Fixed."),
            json!({"type":"ai-title","aiTitle":"<command-name>/clear</command-name>","sessionId":"s1"}),
        ];
        let file = write(&records);
        let parsed = read_records(file.path()).unwrap();
        let session = summary(file.path(), &parsed).unwrap();
        assert_eq!(session.title, "Fix the flaky login test");
        let history = parse(session, parsed);
        let prompts: Vec<_> = history
            .events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::TurnStarted { message, .. } => Some(message.plain_text()),
                _ => None,
            })
            .collect();
        assert_eq!(prompts, ["/clear", "!git status", "Fix the flaky login test"]);

        // A session of nothing but a bare command is titled with it.
        let file = write(&[user("u1", None, json!("<command-name>/review</command-name>\n<command-args></command-args>"))]);
        assert_eq!(summary(file.path(), &read_records(file.path()).unwrap()).unwrap().title, "/review");
    }

    /// The records an import never reads keep only their links, so they don't count against the budget:
    /// here they are ten times it, and the conversation through them still follows the chain.
    #[test]
    fn long_sessions_import_and_keep_the_conversation_chain() {
        use std::io::Write;
        const BUDGET: u64 = 256 * 1024;
        let mut file = tempfile::NamedTempFile::new().unwrap();
        writeln!(file, "{}", user("u1", None, json!("First prompt"))).unwrap();
        let blob = "x".repeat(64 * 1024);
        let mut parent = "u1".to_string();
        for n in 0..20 {
            // An attachment in the chain and an API request copy outside it.
            let id = format!("att{n}");
            writeln!(file, "{}", json!({"type":"attachment","uuid":id,"parentUuid":parent,"attachment":{"content":blob}})).unwrap();
            writeln!(file, "{}", json!({"type":"api-request-blob","blob":blob})).unwrap();
            parent = id;
        }
        let mut result = user("t1", Some(&parent), json!([{"type":"tool_result","tool_use_id":"call","content":"done"}]));
        result["toolUseResult"] = json!({"stdout": "z".repeat(1024)});
        writeln!(file, "{result}").unwrap();
        writeln!(file, "{}", assistant("a1", "t1", "Last answer")).unwrap();
        file.flush().unwrap();
        assert!(file.as_file().metadata().unwrap().len() > 10 * BUDGET);

        let records = read_records_within(file.path(), BUDGET, MAX_FILE_BYTES).unwrap();
        assert!(
            records
                .iter()
                .all(|record| record.get("attachment").is_none() && record.get("blob").is_none() && record.get("toolUseResult").is_none())
        );
        let history = parse(summary(file.path(), &records).unwrap(), records);
        let text = serde_json::to_string(&history.events).unwrap();
        assert!(text.contains("First prompt") && text.contains("Last answer"), "the chain reaches the first prompt");
    }

    #[test]
    fn conversations_past_the_budget_and_half_written_lines_are_refused_with_their_reason() {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new().unwrap();
        let text = "y".repeat(64 * 1024);
        for n in 0..5 {
            writeln!(file, "{}", user(&format!("u{n}"), None, json!(text))).unwrap();
        }
        file.flush().unwrap();
        let error = read_records_within(file.path(), 256 * 1024, MAX_FILE_BYTES).unwrap_err();
        assert_eq!(classify_read_error(&error), ReadFailure::TooLarge, "{error}");

        let mut file = tempfile::NamedTempFile::new().unwrap();
        write!(file, "{}\n{{\"type\":\"user\",\"mess", user("u1", None, json!("hi"))).unwrap();
        file.flush().unwrap();
        assert_eq!(classify_read_error(&read_records(file.path()).unwrap_err()), ReadFailure::InUse);
    }

    /// Link records are cheap, not free: a file of nothing but them still stops at the budget, and a file
    /// past the size limit is refused before a byte of it is read.
    #[test]
    fn a_file_of_tiny_link_records_or_a_huge_file_is_refused() {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new().unwrap();
        writeln!(file, "{}", user("u1", None, json!("First prompt"))).unwrap();
        for n in 0..5_000 {
            writeln!(file, "{}", json!({"type":"progress","uuid":format!("p{n}"),"parentUuid":"u1","data":{}})).unwrap();
        }
        file.flush().unwrap();
        let error = read_records_within(file.path(), 64 * 1024, MAX_FILE_BYTES).unwrap_err();
        assert_eq!(classify_read_error(&error), ReadFailure::TooLarge, "{error}");

        // A sparse file: its size is past the limit, its blocks are not on disk.
        let huge = tempfile::NamedTempFile::new().unwrap();
        huge.as_file().set_len(MAX_FILE_BYTES + 1).unwrap();
        let error = read_records(huge.path()).unwrap_err();
        assert_eq!(classify_read_error(&error), ReadFailure::TooLarge, "{error}");
        assert!(error.to_string().contains("over 1024 MB"), "{error}");
    }

    /// Listing reads a transcript's start and end only, so a session larger than the 64 MB other harnesses
    /// import (here 100 MB) is listed with its title, the same session `read_records` imports.
    #[test]
    fn a_session_past_64_mb_is_listed() {
        use std::io::{Seek, SeekFrom, Write};
        let mut file = tempfile::Builder::new().suffix(".jsonl").tempfile().unwrap();
        writeln!(file, "{}", user("u1", None, json!("Plan the parser rewrite"))).unwrap();
        // The middle is a hole; only the start and the end hold records.
        file.as_file_mut().seek(SeekFrom::Start(100 * 1024 * 1024)).unwrap();
        writeln!(file).unwrap();
        writeln!(file, "{}", assistant("a1", "u1", "Here is the plan")).unwrap();
        file.flush().unwrap();
        assert!(file.as_file().metadata().unwrap().len() > 64 * 1024 * 1024);
        let records = super::super::metadata_lines(file.path()).unwrap();
        let listed = summary(file.path(), &records).expect("the session is listed");
        assert_eq!(listed.title, "Plan the parser rewrite");
    }
}

#[cfg(test)]
mod transcript_tests {
    use super::*;

    const ID: &str = "0b4f6a1e-9c51-4b4e-8f1e-2a7d3c9e5b10";

    #[test]
    fn a_transcript_in_any_project_folder_is_present() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("-home-me-other")).unwrap();
        std::fs::create_dir_all(root.path().join("-home-me-app")).unwrap();
        std::fs::write(root.path().join("-home-me-app").join(format!("{ID}.jsonl")), "").unwrap();
        assert_eq!(transcript_in(root.path(), ID), NativeTranscript::Present);
    }

    #[test]
    fn a_transcript_in_no_project_folder_is_missing() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("-home-me-app")).unwrap();
        std::fs::write(root.path().join("-home-me-app").join("another-session.jsonl"), "").unwrap();
        // A file named like the session but outside a project folder is not where Claude Code looks.
        std::fs::write(root.path().join(format!("{ID}.jsonl")), "").unwrap();
        assert_eq!(transcript_in(root.path(), ID), NativeTranscript::Missing);
        assert_eq!(transcript_in(&root.path().join("no-projects-yet"), ID), NativeTranscript::Missing);
    }

    #[test]
    fn ids_that_could_leave_the_folder_are_not_checked() {
        let root = tempfile::tempdir().unwrap();
        for id in ["", "../escape", "a/b", "a\\b", ".hidden"] {
            assert_eq!(transcript_in(root.path(), id), NativeTranscript::Unknown, "{id:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_project_folder_is_followed() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::fs::write(elsewhere.path().join(format!("{ID}.jsonl")), "").unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), root.path().join("-home-me-linked")).unwrap();
        assert_eq!(transcript_in(root.path(), ID), NativeTranscript::Present);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_projects_folder_leaves_the_answer_open() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().join("projects");
        std::fs::create_dir_all(projects.join("-home-me-app")).unwrap();
        std::fs::set_permissions(&projects, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root reads any folder, so the permission alone proves nothing there.
        let readable = std::fs::read_dir(&projects).is_ok();
        let answer = transcript_in(&projects, ID);
        std::fs::set_permissions(&projects, std::fs::Permissions::from_mode(0o755)).unwrap();
        if !readable {
            assert_eq!(answer, NativeTranscript::Unknown);
        }
    }

    #[tokio::test]
    async fn the_account_config_dir_decides_where_to_look() {
        let config = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(config.path().join("projects").join("-home-me-app")).unwrap();
        std::fs::write(config.path().join("projects").join("-home-me-app").join(format!("{ID}.jsonl")), "").unwrap();
        let context = ProbeContext {
            env: [("CLAUDE_CONFIG_DIR".to_string(), config.path().to_string_lossy().into_owned())].into(),
            ..ProbeContext::default()
        };
        assert_eq!(super::super::native_transcript(ProviderKind::ClaudeCode, &context, ID).await, NativeTranscript::Present);
        assert_eq!(super::super::native_transcript(ProviderKind::ClaudeCode, &context, "gone-session").await, NativeTranscript::Missing);
        assert_eq!(super::super::native_transcript(ProviderKind::Codex, &context, ID).await, NativeTranscript::Unknown);
    }
}
