//! Muse's items in the shapes every Koko client already reads: tool names and arguments, shell results,
//! todos, questions and approval choices. Nothing here talks to a process.
//!
//! Seen from a real `muse` 1.5.5 (`muse serve`, and the tool schemas in its model request):
//! - `write_file {path, content}`; `edit_file {path, find, replace}` or `{path, edits: [{find, replace}]}`.
//! - The shell tool is `bash`, and `powershell` on Windows: `{command, description, ...}`. Its result is a
//!   JSON envelope (`output`, `exit_code`, `execution_state`) or plain text.
//! - Koko's tools are `mcp__koko__<tool>`, the spelling Claude Code uses.

use koko_protocol::{ContentPart, UserMessage, pull_request_reference_text, thread_reference_text};
use serde_json::{Map, Value, json};

/// Tools whose row would repeat something Koko shows better: the plan, and the question card.
pub(super) const HIDDEN_TOOLS: [&str; 2] = ["write_todos", "request_user_input"];
/// Tools that launch agents. Their rows are the launch cards that the agents' own tasks link to.
pub(super) const LAUNCH_TOOLS: [&str; 2] = ["subagent_spawn", "workflow"];

pub(super) fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
}

/// The first line of an agent's task, short enough to name it.
pub(super) fn headline(task: &str) -> Option<String> {
    let line = task.lines().map(str::trim).find(|line| !line.is_empty())?;
    if line.chars().count() <= HEADLINE_CHARS {
        return Some(line.to_owned());
    }
    let cut: String = line.chars().take(HEADLINE_CHARS).collect();
    Some(format!("{}…", cut.rsplit_once(' ').map_or(cut.as_str(), |(words, _)| words)))
}
const HEADLINE_CHARS: usize = 80;

pub(super) fn is_shell(tool: &str) -> bool {
    matches!(tool, "bash" | "powershell")
}

/// The arguments of a tool call. They arrive as model-written JSON text, so they may not parse.
pub(super) fn arguments(raw: Option<&str>) -> Value {
    match raw {
        Some(raw) => serde_json::from_str(raw).unwrap_or_else(|_| json!({ "arguments": raw })),
        None => json!({}),
    }
}

fn renamed(args: &Value, pairs: &[(&str, &str)]) -> Value {
    let mut out = args.as_object().cloned().unwrap_or_default();
    for (from, to) in pairs {
        if let Some(value) = out.remove(*from) {
            out.insert((*to).to_owned(), value);
        }
    }
    Value::Object(out)
}

/// The name and input Koko records for a Muse tool call.
pub(super) fn tool_call(tool: &str, args: Value) -> (String, Value) {
    const EDIT: [(&str, &str); 3] = [("path", "file_path"), ("find", "old_string"), ("replace", "new_string")];
    match tool {
        "bash" | "powershell" => ("Bash".into(), args),
        "write_file" => ("Write".into(), renamed(&args, &EDIT[..1])),
        "edit_file" => {
            let mut input = renamed(&args, &EDIT);
            let Some(edits) = args["edits"].as_array().filter(|edits| !edits.is_empty()) else { return ("Edit".into(), input) };
            input["edits"] = edits.iter().map(|edit| renamed(edit, &EDIT[1..])).collect();
            ("MultiEdit".into(), input)
        }
        "read_file" => ("Read".into(), renamed(&args, &EDIT[..1])),
        "search" => {
            let mut input = args;
            if input.get("path").is_none()
                && let Some([path]) = input["paths"].as_array().map(Vec::as_slice)
            {
                let path = path.clone();
                input["path"] = path;
            }
            ("Grep".into(), input)
        }
        "web_fetch" => ("WebFetch".into(), args),
        "web_search" => ("WebSearch".into(), args),
        "subagent_spawn" => {
            let named = text(&args["task_name"]).or_else(|| headline(args["objective"].as_str()?));
            let description = named.or_else(|| text(&args["role"])).unwrap_or_else(|| "Agent".into());
            ("Agent".into(), json!({ "description": description, "prompt": args["objective"], "subagent_type": args["subagent_type"] }))
        }
        "workflow" => {
            let description = text(&args["title"]).or_else(|| text(&args["name"])).unwrap_or_else(|| "Workflow".into());
            let prompt = text(&args["description"]).or_else(|| text(&args["script"])).unwrap_or_default();
            ("Agent".into(), json!({ "description": description, "prompt": prompt, "subagent_type": "workflow" }))
        }
        _ => (tool.to_owned(), args),
    }
}

/// A shell tool's JSON envelope, when its output is one.
pub(super) fn shell_envelope(item: &Value) -> Option<Map<String, Value>> {
    let raw = item["visibleOutput"].as_str()?.trim_start();
    if !raw.starts_with('{') {
        return None;
    }
    match serde_json::from_str(raw) {
        Ok(Value::Object(envelope)) if envelope.contains_key("chunk_id") || envelope.contains_key("terminal_status") => Some(envelope),
        _ => None,
    }
}

/// Whether a still running command moved to the background.
pub(super) fn runs_in_background(item: &Value) -> bool {
    item["background"] == true
        || shell_envelope(item).is_some_and(|envelope| envelope.get("execution_state") == Some(&json!("background_running")))
}

pub(super) fn is_error(item: &Value) -> bool {
    let failed_exit = |envelope: Map<String, Value>| envelope.get("exit_code").and_then(Value::as_i64).is_some_and(|code| code != 0);
    item["status"] != "completed" || shell_envelope(item).is_some_and(failed_exit)
}

/// What a finished tool call returned.
pub(super) fn tool_output(shell: bool, item: &Value) -> Value {
    let shown = item["visibleOutput"].as_str().map(str::to_owned).or_else(|| text(&item["failureReason"])).unwrap_or_default();
    if !shell {
        return json!(shown);
    }
    let envelope = shell_envelope(item).unwrap_or_default();
    let content = envelope.get("output").cloned().unwrap_or_else(|| json!(shown));
    let mut out = json!({ "content": content, "status": item["status"] });
    if let Some(code) = envelope.get("exit_code").or_else(|| item.get("exitCode")).filter(|code| !code.is_null()) {
        out["exit_code"] = code.clone();
    }
    if let Some(duration) = item.get("durationMs").filter(|duration| !duration.is_null()) {
        out["duration_ms"] = duration.clone();
    }
    out
}

/// Muse's todo list as a `TodoWrite` input, which every client shows as the plan.
pub(super) fn todos(params: &Value) -> Value {
    let todos: Vec<Value> = params["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["status"] != "cancelled")
        .filter_map(|item| {
            let content = text(&item["text"])?;
            let status = match item["status"].as_str() {
                Some("completed") => "completed",
                Some("inProgress") => "in_progress",
                _ => "pending",
            };
            let active = text(&item["activeForm"]).unwrap_or_else(|| content.clone());
            Some(json!({ "content": content, "status": status, "activeForm": active }))
        })
        .collect();
    json!({ "todos": todos })
}

/// Muse's questions as the `AskUserQuestion` card.
pub(super) fn question_card(questions: &[Value]) -> Value {
    let card: Vec<Value> = questions
        .iter()
        .filter_map(|question| {
            let options: Vec<Value> = question["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    let mut out = json!({ "label": text(&option["label"])? });
                    if let Some(description) = text(&option["description"]) {
                        out["description"] = json!(description);
                    }
                    Some(out)
                })
                .collect();
            Some(json!({
                "question": text(&question["question"])?,
                "header": question["header"],
                "options": options,
                "multiSelect": question["selection"]["mode"] == "multiple",
            }))
        })
        .collect();
    json!({ "questions": card })
}

/// The longest free text Muse takes in one answer.
const MAX_FREE_TEXT: usize = 500;

/// The card's answers (`{answers: {question: label | [labels]}}`) in Muse's shape, one per answered question.
/// Text that is no option's label goes as free text, or as a note beside the options picked.
pub(super) fn answers(questions: &[Value], response: &Value) -> Vec<Value> {
    questions
        .iter()
        .filter_map(|question| {
            let id = question["id"].as_str()?;
            let given = match response["answers"].get(text(&question["question"])?)? {
                Value::Array(values) => values.iter().filter_map(text).collect(),
                value => text(value).into_iter().collect::<Vec<_>>(),
            };
            let labels: Vec<String> =
                question["options"].as_array().into_iter().flatten().filter_map(|option| text(&option["label"])).collect();
            let (picked, custom): (Vec<String>, Vec<String>) = given.into_iter().partition(|value| labels.contains(value));
            let custom: String = custom.join("\n").chars().take(MAX_FREE_TEXT).collect();
            if picked.is_empty() && custom.is_empty() {
                return None;
            }
            let mut answer = json!({ "questionId": id });
            if !custom.is_empty() {
                answer[if picked.is_empty() { "freeText" } else { "note" }] = json!(custom);
            }
            if question["selection"]["mode"] == "multiple" && !picked.is_empty() {
                answer["selectedLabels"] = json!(picked);
            } else if let Some(label) = picked.first() {
                answer["selectedLabel"] = json!(label);
            }
            Some(answer)
        })
        .collect()
}

/// Which of the choices Muse offered a decision is. Muse mints the choices, so only an offered one is ever sent.
/// Its lasting choices write a rule for the whole workspace, wider than the request shown, so none is ever picked.
pub(super) fn choice(choices: &[Value], allow: bool) -> Option<&Value> {
    let pick = |decision: &str| choices.iter().find(|choice| choice["decision"] == decision);
    if allow {
        return choices.iter().find(|choice| choice["decision"] == "approved" && choice["scope"] == "once");
    }
    // A shell approval offers `abort` ("Reject") and no `denied`.
    pick("denied").or_else(|| pick("abort"))
}

/// What an approval asks for, exactly: the same request again has the same key.
pub(super) fn request_key(params: &Value) -> String {
    let subject = &params["subject"];
    let asked: Vec<&Value> =
        ["kind", "command", "path", "access", "host", "protocol", "workspaceRoot"].into_iter().map(|field| &subject[field]).collect();
    json!([params["toolName"], params["rawArgs"], asked]).to_string()
}

/// A message as Muse's input parts. `/name args` and `$name` run a skill Muse listed; anything else is text.
pub(super) fn input_parts(message: &UserMessage, skills: &[String]) -> Vec<Value> {
    fn flush(prose: &mut String, parts: &mut Vec<Value>) {
        let prose = std::mem::take(prose);
        if !prose.trim().is_empty() {
            parts.push(json!({ "type": "text", "text": prose }));
        }
    }
    let mut parts = Vec::new();
    let mut prose = String::new();
    let command_at = command_part(message);
    let mut typed = None;
    for (at, part) in message.parts.iter().enumerate() {
        if command_at == Some(at) {
            flush(&mut prose, &mut parts);
            typed = Some(parts.len());
        }
        match part {
            ContentPart::Text { text } => prose.push_str(text),
            ContentPart::FileMention { path } => prose.push_str(&format!("@{path}")),
            ContentPart::ThreadReference { thread_id, title, agent, folder, .. } => {
                prose.push_str(&thread_reference_text(*thread_id, title, agent.as_deref(), folder.as_deref()));
            }
            ContentPart::PullRequestReference { owner, repo, number, url, title, .. } => {
                prose.push_str(&pull_request_reference_text(owner, repo, *number, url, title));
            }
            ContentPart::Skill { name, .. } if skills.contains(name) => {
                flush(&mut prose, &mut parts);
                parts.push(json!({ "type": "skill", "selector": name }));
            }
            ContentPart::Skill { name, .. } => prose.push_str(&format!("${name}")),
            ContentPart::Mention { name, .. } => prose.push_str(&format!("@{name}")),
            ContentPart::Image { media_type, data } => {
                flush(&mut prose, &mut parts);
                parts.push(json!({ "type": "image", "base64Data": data, "mediaType": media_type }));
            }
            ContentPart::Attachment { name, .. } => prose.push_str(&format!("[attached file: {name}]")),
            ContentPart::Audio { name, .. } => prose.push_str(&format!("[attached audio: {}]", name.as_deref().unwrap_or("recording"))),
            ContentPart::Media { .. } => prose.push_str("[image]"),
            ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. } => {
                if let Some(flat) = part.orchestration_text() {
                    prose.push_str(&flat);
                }
            }
        }
    }
    flush(&mut prose, &mut parts);
    if let Some(typed) = typed.and_then(|at: usize| parts.get_mut(at))
        && let Some((name, arguments)) = typed["text"].as_str().and_then(split_command)
        && skills.iter().any(|skill| skill == name)
    {
        let mut skill = json!({ "type": "skill", "selector": name });
        if !arguments.is_empty() {
            skill["arguments"] = json!(arguments);
        }
        *typed = skill;
    }
    parts
}

/// The part that starts with a slash command. Only text parts can come before it: Koko puts what a mode or an
/// earlier session adds ahead of what the person typed, each in a part of its own.
pub(super) fn command_part(message: &UserMessage) -> Option<usize> {
    let texts = message.parts.iter().map_while(|part| if let ContentPart::Text { text } = part { Some(text) } else { None });
    texts.enumerate().find(|(_, text)| text.trim_start().starts_with('/')).map(|(at, _)| at)
}

/// How the texts start that Koko puts ahead of a message for that turn only: its mode, the chat's goal, how late a
/// scheduled run is, and what `@Computer` asks for.
const ONE_TURN: [&str; 4] = ["[Koko interaction mode:", "[Koko thread goal]", "Timing note: this scheduled run", "[@Computer]"];

/// Whether a part Koko put ahead of a message says nothing about later ones.
pub(super) fn of_one_turn(part: &ContentPart) -> bool {
    matches!(part, ContentPart::Text { text } if ONE_TURN.iter().any(|start| text.starts_with(start)))
}

/// The name and the rest of a message that starts with a slash command.
pub(super) fn split_command(text: &str) -> Option<(&str, &str)> {
    let rest = text.trim().strip_prefix('/')?;
    let (name, arguments) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    Some((name, arguments.trim()))
}
