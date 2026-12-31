//! Permission requests: which ones Koko answers itself, the Accept edits path check, and picking the
//! agent's option for a decision.

use std::path::{Component, Path, PathBuf};

use agent_client_protocol::schema::v1::{
    PermissionOption, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionResponse, SelectedPermissionOutcome,
    ToolCallUpdateFields, ToolKind,
};
use koko_protocol::{ApprovalDecision, PermissionMode};
use serde_json::{Value, json};

/// What a card Koko raised for the agent waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ask {
    /// `session/request_permission`.
    Permission,
    /// The agent's own question, shown as a question card. Only this takes a `Submit` answer.
    Question,
    /// The agent's plan, shown as a plan to start implementing.
    Plan,
}

/// The answer Koko gives without asking, if any: everything in Full access (the agent should not ask
/// there), and an edit inside the workspace in Accept edits. Auto's requests are the agent's own
/// classifier refusing something, so they always reach the user.
pub(crate) fn auto_decision(mode: PermissionMode, fields: &ToolCallUpdateFields, cwd: &Path) -> Option<ApprovalDecision> {
    match mode {
        PermissionMode::FullAccess => Some(ApprovalDecision::AllowOnce),
        PermissionMode::AcceptEdits if is_workspace_edit(fields, cwd) => Some(ApprovalDecision::AllowOnce),
        _ => None,
    }
}

/// An edit, delete or move whose every named path lies inside `cwd`: each of its `locations` and each
/// path its `raw_input` names. A move counts only when its destination was found and checked, since its
/// `locations` name the source alone. A request that names no path, or one outside the workspace, still asks.
fn is_workspace_edit(fields: &ToolCallUpdateFields, cwd: &Path) -> bool {
    let Some(kind) = fields.kind.filter(|kind| matches!(kind, ToolKind::Edit | ToolKind::Delete | ToolKind::Move)) else {
        return false;
    };
    let mut paths: Vec<PathBuf> = fields.locations.iter().flatten().map(|location| location.path.clone()).collect();
    let named = fields.raw_input.as_ref().map(input_paths).unwrap_or_default();
    if kind == ToolKind::Move && !named.iter().any(|named| named.destination) {
        return false;
    }
    paths.extend(named.into_iter().map(|named| PathBuf::from(named.text)));
    !paths.is_empty() && paths.iter().all(|path| inside_workspace(path, cwd))
}

/// Parts of a key that mark its value as a path: `file_path`, `targetDir`, `new_location`, `outputUri`.
/// Matched anywhere in the key, so an unlisted spelling still counts; a false match only makes a
/// relative value be checked as a path too.
const PATH_KEY_PARTS: &[&str] =
    &["path", "file", "dir", "folder", "uri", "url", "location", "dest", "target", "output", "source", "src", "name", "from"];

/// `file_path`, `filePath` and `FilePath` alike.
fn normalized_key(key: &str) -> String {
    key.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect()
}

/// A key (normalized) whose value is a path. `to` counts as a whole key or a key's end (`to`, `moveTo`),
/// since inside a word it is too common (`total`, `token`).
fn is_path_key(key: &str) -> bool {
    PATH_KEY_PARTS.iter().any(|part| key.contains(part)) || key.ends_with("to")
}

/// A path key (normalized) that names where a move puts the file.
fn is_destination_key(key: &str) -> bool {
    ["dest", "target", "output"].iter().any(|part| key.contains(part)) || key.starts_with("new") || key.ends_with("to")
}

/// A path a tool's input names.
#[derive(Debug)]
struct NamedPath {
    text: String,
    /// It sits under a key that names a move's destination.
    destination: bool,
}

/// Every path a tool's input names, at any depth. A string is a path when it sits under a path key, at
/// any depth below it (`{"file": {"value": "x"}}`, `{"paths": ["a", "b"]}`), or when it looks like an
/// absolute or home path under any key at all: an unknown key must not carry a write out of the workspace.
fn input_paths(input: &Value) -> Vec<NamedPath> {
    fn walk(value: &Value, path: bool, destination: bool, out: &mut Vec<NamedPath>) {
        match value {
            Value::Object(map) => {
                for (key, value) in map {
                    let key = normalized_key(key);
                    let is_path = is_path_key(&key);
                    walk(value, path || is_path, destination || (is_path && is_destination_key(&key)), out);
                }
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, path, destination, out)),
            Value::String(text) => {
                let text = text.trim();
                if !text.is_empty() && (path || looks_like_path(text)) {
                    out.push(NamedPath { text: text.to_owned(), destination: path && destination });
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(input, false, false, &mut out);
    out
}

/// A string under no path key that still reads as an absolute path, a home path or a `file:` URI. Text
/// over several lines is content, not a path, and so is a one-line code comment (`// x`, `/* x */`),
/// which as a path would only name a folder at the root whose name starts with a space or `*`.
fn looks_like_path(text: &str) -> bool {
    if text.contains(['\n', '\r']) {
        return false;
    }
    let comment = text.strip_prefix("//").is_some_and(|rest| rest.starts_with(char::is_whitespace)) || text.starts_with("/*");
    let bytes = text.as_bytes();
    let drive = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\');
    !comment && (text.starts_with(['/', '\\', '~']) || drive || text.get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:")))
}

/// A path whose meaning Koko can't settle without expanding or interpreting it the way some other
/// program might: `~` and environment variables (`$HOME`, `%USERPROFILE%`), URIs (`file:///etc`), Windows
/// verbatim, device and UNC prefixes (`\\?\`, `\\.\`, `\\server`), and drive-relative paths (`C:foo`).
fn needs_interpretation(text: &str) -> bool {
    if text.starts_with('~') || text.contains('$') || text.starts_with(r"\\") || has_percent_variable(text) {
        return true;
    }
    if cfg!(windows) && text.starts_with("//") {
        return true;
    }
    // `scheme:` as URIs spell it. One letter is a drive: only `C:\` and `C:/` on Windows are plain paths.
    let scheme = text.find(':').map(|colon| &text[..colon]).filter(|scheme| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    });
    match scheme {
        Some(scheme) if scheme.len() == 1 => !(cfg!(windows) && text[2..].starts_with(['/', '\\'])),
        Some(_) => true,
        None => false,
    }
}

/// `%NAME%`, as Windows expands it.
fn has_percent_variable(text: &str) -> bool {
    let parts: Vec<&str> = text.split('%').collect();
    // Only the parts with a `%` on both sides can be names.
    parts.len() >= 3
        && parts[1..parts.len() - 1]
            .iter()
            .any(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '(' | ')')))
}

/// A `.git` folder or file, which holds hooks and config that run code later. Windows drops trailing dots
/// and spaces and ignores case, so `.GIT.` is the same name there.
fn is_git_dir(component: Component<'_>) -> bool {
    matches!(component, Component::Normal(name) if name.to_string_lossy().trim_end_matches(['.', ' ']).eq_ignore_ascii_case(".git"))
}

/// Whether `path` (relative to `cwd`, or absolute) is inside `cwd` once every symlink on the way is followed.
/// The workspace folder itself and anything in a `.git` folder don't count: deleting the root or writing a
/// hook is not an ordinary edit. Nor does a path that needs expanding or interpreting first.
///
/// This checks the file system as it is now. A symlink created between this check and the agent's write
/// can't be prevented here; Accept edits trusts the workspace's own contents that far.
fn inside_workspace(path: &Path, cwd: &Path) -> bool {
    if needs_interpretation(&path.to_string_lossy()) {
        return false;
    }
    let path = if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) };
    if path.components().any(|component| matches!(component, Component::ParentDir)) {
        return false;
    }
    let (Some(path), Ok(root)) = (canonical_existing(&path, 0), cwd.canonicalize()) else {
        return false;
    };
    match path.strip_prefix(&root) {
        Ok(rest) => rest.components().next().is_some() && !rest.components().any(is_git_dir),
        Err(_) => false,
    }
}

/// How many symlinks `canonical_existing` follows before it gives up (the usual `MAXSYMLINKS`).
const MAX_SYMLINKS: usize = 40;

/// `path` with every symlink resolved: its nearest existing ancestor made canonical, with the names that
/// don't exist yet appended. A dangling symlink counts where it points, so a write through it is checked
/// against its target. `None` when that can't be worked out safely (a link loop, an unreadable folder).
fn canonical_existing(path: &Path, links: usize) -> Option<PathBuf> {
    let mut missing = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(found) = current.canonicalize() {
            return Some(missing.iter().rev().fold(found, |path: PathBuf, part| path.join(part)));
        }
        match std::fs::symlink_metadata(&current) {
            // A dangling link: follow it, from the folder it sits in, and resolve the rest from there.
            Ok(meta) if meta.file_type().is_symlink() => {
                if links >= MAX_SYMLINKS {
                    return None;
                }
                let target = std::fs::read_link(&current).ok()?;
                let target = if target.is_absolute() { target } else { current.parent()?.join(target) };
                let target = missing.iter().rev().fold(target, |path: PathBuf, part| path.join(part));
                return canonical_existing(&target, links + 1);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            // It exists but can't be resolved (permissions, a file used as a folder): don't guess.
            _ => return None,
        }
        let name = match current.components().next_back()? {
            Component::Normal(name) => name.to_owned(),
            // A `..` from a link's target: step back lexically, which the canonical parent then resolves.
            Component::ParentDir => return canonical_parent_dir(&current, &missing, links),
            _ => return None,
        };
        missing.push(name);
        current = current.parent()?.to_path_buf();
    }
}

/// `current` ends in `..` and doesn't exist: resolve what's before it, step up, and add the missing names.
fn canonical_parent_dir(current: &Path, missing: &[std::ffi::OsString], links: usize) -> Option<PathBuf> {
    let before = current.parent()?;
    let resolved = canonical_existing(before, links)?;
    let up = resolved.parent()?.to_path_buf();
    Some(missing.iter().rev().fold(up, |path, part| path.join(part)))
}

/// The agent's option for a Koko decision, or `None` when it offers none that grants exactly that.
/// Allow for this thread takes `session_grant` only (else allows once): an agent's other allow-always
/// options may save a grant that outlives the thread. Allow once never widens to a session grant. Deny rejects.
pub(crate) fn permission_option<'a>(
    options: &'a [PermissionOption],
    decision: &ApprovalDecision,
    session_grant: Option<&str>,
) -> Option<&'a PermissionOption> {
    let of_kind = |kind: PermissionOptionKind| options.iter().find(|option| option.kind == kind);
    let session = || session_grant.and_then(|grant| options.iter().find(|option| option.option_id.0.trim() == grant));
    match decision {
        ApprovalDecision::AllowOnce => of_kind(PermissionOptionKind::AllowOnce),
        ApprovalDecision::AllowAlways => session().or_else(|| of_kind(PermissionOptionKind::AllowOnce)),
        ApprovalDecision::Deny { .. } | ApprovalDecision::Submit { .. } => {
            of_kind(PermissionOptionKind::RejectOnce).or_else(|| of_kind(PermissionOptionKind::RejectAlways))
        }
    }
}

pub(crate) fn selected(option: &PermissionOption) -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option.option_id.clone())))
}

pub(crate) fn cancelled() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

/// What Koko tells the agent (`name` in the notice) for a decision, and the notice to show when it
/// offered nothing that matches it. A decision the agent can't take is declined (rejected once, else
/// cancelled), never widened; no answer (the turn ended) cancels.
pub(crate) fn permission_response(
    name: &str,
    session_grant: Option<&str>,
    options: &[PermissionOption],
    decision: Option<&ApprovalDecision>,
) -> (RequestPermissionResponse, Option<String>) {
    let Some(decision) = decision else { return (cancelled(), None) };
    if let Some(option) = permission_option(options, decision, session_grant) {
        return (selected(option), None);
    }
    match decision {
        ApprovalDecision::AllowOnce => {
            let decline = permission_option(options, &ApprovalDecision::Deny { reason: None }, session_grant);
            let notice = format!(
                "{name} couldn't allow this just once, so Koko declined it. To let it run, choose Allow for this thread when it asks again."
            );
            (decline.map_or_else(cancelled, selected), Some(notice))
        }
        _ => (cancelled(), None),
    }
}

/// The answer Koko sends without showing a card, if any. Full access takes the agent's narrowest allow
/// option; Accept edits allows a workspace edit once, and asks when the agent can't allow it just once.
pub(crate) fn auto_response(
    mode: PermissionMode,
    fields: &ToolCallUpdateFields,
    cwd: &Path,
    options: &[PermissionOption],
    session_grant: Option<&str>,
) -> Option<RequestPermissionResponse> {
    let decision = auto_decision(mode, fields, cwd)?;
    let option = permission_option(options, &decision, session_grant).or_else(|| match mode {
        PermissionMode::FullAccess => permission_option(options, &ApprovalDecision::AllowAlways, session_grant),
        _ => None,
    })?;
    Some(selected(option))
}

/// The headline a permission card carries (`ApprovalRequest::summary`): the agent's own title when it
/// says something specific, else the concrete target the request names — the paths an edit, delete or
/// move touches, the command an execute runs — worded the way the native drivers word theirs
/// (`edit: src/x.rs`, `run: git status`). A generic title with no target keeps today's wording (the
/// title itself, which may be empty; clients fall back to the tool name).
pub(crate) fn card_summary(fields: &ToolCallUpdateFields, cwd: &Path) -> String {
    let title = fields.title.as_deref().map(str::trim).unwrap_or_default();
    if !title.is_empty() && !is_generic_title(title, fields.kind) {
        // Even the agent's own title is display text: a secret-looking value in it is masked, never shown.
        return truncate_graphemes(&mask_secrets(title), SUMMARY_GRAPHEMES);
    }
    match concrete_target(fields, cwd) {
        Some(target) => truncate_graphemes(&target, SUMMARY_GRAPHEMES),
        None => title.to_string(),
    }
}

/// Longest card headline, in grapheme clusters.
const SUMMARY_GRAPHEMES: usize = 160;

/// Words a title can be made of and still say nothing about this request: the kind's own name and the
/// nouns and verbs every tool call shares. "Edit the file" and "Run a command" are generic; "Fix the
/// parser" is not.
const GENERIC_TITLE_WORDS: &[&str] = &[
    "a",
    "an",
    "the",
    "allow",
    "apply",
    "approval",
    "approve",
    "bash",
    "by",
    "call",
    "change",
    "changes",
    "command",
    "create",
    "delete",
    "edit",
    "execute",
    "fetch",
    "file",
    "files",
    "for",
    "in",
    "make",
    "move",
    "of",
    "on",
    "other",
    "permission",
    "read",
    "request",
    "requested",
    "run",
    "search",
    "shell",
    "terminal",
    "that",
    "think",
    "this",
    "to",
    "tool",
    "update",
    "use",
    "using",
    "via",
    "want",
    "wants",
    "with",
    "write",
];

/// Whether the agent's title names nothing concrete: empty, or built only from generic words (its own
/// kind among them).
fn is_generic_title(title: &str, kind: Option<ToolKind>) -> bool {
    let words: Vec<String> =
        title.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).map(|word| word.to_lowercase()).collect();
    if words.is_empty() {
        return true;
    }
    let kind_word = kind.and_then(|kind| serde_json::to_value(kind).ok()).and_then(|kind| kind.as_str().map(str::to_string));
    // A bare number names nothing either ("Run 3" says no more than "Run").
    words.iter().all(|word| {
        GENERIC_TITLE_WORDS.contains(&word.as_str()) || Some(word) == kind_word.as_ref() || word.chars().all(|c| c.is_ascii_digit())
    })
}

/// The concrete target a request names, worded as a headline, or `None` when it names none Koko can
/// read. Defensive throughout: an unexpected raw-input shape yields `None`, never a guess.
fn concrete_target(fields: &ToolCallUpdateFields, cwd: &Path) -> Option<String> {
    match fields.kind {
        Some(ToolKind::Execute) => {
            let command = fields.raw_input.as_ref().and_then(input_command)?;
            let command = command.lines().map(str::trim).find(|line| !line.is_empty())?;
            Some(format!("run: {}", mask_secrets(command)))
        }
        Some(kind @ (ToolKind::Edit | ToolKind::Delete | ToolKind::Move | ToolKind::Read)) => {
            let verb = match kind {
                ToolKind::Edit => "edit",
                ToolKind::Delete => "delete",
                ToolKind::Move => "move",
                _ => "read",
            };
            let named = display_named_paths(fields);
            if kind == ToolKind::Move
                && let Some(destination) = named.iter().find(|named| named.destination)
            {
                let source = location_paths(fields)
                    .into_iter()
                    .next()
                    .or_else(|| named.iter().find(|named| !named.destination).map(|named| named.path.clone()));
                if let Some(source) = source {
                    return Some(format!("move: {} → {}", display_path(&source, cwd), display_path(&destination.path, cwd)));
                }
            }
            let mut paths = location_paths(fields);
            if paths.is_empty() {
                paths = named.into_iter().map(|named| named.path).collect();
            }
            paths_headline(Some(verb), paths, cwd)
        }
        // Any other kind (or none) still names its files in `locations` when it touches any: those are
        // typed file locations, so naming them is reading the request, not guessing at its raw input.
        _ => paths_headline(None, location_paths(fields), cwd),
    }
}

/// The paths a headline names: at most three in full, then a count of the rest.
fn paths_headline(verb: Option<&str>, paths: Vec<PathBuf>, cwd: &Path) -> Option<String> {
    let shown: Vec<String> = dedup(paths).iter().map(|path| display_path(path, cwd)).filter(|shown| !shown.is_empty()).collect();
    let named = match shown.len() {
        0 => return None,
        1..=3 => shown.join(", "),
        _ => format!("{} and {} more", shown[..3].join(", "), shown.len() - 3),
    };
    Some(match verb {
        Some(verb) => format!("{verb}: {named}"),
        None => named,
    })
}

/// A raw-input path as a headline may show it.
struct DisplayPath {
    path: PathBuf,
    destination: bool,
}

/// The paths a request's raw input names that a headline may show. Display is stricter than the
/// workspace check's reading: a multi-line string is content, and a non-`file:` URI is not a file this
/// request touches, so neither is ever named as one. A `file:` URI shows as the path it names.
fn display_named_paths(fields: &ToolCallUpdateFields) -> Vec<DisplayPath> {
    fields
        .raw_input
        .as_ref()
        .map(input_paths)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|named| {
            let text = named.text.trim();
            if text.is_empty() || text.contains(['\n', '\r']) {
                return None;
            }
            let path = match text.split_once("://") {
                Some((scheme, rest)) if scheme.eq_ignore_ascii_case("file") => {
                    // `file:///repo/x` and `file://localhost/repo/x` name `/repo/x`; any other host is a
                    // network location a headline should not flatten into a local path.
                    let rest = rest.strip_prefix("localhost/").map(|rest| format!("/{rest}")).unwrap_or_else(|| rest.to_string());
                    if !rest.starts_with('/') {
                        return None;
                    }
                    PathBuf::from(rest)
                }
                Some(_) => return None,
                None => PathBuf::from(text.strip_prefix("file:").unwrap_or(text)),
            };
            (!path.as_os_str().is_empty()).then_some(DisplayPath { path, destination: named.destination })
        })
        .collect()
}

/// The paths a request's `locations` name, in order.
fn location_paths(fields: &ToolCallUpdateFields) -> Vec<PathBuf> {
    fields.locations.iter().flatten().map(|location| location.path.clone()).filter(|path| !path.as_os_str().is_empty()).collect()
}

fn dedup(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen: Vec<PathBuf> = Vec::new();
    for path in paths {
        if !seen.contains(&path) {
            seen.push(path);
        }
    }
    seen
}

/// A path as a headline shows it: workspace-relative inside `cwd`, absolute outside it. Display only —
/// no symlink resolution, so a path through a link still reads as the agent named it; a `..` climb is
/// left as written rather than resolved into a place the agent did not name.
fn display_path(path: &Path, cwd: &Path) -> String {
    let shown = if path.is_absolute() {
        relative_to(path, cwd).unwrap_or_else(|| path.to_path_buf())
    } else {
        path.strip_prefix(".").unwrap_or(path).to_path_buf()
    };
    let shown = if shown.is_absolute() {
        shown.to_string_lossy().replace('\\', "/")
    } else {
        shown.components().map(|component| component.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
    };
    // A headline is one line: a control character in a file name (a newline is legal on Unix) reads as a space.
    shown.chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
}

/// `path` relative to `cwd`, trying `cwd` as written and canonicalized (a symlinked workspace root
/// still relativizes). `None` when the path is the workspace itself or outside it.
fn relative_to(path: &Path, cwd: &Path) -> Option<PathBuf> {
    let relative = |root: &Path| path.strip_prefix(root).ok().filter(|rest| rest.components().next().is_some()).map(Path::to_path_buf);
    relative(cwd).or_else(|| cwd.canonicalize().ok().and_then(|root| relative(&root)))
}

/// The command a tool's input runs: a `command`/`cmd` string, or an argv array quoted word by word, at
/// the top level or one wrapper down (`raw`, `input`, `arguments`, …), as agents spell it.
fn input_command(input: &Value) -> Option<String> {
    fn command_in(record: &serde_json::Map<String, Value>) -> Option<String> {
        for key in ["command", "cmd"] {
            match record.get(key) {
                Some(Value::String(text)) if !text.trim().is_empty() => return Some(text.clone()),
                Some(Value::Array(words)) if !words.is_empty() => {
                    let words: Vec<String> = words.iter().map(|word| shell_quote(&word_text(word))).collect();
                    return Some(words.join(" "));
                }
                _ => {}
            }
        }
        None
    }
    let record = input.as_object()?;
    command_in(record).or_else(|| {
        ["raw", "raw_input", "rawInput", "input", "arguments", "args", "params", "metadata"]
            .iter()
            .filter_map(|key| record.get(*key).and_then(Value::as_object))
            .find_map(command_in)
    })
}

fn word_text(word: &Value) -> String {
    match word {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// One argv word as the shell would need it typed: quoted when it holds a space or a shell character.
fn shell_quote(word: &str) -> String {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | ':' | '=' | '+' | '@' | '%' | ',' | '~' | '^'))
    {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// Display text with secret-looking values masked: the redaction diagnostics already use (query values
/// and long opaque tokens), plus secret-named assignments (`API_KEY=…`) and bearer tokens, which a
/// headline must never surface.
fn mask_secrets(text: &str) -> String {
    let redacted = crate::account_auth::redact(text);
    let mut out: Vec<String> = Vec::new();
    let mut mask_next = false;
    for word in redacted.split(' ') {
        if mask_next {
            // Keep the punctuation that closed the value (`Bearer sekret'` masks to `Bearer [redacted]'`).
            let suffix: String = word.chars().rev().take_while(|c| matches!(c, '\'' | '"' | ',' | ';' | ')' | ']' | '}')).collect();
            out.push(format!("[redacted]{}", suffix.chars().rev().collect::<String>()));
            mask_next = false;
            continue;
        }
        mask_next = word.trim_start_matches(['\'', '"']).trim_end_matches(':').eq_ignore_ascii_case("bearer");
        match word.split_once('=') {
            Some((name, _)) if is_secret_name(name) => out.push(format!("{name}=[redacted]")),
            _ => out.push(word.to_string()),
        }
    }
    out.join(" ")
}

/// An assignment name that marks its value as a secret: `API_KEY`, `--auth-token`, `DB_PASSWORD`. Only a
/// plain name counts — a URL's `?token=` is the redaction above's business, not an assignment's.
fn is_secret_name(name: &str) -> bool {
    let name = name.trim_start_matches(['-', '\'', '"']);
    let plain = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
    plain
        && ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "AUTH", "CREDENTIAL"]
            .iter()
            .any(|part| name.to_ascii_uppercase().contains(part))
}

/// `text` cut to at most `limit` grapheme clusters, with an ellipsis when cut: a cluster (a ZWJ emoji,
/// a combining mark) is never split.
fn truncate_graphemes(text: &str, limit: usize) -> String {
    use unicode_segmentation::UnicodeSegmentation;
    let mut clusters = text.graphemes(true);
    let kept: String = clusters.by_ref().take(limit).collect();
    if clusters.next().is_some() { format!("{kept}…") } else { kept }
}

#[cfg(test)]
#[path = "permission_tests.rs"]
mod tests;

/// A structured exit-plan request: the agent asks, through a permission
/// request of kind `switch_mode`, whether to leave its native plan mode
/// and implement. Shown as a user question in the exact form presented
/// (the provider's title and option labels), marked `koko_plan_exit` so
/// the daemon can tell an approval of this form from any other answer.
/// A malformed form (duplicate option ids or labels, no single approval
/// option, fewer than two options) is never guessed at: it is shown
/// unmarked and answered cancelled, so the agent keeps planning.
pub(crate) struct PlanExitAsk {
    tool_call_id: String,
    question: String,
    options: Vec<(String, String)>,
    approve_id: Option<String>,
}

impl PlanExitAsk {
    pub(crate) fn parse(request: &agent_client_protocol::schema::v1::RequestPermissionRequest) -> Option<Self> {
        if request.tool_call.fields.kind != Some(ToolKind::SwitchMode) {
            return None;
        }
        let question = request
            .tool_call
            .fields
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or("Start implementing this plan?")
            .to_string();
        let options: Vec<(String, String)> = request
            .options
            .iter()
            .map(|option| {
                let label = if option.name.trim().is_empty() { option.option_id.to_string() } else { option.name.trim().to_string() };
                (option.option_id.to_string(), label)
            })
            .collect();
        let mut ids = std::collections::HashSet::new();
        let mut labels = std::collections::HashSet::new();
        let well_formed = options.len() >= 2 && options.iter().all(|(id, label)| ids.insert(id.as_str()) && labels.insert(label.as_str()));
        // The approval option is the one the provider named for proceeding,
        // else its single allow-once option. Anything else is a guess.
        let named: Vec<&str> = options.iter().map(|(id, _)| id.as_str()).filter(|id| *id == "proceed").collect();
        let allows: Vec<&str> = request
            .options
            .iter()
            .filter(|option| option.kind == PermissionOptionKind::AllowOnce)
            .map(|option| option.option_id.0.as_ref())
            .collect();
        let approve_id = if !well_formed {
            None
        } else if let [only] = named.as_slice() {
            Some((*only).to_string())
        } else if named.is_empty() {
            match allows.as_slice() {
                [only] => Some((*only).to_string()),
                _ => None,
            }
        } else {
            None
        };
        Some(Self { tool_call_id: request.tool_call.tool_call_id.to_string(), question, options, approve_id })
    }

    pub(crate) fn card(&self, request_id: String) -> crate::DriverEvent {
        let options: Vec<Value> = self.options.iter().map(|(_, label)| json!({ "label": label })).collect();
        let mut input = json!({ "questions": [{ "question": self.question, "options": options, "multiSelect": false }] });
        if let Some(approve_id) = &self.approve_id {
            input["koko_plan_exit"] = json!({
                "approve_option_id": approve_id,
                "options": self.options.iter().map(|(id, label)| json!({ "id": id, "label": label })).collect::<Vec<_>>(),
            });
        }
        crate::DriverEvent::PermissionRequest {
            request_id,
            tool_call_id: Some(self.tool_call_id.clone()),
            tool_name: "AskUserQuestion".into(),
            input,
            summary: self.question.clone(),
            suggestions: vec![],
        }
    }

    pub(crate) fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
        if self.approve_id.is_none() {
            return cancelled;
        }
        let Some(ApprovalDecision::Submit { response }) = decision else { return cancelled };
        let answer = match response.pointer("/answers").and_then(|answers| answers.get(&self.question)) {
            Some(Value::String(answer)) => answer.trim().to_string(),
            Some(Value::Array(answers)) if answers.len() == 1 => answers[0].as_str().unwrap_or_default().trim().to_string(),
            _ => return cancelled,
        };
        // The card answers with a label, so a label wins over another
        // option's id: an option labelled with the approval id must not
        // select the approval option instead of itself.
        let chosen = self.options.iter().find(|(_, label)| *label == answer).or_else(|| self.options.iter().find(|(id, _)| *id == answer));
        match chosen {
            Some((id, _)) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
            None => cancelled,
        }
    }
}
