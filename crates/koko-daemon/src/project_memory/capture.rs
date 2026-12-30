//! A finished turn's events as the steps the memory rules read. What a harness calls its shell or its
//! edit tool does not matter here: a call that names a command is a command, and
//! `koko_drivers::edit_paths` says which files a call wrote, for every harness.

use std::collections::HashMap;
use std::path::Path;

use koko_drivers::edit_paths::{edited_paths, edited_paths_from_completion, normalize_edit_path};
use koko_protocol::{ContentPart, EventPayload, PROJECT_MEMORY_TOOL, ThreadEvent, ToolCall, UserMessage};
use serde_json::Value;

use super::wasm::Step;

/// Tool calls read per turn, the newest. A turn with more is cut at its start.
const CALLS_MAX: usize = 250;
const PROMPT_MAX_BYTES: usize = 16 * 1024;
const COMMAND_MAX_BYTES: usize = 4 * 1024;
/// The end of an output is where a command says what broke.
const OUTPUT_MAX_BYTES: usize = 8 * 1024;
/// How the memory rules know the agent saved a decision itself, so they do not store it a second time.
const SAVED_ITSELF: &str = "koko_project_memory_save";

/// What happened in a turn, in order. `from_user` is false for a chat another agent drives: its
/// prompts are left out. `completed` is false for one that was stopped or failed: it has
/// no final answer.
pub(super) fn steps(events: &[ThreadEvent], from_user: bool, completed: bool, root: &Path) -> Vec<Step> {
    let mut steps = Vec::new();
    let mut started: HashMap<&str, &ToolCall> = HashMap::new();
    let mut calls = events.iter().filter(|event| matches!(event.payload, EventPayload::ToolCallCompleted { .. })).count();
    let mut answer = None;
    for event in events {
        match &event.payload {
            EventPayload::TurnStarted { message, .. } | EventPayload::MessageSteered { message, .. }
                if from_user && sent_by_user(message) =>
            {
                let text = message_text(message);
                if !text.trim().is_empty() {
                    steps.push(step("prompt", head(&text, PROMPT_MAX_BYTES).to_owned()));
                }
            }
            EventPayload::AssistantMessageCompleted { origin, text, .. } if origin.is_root() && !text.trim().is_empty() => {
                answer = Some(text);
            }
            EventPayload::ToolCallStarted { call, .. } => {
                started.insert(&call.id, call);
            }
            EventPayload::ToolCallCompleted { tool_call_id, output, is_error, result_unknown, .. } => {
                calls -= 1;
                if let Some(call) = started.remove(tool_call_id.as_str())
                    && !result_unknown
                    && calls < CALLS_MAX
                {
                    push_call(&mut steps, call, output, *is_error, root);
                }
            }
            _ => {}
        }
    }
    if completed && let Some(answer) = answer {
        steps.push(step("answer", head(answer, PROMPT_MAX_BYTES).to_owned()));
    }
    steps
}

fn step(kind: &'static str, text: String) -> Step {
    Step { kind, text, output: String::new(), failed: false }
}

/// The user typed it: not a message from another thread, a batch of agent results or a row Koko wrote.
fn sent_by_user(message: &UserMessage) -> bool {
    !matches!(
        message.parts.first(),
        Some(ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. })
    )
}

/// What the user typed, with the files they named. Pictures, quoted replies and attachments are not their words.
fn message_text(message: &UserMessage) -> String {
    let mut text = String::new();
    for part in &message.parts {
        match part {
            ContentPart::Text { text: typed } => text.push_str(typed),
            ContentPart::FileMention { path } => {
                text.push('@');
                text.push_str(path);
            }
            _ => {}
        }
    }
    text
}

fn push_call(steps: &mut Vec<Step>, call: &ToolCall, output: &Value, is_error: bool, root: &Path) {
    if call.name.ends_with(PROJECT_MEMORY_TOOL) {
        if !is_error && action(&call.input) == Some("save") {
            steps.push(step("tool", SAVED_ITSELF.to_owned()));
        }
        return;
    }
    let mut paths = edited_paths(call);
    paths.extend(edited_paths_from_completion(&call.name, output));
    if !paths.is_empty() {
        if !is_error {
            // A file outside the project says nothing about it, and its path is nobody else's business.
            let inside = paths.iter().filter_map(|path| normalize_edit_path(root, path));
            steps.extend(inside.map(|path| step("file-change", path)));
        }
        return;
    }
    let Some(command) = command(&call.input) else { return };
    // A call that never ran, or one still running, neither failed nor passed.
    if declined(output) || call.input.get("run_in_background").and_then(Value::as_bool) == Some(true) {
        return;
    }
    let text = koko_store::output_text(output);
    let exit_code = output.get("exit_code").and_then(Value::as_i64);
    steps.push(Step {
        kind: "command",
        text: head(&command, COMMAND_MAX_BYTES).to_owned(),
        output: tail(&text, OUTPUT_MAX_BYTES).to_owned(),
        failed: is_error || exit_code.is_some_and(|code| code != 0),
    });
}

/// `action` as sent, or inside the `arguments` some harnesses wrap an MCP call in.
fn action(input: &Value) -> Option<&str> {
    input.get("action").or_else(|| input.get("arguments")?.get("action")).and_then(Value::as_str)
}

fn declined(output: &Value) -> bool {
    output.get("status").and_then(Value::as_str) == Some("declined")
        || koko_store::output_text(output).trim_start().starts_with("The user doesn't want to proceed with this tool use")
}

/// The shell command a call ran, without the `bash -lc` some harnesses wrap every command in.
fn command(input: &Value) -> Option<String> {
    let value = ["command", "cmd", "script"].iter().find_map(|key| input.get(key))?;
    let words: Vec<&str> = match value {
        Value::String(script) => return Some(unwrap_shell(script)).filter(|script| !script.trim().is_empty()),
        Value::Array(words) => words.iter().filter_map(Value::as_str).collect(),
        _ => return None,
    };
    match words.as_slice() {
        [] => None,
        [shell, flag, script] if is_shell(shell) && runs_script(flag) => Some((*script).to_owned()),
        words => Some(words.join(" ")),
    }
}

fn is_shell(word: &str) -> bool {
    matches!(word.rsplit('/').next(), Some("bash" | "sh" | "zsh" | "dash" | "ksh"))
}

fn runs_script(flag: &str) -> bool {
    flag.starts_with('-') && !flag.starts_with("--") && flag.contains('c')
}

/// `/bin/bash -lc 'cd app && npm test'` runs `cd app && npm test`. Anything after the quoted script,
/// or a quote this can't read, leaves the command as it is.
fn unwrap_shell(script: &str) -> String {
    let whole = script.trim();
    let inner = (|| {
        let (shell, rest) = whole.split_once(' ')?;
        let (flag, rest) = rest.trim_start().split_once(' ')?;
        if !is_shell(shell) || !runs_script(flag) {
            return None;
        }
        let rest = rest.trim();
        if let Some(quoted) = rest.strip_prefix('\'').and_then(|rest| rest.strip_suffix('\'')) {
            let text = quoted.replace(r"'\''", "\u{0}").replace(r#"'"'"'"#, "\u{0}");
            return (!text.contains('\'')).then(|| text.replace('\u{0}', "'"));
        }
        if let Some(quoted) = rest.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')) {
            let text = quoted.replace("\\\"", "\u{0}");
            return (!text.contains('"')).then(|| text.replace('\u{0}', "\""));
        }
        (!rest.contains(char::is_whitespace)).then(|| rest.to_owned())
    })();
    inner.unwrap_or_else(|| script.to_owned())
}

/// The first `max` bytes, cut at a character.
fn head(text: &str, max: usize) -> &str {
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The last `max` bytes, cut at a character.
fn tail(text: &str, max: usize) -> &str {
    let mut start = text.len().saturating_sub(max);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_command_is_read_out_of_its_shell() {
        for (input, expected) in [
            (json!({"command": "npm test"}), "npm test"),
            (json!({"command": "/bin/bash -lc 'cd app && npm test'"}), "cd app && npm test"),
            (json!({"command": r#"bash -lc "echo \"hi\"""#}), r#"echo "hi""#),
            (json!({"command": r"zsh -lc 'echo '\''hi'\'''"}), "echo 'hi'"),
            (json!({"command": "bash -lc true"}), "true"),
            (json!({"command": ["bash", "-lc", "cargo test"]}), "cargo test"),
            (json!({"cmd": ["cargo", "test"]}), "cargo test"),
            // Not one quoted script: left alone.
            (json!({"command": "bash -c 'a' && b 'c'"}), "bash -c 'a' && b 'c'"),
            (json!({"command": "bash build.sh -c x"}), "bash build.sh -c x"),
        ] {
            assert_eq!(command(&input).as_deref(), Some(expected), "{input}");
        }
        assert_eq!(command(&json!({"command": []})), None);
        assert_eq!(command(&json!({"path": "a"})), None);
    }

    #[test]
    fn a_cut_never_splits_a_character() {
        assert_eq!(head("aé", 2), "a");
        assert_eq!(tail("éa", 2), "a");
        assert_eq!(tail("short", 100), "short");
    }
}
