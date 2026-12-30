//! One question model for every harness.
//!
//! Each harness asks in its own shape (Claude's `AskUserQuestion`, Codex's
//! `request_user_input`, OpenCode forms, Cursor's `cursor/ask_question`, Pi's
//! `select`/`input`/`editor` dialogs, and Koko's own `koko_ask_user`, which
//! uses Claude's shape). [`user_input_questions`] reads all of them into
//! [`UserInputQuestion`]s, carried on [`ApprovalRequest::questions`] next to the
//! harness's own `input`, which stays for older clients.
//!
//! The way back is [`encode_answers`]: a client (or a delegating agent) answers
//! with [`UserInputAnswer`]s under [`NORMALIZED_ANSWERS_KEY`], and the daemon
//! turns them into the response the harness expects, attachments included.
//!
//! MCP elicitation stays a form: its fields can be secrets, and Codex sends
//! connector consent through it, which is an approval. A standard ACP form
//! elicitation (`elicitation/create`) reads into questions instead, so it
//! reaches the same question card as every other agent's question.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{ApprovalRequest, AssetId, PERMISSION_REQUEST_TOOL, ThreadId};

/// `tool_name` of a question Cursor asks through `cursor/ask_question`.
/// `input` is Cursor's own `{title, questions: [{id, prompt, options: [{id, label}], allowMultiple}]}`;
/// the answer is `{answers: [{questionId, selectedOptionIds}]}`. Cursor takes option ids only.
pub const CURSOR_QUESTION_TOOL: &str = "cursor_ask_question";
/// `tool_name` of a standard ACP form elicitation. `input` is the agent's own
/// `{mode: "form", message, requestedSchema, sessionId?, toolCallId?}`; the
/// answer is `{action: "accept", content: {...}}` with each field's native
/// type, or a decline when the user does not answer.
pub const ACP_ELICITATION_TOOL: &str = "acp_elicitation";
/// The key of a normalized answer in `ApprovalDecision::Submit { response }`:
/// `{"koko_answers": [UserInputAnswer, ...]}`. The daemon replaces it with the harness's own response.
pub const NORMALIZED_ANSWERS_KEY: &str = "koko_answers";
/// Longest option preview Koko keeps, in bytes.
pub const MAX_OPTION_PREVIEW_BYTES: usize = 8 * 1024;
/// Most attachments on one answer.
pub const MAX_ANSWER_ATTACHMENTS: usize = 6;

/// One question of a request, whatever harness asked it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UserInputQuestion {
    /// The key the answer goes under: the question text for Claude, the harness's id otherwise.
    pub id: String,
    /// A very short label, e.g. "Layout".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    /// The question. Markdown.
    pub question: String,
    #[serde(default)]
    pub options: Vec<UserInputOption>,
    #[serde(default)]
    pub multi_select: bool,
    /// The user may write their own answer.
    #[serde(default)]
    pub allow_custom: bool,
    /// The answer is hidden in the transcript (Codex `isSecret`).
    #[serde(default)]
    pub secret: bool,
    /// The harness can take files and images with the answer (as paths in the text).
    #[serde(default)]
    pub attachments: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UserInputOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Text or code to show while the option is focused (Claude's `preview`). Markdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// The harness's own id for the option, when it answers with ids (Cursor).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// The answer to one question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UserInputAnswer {
    /// [`UserInputQuestion::id`].
    pub id: String,
    /// Option labels, or the user's own text. A single choice that accepts a written
    /// answer may carry `[option, note]`.
    #[serde(default)]
    pub answers: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<UserInputAttachment>,
}

/// A file or picture sent with an answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UserInputAttachment {
    /// `image`, `file` or `window` (a window capture).
    pub kind: String,
    pub name: String,
    /// An uploaded image or capture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<AssetId>,
    /// An absolute path, for a file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Whether a waiting request asks the user to answer or to approve.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PendingRequestKind {
    Approval,
    Question,
}

/// Who answered a request when it was not the user: a delegating agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RequestAnswerer {
    pub thread_id: ThreadId,
    pub title: String,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
}

fn bounded_preview(value: &Value) -> Option<String> {
    let preview = value.get("preview").and_then(Value::as_str).filter(|preview| !preview.trim().is_empty())?;
    if preview.len() <= MAX_OPTION_PREVIEW_BYTES {
        return Some(preview.to_owned());
    }
    let mut end = MAX_OPTION_PREVIEW_BYTES;
    while !preview.is_char_boundary(end) {
        end -= 1;
    }
    Some(format!("{}…", &preview[..end]))
}

fn options(value: Option<&Value>) -> Vec<UserInputOption> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|option| match option {
            Value::String(label) => Some(UserInputOption { label: label.clone(), description: None, preview: None, value: None }),
            Value::Object(_) => Some(UserInputOption {
                label: text(option, "label")?,
                description: text(option, "description"),
                preview: bounded_preview(option),
                value: text(option, "id"),
            }),
            _ => None,
        })
        .collect()
}

/// One primitive field of a standard form elicitation, read for the question
/// card. A companion free-text field (`<key>_custom`, `<key>_other`, and the
/// `_text` spellings) folds into its choice field instead of asking twice;
/// an explicit other choice among the options is the sentinel the custom
/// text encodes through, so it is not shown as an option of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FormKind {
    Text,
    Number,
    Integer,
    Boolean,
    Single,
    Multi,
}

#[derive(Debug, Clone)]
struct FormOption {
    label: String,
    description: Option<String>,
    value: Value,
}

#[derive(Debug, Clone)]
struct FormField {
    key: String,
    spec: Value,
    required: bool,
    kind: FormKind,
    options: Vec<FormOption>,
    companion: Option<String>,
    sentinel: Option<FormOption>,
}

fn form_label(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(flag) => {
            if *flag {
                "Yes".into()
            } else {
                "No".into()
            }
        }
        other => other.to_string(),
    }
}

/// The choices a field schema names: a plain `enum` (with `enumNames`), or
/// titled `oneOf`/`anyOf` entries whose `const` is the value sent back.
fn form_options(spec: &Value) -> Vec<FormOption> {
    let mut options = Vec::new();
    if let Some(values) = spec.get("enum").and_then(Value::as_array) {
        let names = spec.get("enumNames").and_then(Value::as_array);
        for (index, value) in values.iter().enumerate() {
            if value.is_object() || value.is_array() || value.is_null() {
                continue;
            }
            let label = names.and_then(|names| names.get(index)).and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty());
            options.push(FormOption {
                label: label.map(str::to_owned).unwrap_or_else(|| form_label(value)),
                description: None,
                value: value.clone(),
            });
        }
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(entries) = spec.get(key).and_then(Value::as_array) {
            for entry in entries {
                let Some(value) = entry.get("const").filter(|value| !value.is_object() && !value.is_array() && !value.is_null()) else {
                    continue;
                };
                let title = text(entry, "title");
                options.push(FormOption {
                    label: title.clone().unwrap_or_else(|| form_label(value)),
                    // A title that only repeats the value is not a description.
                    description: text(entry, "description").filter(|description| Some(description) != title.as_ref()),
                    value: value.clone(),
                });
            }
        }
    }
    // Two choices with one label would read as one row; keep them apart.
    let mut seen: Vec<String> = Vec::new();
    for option in &mut options {
        if seen.contains(&option.label) {
            option.label = format!("{} ({})", option.label, form_label(&option.value));
        }
        seen.push(option.label.clone());
    }
    options
}

fn form_kind(spec: &Value, options: &[FormOption]) -> Option<FormKind> {
    match spec.get("type").and_then(Value::as_str) {
        Some("boolean") => Some(FormKind::Boolean),
        Some("number") => Some(if options.is_empty() { FormKind::Number } else { FormKind::Single }),
        Some("integer") => Some(if options.is_empty() { FormKind::Integer } else { FormKind::Single }),
        Some("array") => {
            let items = spec.get("items")?;
            let item_type = items.get("type").and_then(Value::as_str);
            if !form_options(items).is_empty() || matches!(item_type, Some("string") | None) { Some(FormKind::Multi) } else { None }
        }
        Some("string") | None => Some(if options.is_empty() { FormKind::Text } else { FormKind::Single }),
        _ => None,
    }
}

fn is_other_sentinel(option: &FormOption) -> bool {
    let value = option.value.as_str().unwrap_or_default().trim().to_ascii_lowercase();
    let label = option.label.trim().to_ascii_lowercase();
    matches!(value.as_str(), "__other__" | "other" | "__custom__" | "custom" | "something_else" | "__something_else__")
        || matches!(label.as_str(), "other" | "something else" | "custom" | "custom answer")
}

const COMPANION_SUFFIXES: &[&str] = &["_custom_text", "_other_text", "_custom", "_other"];

/// The fields of a form elicitation in schema order, companions folded in.
/// A field Koko cannot ask as a question is left out; callers that must not
/// lose a field check [`elicitation_form_supported`] first.
fn form_fields(input: &Value) -> Vec<FormField> {
    let schema = input.get("requestedSchema").or_else(|| input.get("requested_schema"));
    let Some(properties) = schema.and_then(|schema| schema.get("properties")).and_then(Value::as_object) else { return Vec::new() };
    let required: Vec<&str> = schema
        .and_then(|schema| schema.get("required"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    // A companion is an optional plain text field beside a choice field.
    let mut companions: Vec<(String, String)> = Vec::new();
    for (key, spec) in properties {
        if required.contains(&key.as_str()) || !matches!(spec.get("type").and_then(Value::as_str), Some("string") | None) {
            continue;
        }
        if !form_options(spec).is_empty() {
            continue;
        }
        for suffix in COMPANION_SUFFIXES {
            if let Some(base) = key.strip_suffix(suffix).filter(|base| !base.is_empty()) {
                if let Some(base_spec) = properties.get(base) {
                    let base_options = if base_spec.get("type").and_then(Value::as_str) == Some("array") {
                        base_spec.get("items").map(form_options).unwrap_or_default()
                    } else {
                        form_options(base_spec)
                    };
                    if !base_options.is_empty() && !companions.iter().any(|(owner, _)| owner == base) {
                        companions.push((base.to_owned(), key.clone()));
                    }
                }
                break;
            }
        }
    }
    let folded: Vec<&str> = companions.iter().map(|(_, companion)| companion.as_str()).collect();
    let mut fields = Vec::new();
    for (key, spec) in properties {
        if folded.contains(&key.as_str()) {
            continue;
        }
        let mut options = if spec.get("type").and_then(Value::as_str) == Some("array") {
            spec.get("items").map(form_options).unwrap_or_default()
        } else {
            form_options(spec)
        };
        let Some(kind) = form_kind(spec, &options) else { continue };
        if kind == FormKind::Boolean {
            options = vec![
                FormOption { label: "Yes".into(), description: None, value: json!(true) },
                FormOption { label: "No".into(), description: None, value: json!(false) },
            ];
        }
        let companion = companions.iter().find(|(owner, _)| owner == key).map(|(_, companion)| companion.clone());
        let sentinel = companion.as_ref().and_then(|_| options.iter().position(is_other_sentinel).map(|at| options.remove(at)));
        fields.push(FormField {
            key: key.clone(),
            spec: spec.clone(),
            required: required.contains(&key.as_str()),
            kind,
            options,
            companion,
            sentinel,
        });
    }
    fields
}

/// Whether a form elicitation can be asked whole on the question card: form
/// mode, at least one field, and every field a primitive the card can ask
/// (companions folded in count as asked). Anything else is declined whole
/// rather than asked in part.
pub fn elicitation_form_supported(input: &Value) -> bool {
    if input.get("mode").and_then(Value::as_str) != Some("form") {
        return false;
    }
    let schema = input.get("requestedSchema").or_else(|| input.get("requested_schema"));
    let Some(properties) = schema.and_then(|schema| schema.get("properties")).and_then(Value::as_object) else { return false };
    if properties.is_empty() {
        return false;
    }
    let fields = form_fields(input);
    let asked = fields.len() + fields.iter().filter(|field| field.companion.is_some()).count();
    asked == properties.len()
}

/// A standard form elicitation as questions, one per field.
fn elicitation_questions(input: &Value) -> Vec<UserInputQuestion> {
    let fields = form_fields(input);
    let message = text(input, "message");
    fields
        .iter()
        .map(|field| {
            let title = text(&field.spec, "title");
            let description = text(&field.spec, "description");
            let question = description
                .clone()
                .or_else(|| title.clone())
                .or_else(|| (fields.len() == 1).then(|| message.clone()).flatten())
                .unwrap_or_else(|| field.key.clone());
            UserInputQuestion {
                id: field.key.clone(),
                header: title.filter(|title| description.as_ref().is_some_and(|description| description != title)),
                question,
                options: field
                    .options
                    .iter()
                    .map(|option| UserInputOption {
                        label: option.label.clone(),
                        description: option.description.clone(),
                        preview: None,
                        value: option.value.as_str().map(str::to_owned),
                    })
                    .collect(),
                multi_select: field.kind == FormKind::Multi,
                allow_custom: field.companion.is_some() || field.options.is_empty(),
                secret: crate::is_secret_elicitation_field(&field.key, &field.spec),
                attachments: false,
            }
        })
        .collect()
}

/// The elicitation answer for normalized answers: `{action: "accept", content}`
/// with each submitted text coerced back to its field's native type. Known
/// selections keep their schema values, custom text routes to the companion
/// field (through the other sentinel when the schema names one), a bare
/// sentinel with no custom text is dropped, and an answer addressed to a
/// companion field itself is stale and ignored.
fn encode_elicitation(approval: &ApprovalRequest, answers: &[UserInputAnswer]) -> Result<Value, String> {
    let fields = form_fields(&approval.input);
    if fields.is_empty() {
        return Err("This form has no fields to answer. Decline it instead.".into());
    }
    if answers.iter().any(|answer| !answer.attachments.is_empty()) {
        return Err("This agent can't receive attachments. Remove them, or describe them in your answer.".into());
    }
    let mut content = Map::new();
    for field in &fields {
        let mut texts: Vec<String> = Vec::new();
        if let Some(answer) = answers.iter().find(|answer| answer.id == field.key) {
            for text in answer.answers.iter().map(|text| text.trim().to_owned()).filter(|text| !text.is_empty()) {
                if !texts.contains(&text) {
                    texts.push(text);
                }
            }
        }
        if texts.is_empty() {
            // An untouched field keeps its schema default, never a secret's.
            if let Some(default) = field.spec.get("default").filter(|default| !default.is_null())
                && !crate::is_secret_elicitation_field(&field.key, &field.spec)
            {
                content.insert(field.key.clone(), default.clone());
                continue;
            }
            if field.required {
                return Err(format!("Answer every question before sending. \"{}\" has no answer.", field.key));
            }
            continue;
        }
        let known = |text: &str| field.options.iter().find(|option| option.label == text);
        let is_sentinel =
            |text: &str| field.sentinel.as_ref().is_some_and(|sentinel| sentinel.label == text || sentinel.value.as_str() == Some(text));
        match field.kind {
            FormKind::Text => {
                content.insert(field.key.clone(), json!(texts.join("\n")));
            }
            FormKind::Number | FormKind::Integer => {
                let parsed = texts[0].parse::<f64>().ok().filter(|number| number.is_finite());
                let value = match (field.kind, parsed) {
                    (FormKind::Integer, Some(number)) if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 => {
                        json!(number as i64)
                    }
                    (FormKind::Number, Some(number)) => json!(number),
                    _ => Value::Null,
                };
                if value.is_null() {
                    // An unparseable number drops rather than sending a wrong
                    // value; a required one is asked again instead.
                    if field.required {
                        return Err(format!("Enter a number for \"{}\", or decline.", field.key));
                    }
                    continue;
                }
                content.insert(field.key.clone(), value);
            }
            FormKind::Boolean => {
                let value = match texts[0].to_ascii_lowercase().as_str() {
                    "yes" | "true" => Some(true),
                    "no" | "false" => Some(false),
                    _ => None,
                };
                match value {
                    Some(value) => {
                        content.insert(field.key.clone(), json!(value));
                    }
                    None if field.required => return Err(format!("Answer Yes or No for \"{}\", or decline.", field.key)),
                    None => continue,
                }
            }
            FormKind::Single => {
                let picked = texts.iter().find_map(|text| known(text));
                let custom = texts.iter().find(|text| known(text).is_none() && !is_sentinel(text));
                match (picked, custom) {
                    (picked, Some(custom)) => {
                        let Some(companion) = &field.companion else {
                            return Err(format!("\"{custom}\" is not one of the options. Choose one of them."));
                        };
                        content.insert(companion.clone(), json!(custom));
                        // Through the sentinel when there is one; else the
                        // known pick stands beside the custom text, and a
                        // custom-only answer carries its own text.
                        let value = field
                            .sentinel
                            .as_ref()
                            .map(|sentinel| sentinel.value.clone())
                            .or_else(|| picked.map(|option| option.value.clone()))
                            .unwrap_or_else(|| json!(custom));
                        content.insert(field.key.clone(), value);
                    }
                    (Some(picked), None) => {
                        content.insert(field.key.clone(), picked.value.clone());
                    }
                    (None, None) if field.required => {
                        return Err(format!("Answer every question before sending. \"{}\" has no answer.", field.key));
                    }
                    (None, None) => continue,
                }
            }
            FormKind::Multi => {
                let mut values: Vec<Value> = Vec::new();
                let mut customs: Vec<&String> = Vec::new();
                for text in &texts {
                    if is_sentinel(text) {
                        continue;
                    }
                    match known(text) {
                        Some(option) => {
                            if !values.contains(&option.value) {
                                values.push(option.value.clone());
                            }
                        }
                        None => customs.push(text),
                    }
                }
                if !customs.is_empty() {
                    match &field.companion {
                        Some(companion) => {
                            content
                                .insert(companion.clone(), json!(customs.iter().map(|text| text.as_str()).collect::<Vec<_>>().join(", ")));
                            if let Some(sentinel) = &field.sentinel
                                && !values.contains(&sentinel.value)
                            {
                                values.push(sentinel.value.clone());
                            }
                        }
                        None => {
                            // A free multi-select of strings keeps its texts.
                            let items = field.spec.get("items");
                            if !field.options.is_empty()
                                || items.is_some_and(|items| items.get("type").and_then(Value::as_str).is_some_and(|kind| kind != "string"))
                            {
                                return Err(format!("\"{}\" is not one of the options. Choose one of them.", customs[0]));
                            }
                            values.extend(customs.iter().map(|text| json!(text)));
                        }
                    }
                }
                if values.is_empty() && !content.contains_key(field.companion.as_deref().unwrap_or_default()) {
                    if field.required {
                        return Err(format!("Answer every question before sending. \"{}\" has no answer.", field.key));
                    }
                    continue;
                }
                content.insert(field.key.clone(), Value::Array(values));
            }
        }
    }
    Ok(json!({ "action": "accept", "content": content }))
}

/// The questions of a request, or none when it is not a question (an approval, a form, a sign-in, ...).
pub fn user_input_questions(tool_name: &str, input: &Value) -> Vec<UserInputQuestion> {
    let list = || input.get("questions").and_then(Value::as_array).into_iter().flatten();
    match tool_name {
        // Claude, and Koko's own `koko_ask_user`.
        "AskUserQuestion" => list()
            .filter_map(|q| {
                let question = text(q, "question")?;
                Some(UserInputQuestion {
                    // Claude keys answers by the exact text, padding included; only the shown text is trimmed.
                    id: q.get("question").and_then(Value::as_str).map_or_else(|| question.clone(), str::to_owned),
                    header: text(q, "header"),
                    question,
                    options: options(q.get("options")),
                    multi_select: q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                    allow_custom: true,
                    secret: false,
                    attachments: true,
                })
            })
            .collect(),
        "request_user_input" => list()
            .enumerate()
            .filter_map(|(index, q)| {
                let options = options(q.get("options"));
                Some(UserInputQuestion {
                    id: text(q, "id").unwrap_or_else(|| index.to_string()),
                    header: text(q, "header"),
                    question: text(q, "question")?,
                    allow_custom: options.is_empty() || q.get("isOther").and_then(Value::as_bool) != Some(false),
                    options,
                    multi_select: false,
                    secret: q.get("isSecret").and_then(Value::as_bool).unwrap_or(false),
                    attachments: true,
                })
            })
            .collect(),
        "opencode_question" => list()
            .enumerate()
            .filter_map(|(index, q)| {
                let options = options(q.get("options"));
                Some(UserInputQuestion {
                    id: index.to_string(),
                    header: text(q, "header"),
                    question: text(q, "question")?,
                    allow_custom: options.is_empty() || q.get("custom").and_then(Value::as_bool) != Some(false),
                    options,
                    multi_select: q.get("multiple").and_then(Value::as_bool).unwrap_or(false),
                    secret: false,
                    attachments: true,
                })
            })
            .collect(),
        CURSOR_QUESTION_TOOL => {
            let title = text(input, "title");
            list()
                .enumerate()
                .filter_map(|(index, q)| {
                    let options = options(q.get("options"));
                    if options.is_empty() {
                        return None;
                    }
                    Some(UserInputQuestion {
                        id: text(q, "id").unwrap_or_else(|| index.to_string()),
                        header: title.clone().filter(|title| title != "Question"),
                        question: text(q, "prompt")?,
                        options,
                        multi_select: q.get("allowMultiple").and_then(Value::as_bool).unwrap_or(false),
                        allow_custom: false,
                        secret: false,
                        attachments: false,
                    })
                })
                .collect()
        }
        "ui_select" | "ui_input" | "ui_editor" => {
            let options = if tool_name == "ui_select" { options(input.get("options")) } else { Vec::new() };
            if tool_name == "ui_select" && options.is_empty() {
                return Vec::new();
            }
            vec![UserInputQuestion {
                id: "value".into(),
                header: None,
                question: text(input, "title").or_else(|| text(input, "message")).unwrap_or_else(|| "Answer the agent".into()),
                allow_custom: options.is_empty(),
                options,
                multi_select: false,
                secret: false,
                attachments: tool_name != "ui_select",
            }]
        }
        ACP_ELICITATION_TOOL => elicitation_questions(input),
        _ => Vec::new(),
    }
}

impl ApprovalRequest {
    /// Fill [`ApprovalRequest::questions`] from the harness's `input`.
    pub fn with_questions(mut self) -> Self {
        self.questions = user_input_questions(&self.tool_name, &self.input);
        self
    }

    /// The questions, read from `input` when an older record has none.
    pub fn user_input_questions(&self) -> Vec<UserInputQuestion> {
        if self.questions.is_empty() { user_input_questions(&self.tool_name, &self.input) } else { self.questions.clone() }
    }

    /// Codex tags per-app Computer Use consent as an elicitation with no form fields; it is an approval.
    pub fn is_connector_consent(&self) -> bool {
        self.tool_name == "mcp_elicitation"
            && self.input.pointer("/_meta/codex_approval_kind").and_then(Value::as_str) == Some("mcp_tool_call")
    }

    /// Whether this request waits for an answer (a question, a form, a sign-in, a secret) or for an approval.
    pub fn pending_kind(&self) -> PendingRequestKind {
        if self.is_user_input() && !self.is_connector_consent() && self.tool_name != PERMISSION_REQUEST_TOOL {
            PendingRequestKind::Question
        } else {
            PendingRequestKind::Approval
        }
    }

    /// Whether a delegating agent may answer this request for the user: a plain question with no
    /// hidden answer. Never an approval, a password, a secret, a sign-in, a permission, a pick or a form.
    /// Pi's `ui_select`, `ui_input` and `ui_editor` stay with the user: any extension raises them, for a
    /// confirmation ("Allow?") or a key as often as for a question, and nothing marks which.
    pub fn agent_answerable(&self) -> bool {
        matches!(self.tool_name.as_str(), "AskUserQuestion" | "request_user_input" | "opencode_question" | CURSOR_QUESTION_TOOL) && {
            let questions = self.user_input_questions();
            !questions.is_empty() && questions.iter().all(|question| !question.secret)
        }
    }
}

/// The text line an attachment becomes for a harness that takes text answers.
pub fn attachment_line(kind: &str, path: &str) -> String {
    let noun = match kind {
        "image" => "image",
        "window" => "window capture",
        _ => "file",
    };
    format!("Attached {noun}: {path}")
}

/// Turn normalized answers into the response `approval`'s harness expects. `resolve` gives an
/// attachment's absolute path, or `None` when it is gone. Errors say what to do next.
pub fn encode_answers(
    approval: &ApprovalRequest,
    answers: &[UserInputAnswer],
    resolve: impl Fn(&UserInputAttachment) -> Option<String>,
) -> Result<Value, String> {
    if approval.tool_name == ACP_ELICITATION_TOOL {
        return encode_elicitation(approval, answers);
    }
    let questions = approval.user_input_questions();
    if questions.is_empty() {
        return Err("This request has no questions to answer. Use its own buttons instead.".into());
    }
    // (question, chosen texts, attachment (kind, path)s) in question order.
    type Chosen<'a> = (&'a UserInputQuestion, Vec<String>, Vec<(String, String)>);
    let mut chosen: Vec<Chosen> = Vec::new();
    for question in &questions {
        let answer = answers.iter().find(|answer| answer.id == question.id).ok_or_else(|| {
            format!("Answer every question before sending. \"{}\" has no answer.", question.question.chars().take(80).collect::<String>())
        })?;
        if answer.attachments.len() > MAX_ANSWER_ATTACHMENTS {
            return Err(format!("Attach at most {MAX_ANSWER_ATTACHMENTS} items to one answer."));
        }
        if !answer.attachments.is_empty() && !question.attachments {
            return Err("This agent can't receive attachments. Remove them, or describe them in your answer.".into());
        }
        let mut texts: Vec<String> = answer.answers.iter().map(|text| text.trim().to_owned()).filter(|text| !text.is_empty()).collect();
        let mut paths = Vec::new();
        for attachment in &answer.attachments {
            let path = resolve(attachment).ok_or_else(|| {
                format!("\"{}\" is no longer available. Attach it again.", attachment.name.chars().take(80).collect::<String>())
            })?;
            paths.push((attachment.kind.clone(), path));
        }
        if texts.is_empty() && !paths.is_empty() {
            texts.push(if question.allow_custom || question.options.is_empty() {
                "See the attachment.".to_owned()
            } else {
                return Err("Choose an option as well as attaching something.".into());
            });
        }
        if texts.is_empty() {
            return Err("Answer every question before sending.".into());
        }
        // A single choice may carry a short note after the picked option, where a
        // written answer is already accepted: exactly [option, note], in that order.
        // Exact questions (no written answer, or a secret) stay one value.
        let option_note = !question.multi_select
            && texts.len() == 2
            && question.allow_custom
            && !question.secret
            && question.options.iter().any(|option| option.label == texts[0]);
        if !question.multi_select && texts.len() > 1 && !option_note {
            return Err("Choose one answer for this question.".into());
        }
        if !question.allow_custom
            && !question.options.is_empty()
            && let Some(unknown) = texts.iter().find(|text| !question.options.iter().any(|option| option.label == **text))
        {
            return Err(format!("\"{unknown}\" is not one of the options. Choose one of them."));
        }
        chosen.push((question, texts, paths));
    }
    let with_lines = |texts: &[String], paths: &[(String, String)]| -> Vec<String> {
        texts.iter().cloned().chain(paths.iter().map(|(kind, path)| attachment_line(kind, path))).collect()
    };
    Ok(match approval.tool_name.as_str() {
        "AskUserQuestion" => {
            let mut answers = Map::new();
            let mut annotations = Map::new();
            let mut attachments = Map::new();
            for (question, texts, paths) in &chosen {
                answers.insert(question.id.clone(), if question.multi_select { json!(texts) } else { json!(texts[0]) });
                let mut notes = Vec::new();
                // The note after a single picked option rides in `notes`, so the answer
                // itself stays the exact option label.
                if !question.multi_select && texts.len() == 2 {
                    notes.push(texts[1].clone());
                }
                // Claude shows a multi-select answer joined with ", ": spell out labels that hold a comma.
                if question.multi_select && texts.iter().any(|text| text.contains(',')) {
                    notes.push(format!(
                        "Selected options, exactly: {}",
                        texts.iter().map(|text| format!("\"{}\"", text.replace('"', "\\\""))).collect::<Vec<_>>().join("; ")
                    ));
                }
                notes.extend(paths.iter().map(|(kind, path)| attachment_line(kind, path)));
                let mut note = Map::new();
                if !question.multi_select
                    && let Some(preview) = question.options.iter().find(|option| option.label == texts[0]).and_then(|o| o.preview.clone())
                {
                    note.insert("preview".into(), json!(preview));
                }
                if !notes.is_empty() {
                    note.insert("notes".into(), json!(notes.join("\n")));
                }
                if !note.is_empty() {
                    annotations.insert(question.id.clone(), Value::Object(note));
                }
                if !paths.is_empty() {
                    attachments.insert(
                        question.id.clone(),
                        json!(paths.iter().map(|(kind, path)| json!({"kind": kind, "path": path})).collect::<Vec<_>>()),
                    );
                }
            }
            let mut response = json!({ "answers": answers });
            if !annotations.is_empty() {
                response["annotations"] = Value::Object(annotations);
            }
            if !attachments.is_empty() {
                response["attachments"] = Value::Object(attachments);
            }
            response
        }
        "request_user_input" => json!({
            "answers": chosen.iter().map(|(question, texts, paths)| (question.id.clone(), json!({ "answers": with_lines(texts, paths) }))).collect::<Map<_, _>>()
        }),
        "opencode_question" => json!({ "answers": chosen.iter().map(|(_, texts, paths)| with_lines(texts, paths)).collect::<Vec<_>>() }),
        CURSOR_QUESTION_TOOL => json!({
            "answers": chosen.iter().map(|(question, texts, _)| json!({
                "questionId": question.id,
                "selectedOptionIds": texts.iter().filter_map(|text| question.options.iter().find(|option| option.label == *text)).map(|option| option.value.clone().unwrap_or_else(|| option.label.clone())).collect::<Vec<_>>(),
            })).collect::<Vec<_>>()
        }),
        "ui_select" | "ui_input" | "ui_editor" => {
            let (_, texts, paths) = &chosen[0];
            json!({ "value": with_lines(texts, paths).join("\n") })
        }
        _ => return Err("This request has no questions to answer. Use its own buttons instead.".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ApprovalDecision, SECRET_REQUEST_TOOL};

    fn request(tool: &str, input: Value) -> ApprovalRequest {
        serde_json::from_value::<ApprovalRequest>(json!({"id":"00000000-0000-0000-0000-000000000001","thread_id":"00000000-0000-0000-0000-000000000002","turn_id":"00000000-0000-0000-0000-000000000003","tool_name":tool,"input":input,"summary":"Question","created_at":"2026-09-05T00:00:00Z"})).unwrap().with_questions()
    }
    fn answer(id: &str, answers: &[&str]) -> UserInputAnswer {
        UserInputAnswer { id: id.into(), answers: answers.iter().map(|a| (*a).to_owned()).collect(), attachments: Vec::new() }
    }
    fn no_files(_: &UserInputAttachment) -> Option<String> {
        None
    }

    #[test]
    fn every_harness_shape_reads_into_one_model() {
        let claude = request(
            "AskUserQuestion",
            json!({"questions":[{"question":"Which layout?","header":"Layout","multiSelect":false,"options":[{"label":"A","description":"Grid","preview":"```css\ngrid\n```"},{"label":"B"}]}]}),
        );
        assert_eq!(claude.questions[0].id, "Which layout?");
        let padded = request("AskUserQuestion", json!({"questions":[{"question":"Which **one**?\n","options":[{"label":"A"}]}]}));
        assert_eq!((padded.questions[0].id.as_str(), padded.questions[0].question.as_str()), ("Which **one**?\n", "Which **one**?"));
        assert_eq!(claude.questions[0].options[0].preview.as_deref(), Some("```css\ngrid\n```"));
        assert!(claude.questions[0].allow_custom && claude.questions[0].attachments);

        let codex = request(
            "request_user_input",
            json!({"questions":[{"id":"color","header":"Color","question":"Which?","isOther":false,"isSecret":false,"options":[{"label":"Blue","description":"Calm"}]},{"id":"token","question":"Token?","isSecret":true,"options":null}]}),
        );
        assert!(!codex.questions[0].allow_custom);
        assert!(codex.questions[1].allow_custom && codex.questions[1].secret);
        assert!(!codex.agent_answerable(), "a secret question stays with the user");

        let opencode = request(
            "opencode_question",
            json!({"questions":[{"question":"Pick","multiple":true,"custom":false,"options":[{"label":"x"},{"label":"y"}]}]}),
        );
        assert_eq!(
            (opencode.questions[0].id.as_str(), opencode.questions[0].multi_select, opencode.questions[0].allow_custom),
            ("0", true, false)
        );

        let cursor = request(
            CURSOR_QUESTION_TOOL,
            json!({"title":"Question","questions":[{"id":"scope","prompt":"Which scope?","options":[{"id":"workspace","label":"Workspace"},{"id":"session","label":"Session"}]}]}),
        );
        assert_eq!(cursor.questions[0].options[1].value.as_deref(), Some("session"));
        assert!(cursor.questions[0].header.is_none() && !cursor.questions[0].attachments);

        let pi = request("ui_select", json!({"title":"Deploy where?","options":["staging","prod"]}));
        assert_eq!(pi.questions[0].options.len(), 2);
        assert!(request("ui_confirm", json!({"title":"Sure?"})).questions.is_empty());
        assert!(request("mcp_elicitation", json!({"message":"Name"})).questions.is_empty());
    }

    #[test]
    fn kinds_split_questions_from_approvals() {
        assert_eq!(request("AskUserQuestion", json!({"questions":[]})).pending_kind(), PendingRequestKind::Question);
        assert_eq!(request(SECRET_REQUEST_TOOL, json!({})).pending_kind(), PendingRequestKind::Question);
        assert_eq!(request("Bash", json!({"command":"ls"})).pending_kind(), PendingRequestKind::Approval);
        assert_eq!(request(PERMISSION_REQUEST_TOOL, json!({})).pending_kind(), PendingRequestKind::Approval);
        let consent = request("mcp_elicitation", json!({"_meta":{"codex_approval_kind":"mcp_tool_call"}}));
        assert_eq!(consent.pending_kind(), PendingRequestKind::Approval);
        for tool in [
            SECRET_REQUEST_TOOL,
            "koko_askpass",
            "koko_request_login",
            "koko_request_pick",
            "Bash",
            "mcp_elicitation",
            "ui_confirm",
            "ui_select",
            "ui_input",
        ] {
            assert!(!request(tool, json!({"questions":[{"question":"Q","options":["a"]}]})).agent_answerable(), "{tool}");
        }
    }

    #[test]
    fn claude_multi_select_keeps_labels_with_commas() {
        let approval = request(
            "AskUserQuestion",
            json!({"questions":[{"question":"Which?","multiSelect":true,"options":[{"label":"Red, bold"},{"label":"Blue"}]}]}),
        );
        let response = encode_answers(&approval, &[answer("Which?", &["Red, bold", "Blue"])], no_files).unwrap();
        assert_eq!(response["answers"]["Which?"], json!(["Red, bold", "Blue"]));
        assert_eq!(response["annotations"]["Which?"]["notes"], "Selected options, exactly: \"Red, bold\"; \"Blue\"");
        assert!(approval.validate_decision(&ApprovalDecision::Submit { response }).is_ok());
    }

    #[test]
    fn claude_single_answer_carries_the_chosen_preview_and_attachments() {
        let approval = request(
            "AskUserQuestion",
            json!({"questions":[{"question":"Which?","options":[{"label":"A","preview":"<a/>"},{"label":"B"}]}]}),
        );
        let attached = UserInputAnswer {
            id: "Which?".into(),
            answers: vec!["A".into()],
            attachments: vec![UserInputAttachment { kind: "image".into(), name: "shot.png".into(), asset_id: None, path: None }],
        };
        let response = encode_answers(&approval, &[attached], |_| Some("/assets/shot".into())).unwrap();
        assert_eq!(response["answers"]["Which?"], "A");
        assert_eq!(response["annotations"]["Which?"], json!({"preview":"<a/>","notes":"Attached image: /assets/shot"}));
        assert_eq!(response["attachments"]["Which?"][0]["path"], "/assets/shot");
    }

    #[test]
    fn a_single_choice_may_carry_a_note_after_the_option() {
        // The option stays the exact answer; the note rides beside it, in that order.
        let claude = request(
            "AskUserQuestion",
            json!({"questions":[{"question":"Which?","options":[{"label":"A","preview":"<a/>"},{"label":"B"}]}]}),
        );
        let response = encode_answers(&claude, &[answer("Which?", &["A", "but smaller"])], no_files).unwrap();
        assert_eq!(response["answers"]["Which?"], "A");
        assert_eq!(response["annotations"]["Which?"], json!({"preview":"<a/>","notes":"but smaller"}));
        assert!(claude.validate_decision(&ApprovalDecision::Submit { response }).is_ok());
        // Pick only and note only are unchanged.
        assert_eq!(encode_answers(&claude, &[answer("Which?", &["B"])], no_files).unwrap()["answers"]["Which?"], "B");
        assert_eq!(
            encode_answers(&claude, &[answer("Which?", &["neither, do C"])], no_files).unwrap()["answers"]["Which?"],
            "neither, do C"
        );
        // Two written answers, or a third part, are not an option plus a note.
        assert!(encode_answers(&claude, &[answer("Which?", &["do C", "or D"])], no_files).is_err());
        assert!(encode_answers(&claude, &[answer("Which?", &["A", "note", "more"])], no_files).is_err());

        // List-shaped answers keep both parts in order.
        let codex = request("request_user_input", json!({"questions":[{"id":"c","question":"Which?","options":[{"label":"Blue"}]}]}));
        assert_eq!(
            encode_answers(&codex, &[answer("c", &["Blue", "darker"])], no_files).unwrap(),
            json!({"answers":{"c":{"answers":["Blue","darker"]}}})
        );
        let opencode = request("opencode_question", json!({"questions":[{"question":"A?","options":[{"label":"x"}]}]}));
        assert_eq!(
            encode_answers(&opencode, &[answer("0", &["x", "with care"])], no_files).unwrap(),
            json!({"answers":[["x","with care"]]})
        );

        // Exact questions take no note: no written answer, or a secret.
        let exact = request(
            "request_user_input",
            json!({"questions":[{"id":"c","question":"Which?","isOther":false,"options":[{"label":"Blue"}]}]}),
        );
        assert!(encode_answers(&exact, &[answer("c", &["Blue", "darker"])], no_files).is_err());
        let secret = request(
            "request_user_input",
            json!({"questions":[{"id":"c","question":"Which?","isSecret":true,"options":[{"label":"Blue"}]}]}),
        );
        assert!(encode_answers(&secret, &[answer("c", &["Blue", "darker"])], no_files).is_err());
        let cursor = request(
            CURSOR_QUESTION_TOOL,
            json!({"questions":[{"id":"scope","prompt":"Which?","options":[{"id":"w","label":"Workspace"}]}]}),
        );
        assert!(encode_answers(&cursor, &[answer("scope", &["Workspace", "only here"])], no_files).is_err());
    }

    #[test]
    fn other_harnesses_get_their_own_shapes() {
        let codex = request("request_user_input", json!({"questions":[{"id":"c","question":"Which?","options":[{"label":"Blue"}]}]}));
        let attached = UserInputAnswer {
            id: "c".into(),
            answers: vec!["Teal".into()],
            attachments: vec![UserInputAttachment {
                kind: "file".into(),
                name: "a.txt".into(),
                asset_id: None,
                path: Some("/w/a.txt".into()),
            }],
        };
        assert_eq!(
            encode_answers(&codex, &[attached], |a| a.path.clone()).unwrap(),
            json!({"answers":{"c":{"answers":["Teal","Attached file: /w/a.txt"]}}})
        );
        let opencode = request("opencode_question", json!({"questions":[{"question":"A?","options":[{"label":"x"}]},{"question":"B?"}]}));
        assert_eq!(
            encode_answers(&opencode, &[answer("0", &["x"]), answer("1", &["free"])], no_files).unwrap(),
            json!({"answers":[["x"],["free"]]})
        );
        let cursor = request(
            CURSOR_QUESTION_TOOL,
            json!({"questions":[{"id":"scope","prompt":"Which?","allowMultiple":true,"options":[{"id":"w","label":"Workspace"},{"id":"s","label":"Session"}]}]}),
        );
        let response = encode_answers(&cursor, &[answer("scope", &["Session", "Workspace"])], no_files).unwrap();
        assert_eq!(response, json!({"answers":[{"questionId":"scope","selectedOptionIds":["s","w"]}]}));
        assert!(cursor.validate_decision(&ApprovalDecision::Submit { response }).is_ok());
        assert!(encode_answers(&cursor, &[answer("scope", &["Elsewhere"])], no_files).unwrap_err().contains("not one of the options"));
        let pi = request("ui_select", json!({"title":"Where?","options":["staging","prod"]}));
        let response = encode_answers(&pi, &[answer("value", &["prod"])], no_files).unwrap();
        assert_eq!(response, json!({"value":"prod"}));
        assert!(pi.validate_decision(&ApprovalDecision::Submit { response }).is_ok());
    }

    #[test]
    fn a_standard_form_reads_as_questions_and_answers_with_native_types() {
        let form = request(
            ACP_ELICITATION_TOOL,
            json!({
                "mode": "form",
                "message": "Set up the project",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "title": "Name", "description": "Project name?" },
                        "count": { "type": "integer", "title": "How many?" },
                        "ratio": { "type": "number", "title": "Ratio?" },
                        "ship": { "type": "boolean", "title": "Ship it?" },
                        "pm": { "type": "string", "title": "Package manager?", "oneOf": [
                            { "const": "bun", "title": "Bun" },
                            { "const": "npm", "title": "npm" }
                        ] },
                        "pm_custom": { "type": "string" },
                        "tags": { "type": "array", "title": "Tags?", "items": { "type": "string", "enum": ["fast", "small", "__other__"] } },
                        "tags_custom": { "type": "string" },
                        "api_key": { "type": "string", "title": "API key?" }
                    },
                    "required": ["name", "count", "ship", "pm", "tags"]
                }
            }),
        );
        // Companions fold into their choice; the sentinel is not an option.
        let ids: Vec<&str> = form.questions.iter().map(|q| q.id.as_str()).collect();
        assert_eq!(ids, ["name", "count", "ratio", "ship", "pm", "tags", "api_key"]);
        assert_eq!(form.questions[0].header.as_deref(), Some("Name"));
        assert_eq!(form.questions[0].question, "Project name?");
        assert_eq!(form.questions[3].options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Yes", "No"]);
        assert!(form.questions[4].allow_custom && !form.questions[4].multi_select);
        assert!(form.questions[5].multi_select && form.questions[5].allow_custom);
        assert_eq!(form.questions[5].options.len(), 2);
        assert!(form.questions[6].secret, "a secret-looking field is masked");
        assert!(!form.agent_answerable());
        assert!(elicitation_form_supported(&form.input));
        assert!(!elicitation_form_supported(&json!({ "mode": "url", "url": "https://example.com" })));
        assert!(!elicitation_form_supported(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "nested": { "type": "object", "properties": {} }
        } } })));

        let response = encode_answers(
            &form,
            &[
                answer("name", &["koko"]),
                answer("count", &["3"]),
                answer("ratio", &["not a number"]),
                answer("ship", &["Yes"]),
                // A known pick beside custom text: both stand, custom routed
                // to the companion exactly once.
                answer("pm", &["Bun", "yarn", "yarn"]),
                // Known multi picks survive beside custom text, which encodes
                // through the sentinel.
                answer("tags", &["fast", "shiny"]),
                answer("api_key", &["sk-test"]),
                // Stale companion text addressed to the companion itself.
                answer("pm_custom", &["stale"]),
            ],
            no_files,
        )
        .unwrap();
        assert_eq!(
            response,
            json!({ "action": "accept", "content": {
                "name": "koko", "count": 3, "ship": true,
                "pm": "bun", "pm_custom": "yarn",
                "tags": ["fast", "__other__"], "tags_custom": "shiny",
                "api_key": "sk-test"
            } })
        );
        assert!(form.validate_decision(&ApprovalDecision::Submit { response }).is_ok());

        // Custom alone, and a bare sentinel dropped without losing known picks.
        let custom_only = encode_answers(
            &form,
            &[
                answer("name", &["koko"]),
                answer("count", &["1"]),
                answer("ship", &["No"]),
                answer("pm", &["yarn"]),
                answer("tags", &["__other__", "small"]),
            ],
            no_files,
        )
        .unwrap();
        assert_eq!(custom_only["content"]["pm_custom"], "yarn");
        assert_eq!(custom_only["content"]["tags"], json!(["small"]));
        assert!(custom_only["content"].get("tags_custom").is_none());
        assert!(form.validate_decision(&ApprovalDecision::Submit { response: custom_only }).is_ok());

        // A required number that does not parse is asked again, not sent wrong.
        let bad = encode_answers(
            &form,
            &[
                answer("name", &["koko"]),
                answer("count", &["many"]),
                answer("ship", &["Yes"]),
                answer("pm", &["Bun"]),
                answer("tags", &["fast"]),
            ],
            no_files,
        );
        assert!(bad.unwrap_err().contains("Enter a number"));
    }

    #[test]
    fn missing_answers_and_lost_attachments_explain_what_to_do() {
        let approval = request("AskUserQuestion", json!({"questions":[{"question":"A?","options":[{"label":"x"}]},{"question":"B?"}]}));
        assert!(encode_answers(&approval, &[answer("A?", &["x"])], no_files).unwrap_err().contains("Answer every question"));
        let lost = UserInputAnswer {
            id: "A?".into(),
            answers: vec!["x".into()],
            attachments: vec![UserInputAttachment { kind: "image".into(), name: "gone.png".into(), asset_id: None, path: None }],
        };
        assert!(encode_answers(&approval, &[lost, answer("B?", &["y"])], no_files).unwrap_err().contains("Attach it again"));
    }
}
