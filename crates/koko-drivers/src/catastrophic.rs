//! Recursive deletes no mode may run unasked (#746).
//!
//! Full access lets an agent run commands without a prompt. One kind of
//! command keeps a prompt anyway: a recursive delete whose target, once
//! `cd`, `~`, `$HOME`, globs and nested shells are followed, is a
//! filesystem or drive root, a system directory, a user's home or one of
//! its key folders, or the workspace itself or a folder that contains it.
//! A path mistake there (an encoded or cross-platform path landing on a
//! root, a `cd` that failed before `rm -rf *`) is mass data loss, so the
//! person sees the resolved target and confirms it once.
//!
//! Everything else stays unprompted: deletes inside the workspace, in temp
//! folders, in ordinary folders elsewhere, and deletes that are not
//! recursive. A target this module can't resolve (an unknown variable, a
//! glob in the middle of a path) is not treated as catastrophic: the check
//! is a guard for plain mistakes, not a sandbox, and it is not meant to nag.
//!
//! Two kinds of target are refused outright instead of held, because
//! holding them would mean guessing what they name (owner decision on
//! #746): a cross-platform drive spelling (`/mnt/c/`, `/c/` in a Windows
//! scope, `/cygdrive/c`) that would land on a catastrophic folder if it
//! meant the drive, and a bare wildcard (`rm -rf *`) whose working
//! directory is unknown, so it could mean a protected root. An ordinary
//! POSIX one-letter folder (`/c` in a POSIX scope) is not a drive and
//! stays ordinary.

/// Where a command runs, for resolving its targets.
#[derive(Clone, Debug, Default)]
pub struct DeleteScope {
    /// The shell's working directory when the command starts.
    pub cwd: String,
    /// The user's home directory.
    pub home: Option<String>,
    /// The workspace (the thread's folder): it and every folder that holds it are catastrophic targets.
    pub workspace: Option<String>,
}

/// What a recursive delete in a command needs before it may run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeleteVerdict {
    /// Hold for a one-time confirmation on this computer, naming the
    /// resolved catastrophic target.
    Hold(String),
    /// Refuse outright: the target as typed is ambiguous and could mean a
    /// catastrophic folder, so Koko does not guess which one.
    Reject(String),
}

/// The verdict for the first catastrophic or ambiguous recursive delete in
/// `command`, or `None` when it deletes nothing protected.
pub fn delete_verdict(command: &str, scope: &DeleteScope) -> Option<DeleteVerdict> {
    let platform = Platform::of(scope);
    let cwd = resolve(&scope.cwd, None, scope, platform);
    let home = scope.home.as_deref().and_then(|home| resolve(home, None, scope, platform));
    let workspace = scope.workspace.as_deref().and_then(|workspace| resolve(workspace, None, scope, platform));
    let guard = Guard { home, workspace };
    scan(command, cwd, None, scope, &guard, platform, 0)
}

/// Which path world the scope's own folders live in, read from their
/// spelling: the daemon's folders are native paths, so a drive spelling
/// means Windows and a leading slash means POSIX. It decides whether
/// `/c` is a drive spelling or an ordinary one-letter folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Platform {
    Windows,
    Posix,
    Unknown,
}

impl Platform {
    fn of(scope: &DeleteScope) -> Self {
        for raw in [Some(scope.cwd.as_str()), scope.home.as_deref(), scope.workspace.as_deref()].into_iter().flatten() {
            if looks_like_drive(raw) || raw.starts_with("\\\\") {
                return Platform::Windows;
            }
            if raw.starts_with('/') {
                return Platform::Posix;
            }
        }
        Platform::Unknown
    }
}

/// The key of a driver notice's `data` that names a call held for confirmation: `{ tool_call_id, target }`.
/// The daemon reads it so Full access does not answer that call's permission request for the person.
pub const NOTICE_KEY: &str = "catastrophic_delete";

/// The text a confirmation shows for `target`.
pub fn confirmation_reason(target: &str) -> String {
    format!(
        "This command recursively deletes {target}. Koko asks before deleting a root, system, home or workspace folder, even in Full access."
    )
}

/// The text a refusal shows for an ambiguous `spelling`, as typed.
pub fn rejection_reason(spelling: &str) -> String {
    format!(
        "Koko refused this recursive delete: {spelling} is ambiguous and could mean a root, system, home or workspace folder. Use the explicit native path of the folder you mean, or delete a named subfolder."
    )
}

/// The command a tool's input runs: a `command`/`cmd` string, or an argv array quoted word by word, at
/// the top level or one wrapper down (`raw`, `input`, `arguments`, ...), as agents spell it. An ACP
/// permission card wraps the agent's raw input under `raw`, so the daemon reads the command through
/// this same extraction instead of only a top-level `command`.
pub fn command_from_input(input: &serde_json::Value) -> Option<String> {
    fn command_in(record: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
        for key in ["command", "cmd"] {
            match record.get(key) {
                Some(serde_json::Value::String(text)) if !text.trim().is_empty() => return Some(text.clone()),
                Some(serde_json::Value::Array(words)) if !words.is_empty() => {
                    let words: Vec<String> = words.iter().map(|word| shell_quote(&word_text(word))).collect();
                    return Some(words.join(" "));
                }
                _ => {}
            }
        }
        None
    }
    match input {
        serde_json::Value::String(text) if !text.trim().is_empty() => Some(text.clone()),
        serde_json::Value::Array(words) if !words.is_empty() => {
            Some(words.iter().map(|word| shell_quote(&word_text(word))).collect::<Vec<_>>().join(" "))
        }
        serde_json::Value::Object(record) => command_in(record).or_else(|| {
            ["raw", "raw_input", "rawInput", "input", "arguments", "args", "params", "parameters", "metadata", "tool_input", "toolInput"]
                .iter()
                .filter_map(|key| record.get(*key))
                .find_map(command_from_input)
        }),
        _ => None,
    }
}

fn word_text(word: &serde_json::Value) -> String {
    match word {
        serde_json::Value::String(text) => text.clone(),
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

/// System directories, by their path below the root, compared without case.
const UNIX_SYSTEM: &[&str] = &[
    "bin",
    "boot",
    "dev",
    "etc",
    "lib",
    "lib32",
    "lib64",
    "libx32",
    "opt",
    "proc",
    "root",
    "run",
    "sbin",
    "srv",
    "sys",
    "usr",
    "var",
    "home",
    "users",
    "system",
    "library",
    "applications",
    "private",
    "volumes",
    "mnt",
    "media",
    "snap",
    "nix",
    "usr/bin",
    "usr/lib",
    "usr/lib64",
    "usr/local",
    "usr/sbin",
    "usr/share",
    "usr/include",
    "var/lib",
    "var/log",
    "private/etc",
    "private/var",
    "system/library",
    "system/applications",
];

/// Folders below a drive root, compared without case.
const WINDOWS_SYSTEM: &[&str] =
    &["windows", "windows/system32", "program files", "program files (x86)", "programdata", "users", "users/public", "users/default"];

/// Folders that hold every user's home: `/home/<user>`, `/Users/<user>`, `C:\Users\<user>`.
const USER_ROOTS: &[&str] = &["home", "users"];

/// Folders directly in the home directory whose loss is as bad as losing the home.
const HOME_KEY_DIRS: &[&str] = &[
    "desktop",
    "documents",
    "downloads",
    "pictures",
    "music",
    "movies",
    "videos",
    "library",
    "appdata",
    "onedrive",
    ".ssh",
    ".gnupg",
    ".config",
    ".local",
    ".aws",
    ".kube",
];

/// The deepest nesting of `sh -c`, `cmd /c` and `eval` that is followed.
const MAX_DEPTH: usize = 4;

/// An absolute path: a drive (`c:`, lowercase) or the POSIX root, and its parts.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Abs {
    drive: Option<String>,
    parts: Vec<String>,
}

impl Abs {
    fn is_root(&self) -> bool {
        self.parts.is_empty()
    }

    /// The parts as one lowercase `/`-joined key.
    fn key(&self) -> String {
        self.parts.iter().map(|part| part.to_lowercase()).collect::<Vec<_>>().join("/")
    }

    /// Whether `self` is `other` or a folder that holds it. Compared without case: a needless prompt on a
    /// case-sensitive filesystem is cheaper than a missed one on a case-insensitive one.
    fn holds(&self, other: &Abs) -> bool {
        self.drive == other.drive
            && self.parts.len() <= other.parts.len()
            && self.parts.iter().zip(&other.parts).all(|(a, b)| a.eq_ignore_ascii_case(b))
    }

    fn display(&self) -> String {
        match &self.drive {
            Some(drive) => format!("{}\\{}", drive.to_uppercase(), self.parts.join("\\")),
            None => format!("/{}", self.parts.join("/")),
        }
    }
}

struct Guard {
    home: Option<Abs>,
    workspace: Option<Abs>,
}

impl Guard {
    fn catastrophic(&self, path: &Abs) -> bool {
        if path.is_root() {
            return true;
        }
        let key = path.key();
        let system = match path.drive {
            Some(_) => WINDOWS_SYSTEM,
            None => UNIX_SYSTEM,
        };
        if system.contains(&key.as_str()) {
            return true;
        }
        if path.parts.len() == 2 && USER_ROOTS.contains(&path.parts[0].to_lowercase().as_str()) {
            return true;
        }
        if let Some(home) = &self.home {
            if path.holds(home) {
                return true;
            }
            if path.parts.len() == home.parts.len() + 1
                && home.holds(path)
                && HOME_KEY_DIRS.contains(&path.parts[home.parts.len()].to_lowercase().as_str())
            {
                return true;
            }
        }
        self.workspace.as_ref().is_some_and(|workspace| path.holds(workspace))
    }
}

/// A word of a command line, or a break between two commands.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Word(String),
    Break,
}

/// Split a command line into words and command breaks (`;`, `&&`, `||`, `|`, `&`, newlines, parentheses,
/// backticks and `$(`). Quotes group; a backslash escapes only a space or a quote, and never in a drive path,
/// so Windows paths keep their separators.
fn tokenize(command: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut chars = command.chars().peekable();
    let flush = |tokens: &mut Vec<Token>, word: &mut String, in_word: &mut bool| {
        if *in_word {
            tokens.push(Token::Word(std::mem::take(word)));
            *in_word = false;
        }
    };
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                in_word = true;
                for next in chars.by_ref() {
                    if next == '\'' {
                        break;
                    }
                    word.push(next);
                }
            }
            '"' => {
                in_word = true;
                while let Some(next) = chars.next() {
                    match next {
                        '"' => break,
                        // `"C:\Users\ada\"` ends on a separator, not an escaped quote: in a drive path a
                        // backslash is a separator, as `cmd` and PowerShell read it.
                        '\\' if looks_like_drive(&word) => word.push(next),
                        '\\' if matches!(chars.peek(), Some('"' | '\\' | '$' | '`')) => word.push(chars.next().unwrap_or_default()),
                        _ => word.push(next),
                    }
                }
            }
            // `C:\ ` is a drive root, not an escaped space.
            '\\' if !looks_like_drive(&word) && matches!(chars.peek(), Some(next) if next.is_whitespace() || "'\"".contains(*next)) => {
                in_word = true;
                word.push(chars.next().unwrap_or_default());
            }
            '$' if chars.peek() == Some(&'(') => {
                chars.next();
                flush(&mut tokens, &mut word, &mut in_word);
                tokens.push(Token::Break);
            }
            ';' | '&' | '|' | '\n' | '\r' | '(' | ')' | '`' => {
                flush(&mut tokens, &mut word, &mut in_word);
                if tokens.last() != Some(&Token::Break) {
                    tokens.push(Token::Break);
                }
            }
            c if c.is_whitespace() => flush(&mut tokens, &mut word, &mut in_word),
            c => {
                in_word = true;
                word.push(c);
            }
        }
    }
    flush(&mut tokens, &mut word, &mut in_word);
    tokens
}

/// Whether a word so far is a Windows drive path (`C:`, `C:\Users`), where a backslash is a separator.
fn looks_like_drive(word: &str) -> bool {
    let bytes = word.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn scan(
    command: &str,
    mut cwd: Option<Abs>,
    mut cwd_ambiguous: Option<String>,
    scope: &DeleteScope,
    guard: &Guard,
    platform: Platform,
    depth: usize,
) -> Option<DeleteVerdict> {
    if depth > MAX_DEPTH {
        return None;
    }
    let tokens = tokenize(command);
    for segment in tokens.split(|token| *token == Token::Break) {
        let words: Vec<&str> = segment
            .iter()
            .filter_map(|token| match token {
                Token::Word(word) => Some(word.as_str()),
                Token::Break => None,
            })
            .collect();
        let words = strip_prefixes(&words);
        let Some((first, args)) = words.split_first() else { continue };
        let name = program(first);
        match name.as_str() {
            // `popd` returns to a folder this scan never saw, and `cd -` to the
            // previous one: the folder is unknown from here, so a bare
            // wildcard after either is refused instead of read against the
            // folder before it.
            "popd" => {
                cwd = None;
                cwd_ambiguous = None;
            }
            "cd" | "chdir" | "pushd" | "set-location" | "sl" => {
                let back = args.contains(&"-");
                let target = args.iter().find(|arg| !arg.starts_with('-') && !arg.eq_ignore_ascii_case("/d"));
                // Changing into a cross-platform drive spelling leaves the folder ambiguous:
                // a wildcard delete there is refused below, not resolved onto the drive.
                cwd_ambiguous = target.and_then(|target| compat_drive_spelling(target, platform).map(|_| (*target).to_string()));
                cwd = match (back, target) {
                    (true, _) => None,
                    // `pushd` with no folder swaps with the stack top, which is unknown here.
                    (false, None) if name == "pushd" => None,
                    (false, None) => resolve("~", cwd.as_ref(), scope, platform),
                    (false, Some(target)) => match compat_drive_spelling(target, platform) {
                        Some(mapped) => resolve(&mapped, cwd.as_ref(), scope, platform),
                        None => resolve(target, cwd.as_ref(), scope, platform),
                    },
                };
            }
            "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish" => {
                let script = args.iter().position(|arg| arg.starts_with('-') && !arg.starts_with("--") && arg.contains('c'));
                if let Some(script) = script.and_then(|index| args.get(index + 1))
                    && let Some(target) = scan(script, cwd.clone(), cwd_ambiguous.clone(), scope, guard, platform, depth + 1)
                {
                    return Some(target);
                }
            }
            "cmd" => {
                let start = args.iter().position(|arg| arg.eq_ignore_ascii_case("/c") || arg.eq_ignore_ascii_case("/k"));
                if let Some(start) = start
                    && let Some(target) =
                        scan(&rejoin(&args[start + 1..]), cwd.clone(), cwd_ambiguous.clone(), scope, guard, platform, depth + 1)
                {
                    return Some(target);
                }
            }
            "powershell" | "pwsh" => {
                let start = args.iter().position(|arg| {
                    let lower = arg.to_lowercase();
                    lower.len() >= 2 && "-command".starts_with(&lower)
                });
                if let Some(start) = start
                    && let Some(target) =
                        scan(&rejoin(&args[start + 1..]), cwd.clone(), cwd_ambiguous.clone(), scope, guard, platform, depth + 1)
                {
                    return Some(target);
                }
            }
            "eval" | "invoke-expression" | "iex" => {
                if let Some(target) = scan(&rejoin(args), cwd.clone(), cwd_ambiguous.clone(), scope, guard, platform, depth + 1) {
                    return Some(target);
                }
            }
            _ => {
                for target in recursive_targets(&name, args) {
                    // Brace expansion names several targets at once: `rm -rf {/,/tmp}` and
                    // `rm -rf /{etc,usr}` delete each alternative.
                    for expanded in expand_braces(target) {
                        if let Some(verdict) = classify(&expanded, cwd.as_ref(), cwd_ambiguous.as_deref(), scope, guard, platform) {
                            return Some(verdict);
                        }
                    }
                }
            }
        }
    }
    None
}

/// Words already split once, joined back into one command line for a nested shell. A word that
/// held spaces (`'C:\Program Files'`) is quoted again, so it stays one target instead of
/// splitting into `C:\Program` and `Files`.
fn rejoin(words: &[&str]) -> String {
    // One word is the whole script (`cmd /c "rd /s /q x"`): it is read as written, like `sh -c`.
    if let [script] = words {
        return (*script).to_string();
    }
    words
        .iter()
        .map(|word| if word.contains(char::is_whitespace) { format!("\"{}\"", word.replace('"', "\\\"")) } else { (*word).to_string() })
        .collect::<Vec<_>>()
        .join(" ")
}

/// One brace group expanded into its alternatives (`/{etc,usr}` is `/etc`
/// and `/usr`), capped so a crafted word cannot fan out. A group with no
/// comma is a literal name and stays as written.
fn expand_braces(target: &str) -> Vec<String> {
    fn expand(text: &str, out: &mut Vec<String>) {
        if out.len() >= 16 {
            return;
        }
        let group = text.find('{').and_then(|open| text[open..].find('}').map(|close| (open, open + close)));
        match group {
            Some((open, close)) if text[open + 1..close].contains(',') && !text[open + 1..close].contains('{') => {
                for alternative in text[open + 1..close].split(',') {
                    expand(&format!("{}{}{}", &text[..open], alternative, &text[close + 1..]), out);
                }
            }
            _ => out.push(text.to_string()),
        }
    }
    let mut out = Vec::new();
    expand(target, &mut out);
    out
}

/// A program's name without its folder, `.exe` or case. A backslash-escaped
/// spelling (`r\m`) is the same program to the shell, so that reading wins
/// when it names a program this module knows.
fn program(word: &str) -> String {
    let plain = |base: &str| {
        let base = base.to_lowercase();
        base.strip_suffix(".exe").map(str::to_string).unwrap_or(base)
    };
    let unescaped = plain(&word.rsplit('/').next().unwrap_or(word).replace('\\', ""));
    const KNOWN: &[&str] = &[
        "rm",
        "del",
        "erase",
        "rd",
        "rmdir",
        "find",
        "cd",
        "chdir",
        "pushd",
        "popd",
        "sh",
        "bash",
        "zsh",
        "dash",
        "ksh",
        "fish",
        "cmd",
        "powershell",
        "pwsh",
        "eval",
        "remove-item",
        "ri",
        "set-location",
        "sl",
        "sudo",
        "doas",
        "env",
        "nohup",
        "time",
        "timeout",
        "xargs",
        "command",
        "builtin",
        "exec",
        "nice",
        "stdbuf",
        "ionice",
        "invoke-expression",
        "iex",
    ];
    if KNOWN.contains(&unescaped.as_str()) {
        return unescaped;
    }
    plain(word.rsplit(['/', '\\']).next().unwrap_or(word))
}

/// The command once leading assignments and wrappers (`sudo`, `env`, `nohup`, `time`, `timeout`, `xargs` and
/// the like) are taken off.
fn strip_prefixes<'a>(words: &[&'a str]) -> Vec<&'a str> {
    let mut rest = words;
    loop {
        let Some((first, tail)) = rest.split_first() else { return Vec::new() };
        if is_assignment(first) {
            rest = tail;
            continue;
        }
        let name = program(first);
        let takes_value: &[&str] = match name.as_str() {
            "sudo" | "doas" => &["-u", "-g", "-U", "-C", "-D", "-h", "-p", "-r", "-t"],
            "env" => &["-u", "-C", "-S"],
            "nice" => &["-n"],
            "xargs" => &["-I", "-n", "-L", "-P", "-d", "-E", "-s"],
            "ionice" => &["-c", "-n", "-p"],
            "stdbuf" => &["-i", "-o", "-e"],
            "timeout" => &["-s", "-k", "--signal", "--kill-after"],
            "command" | "builtin" | "exec" | "nohup" | "time" => &[],
            _ => return rest.to_vec(),
        };
        let mut index = 0;
        while let Some(arg) = tail.get(index) {
            if takes_value.contains(arg) {
                index += 2;
            } else if arg.starts_with('-') || (name == "env" && is_assignment(arg)) {
                index += 1;
            } else {
                break;
            }
        }
        // `timeout` takes its duration before the command.
        if name == "timeout" && tail.get(index).is_some_and(|arg| arg.chars().next().is_some_and(|c| c.is_ascii_digit())) {
            index += 1;
        }
        rest = tail.get(index..).unwrap_or_default();
    }
}

fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !name.starts_with(|c: char| c.is_ascii_digit())
    })
}

/// PowerShell parameters of `Remove-Item` and its aliases, and whether each takes a value.
const POWERSHELL_PARAMETERS: &[(&str, bool)] = &[
    ("-recurse", false),
    ("-force", false),
    ("-confirm", false),
    ("-whatif", false),
    ("-path", true),
    ("-literalpath", true),
    ("-include", true),
    ("-exclude", true),
    ("-filter", true),
    ("-credential", true),
    ("-stream", true),
];

/// The paths `name args` deletes recursively, or nothing when it is not a recursive delete.
fn recursive_targets<'a>(name: &str, args: &[&'a str]) -> Vec<&'a str> {
    match name {
        "rm" | "remove-item" | "ri" | "rmdir" | "rd" | "del" | "erase" => {}
        "find" => return find_targets(args),
        _ => return Vec::new(),
    }
    let windows_flags = matches!(name, "rmdir" | "rd" | "del" | "erase");
    // PowerShell takes a comma list as several paths: `Remove-Item -Recurse C:\, D:\`.
    fn push_targets<'a>(targets: &mut Vec<&'a str>, name: &str, value: &'a str) {
        if matches!(name, "remove-item" | "ri") && value.contains(',') {
            targets.extend(value.split(',').filter(|part| !part.is_empty()));
        } else {
            targets.push(value);
        }
    }
    let mut recursive = false;
    let mut targets = Vec::new();
    let mut options_done = false;
    let mut index = 0;
    while let Some(arg) = args.get(index).copied() {
        index += 1;
        if options_done {
            push_targets(&mut targets, name, arg);
            continue;
        }
        if arg == "--" {
            options_done = true;
            continue;
        }
        let lower = arg.to_lowercase();
        if windows_flags && lower.len() == 2 && lower.starts_with('/') && lower.as_bytes()[1].is_ascii_alphabetic() {
            recursive |= lower == "/s";
            continue;
        }
        if let Some(rest) = lower.strip_prefix("--") {
            recursive |= rest == "recursive";
            continue;
        }
        if lower.starts_with('-') && lower.len() > 1 {
            // A PowerShell parameter with its value attached (`-LiteralPath:C:\`, `-Recurse:$true`).
            if let Some((param, value)) = arg.split_once(':')
                && param.len() >= 3
                && let Some((full, _)) = POWERSHELL_PARAMETERS.iter().find(|(full, _)| full.starts_with(&param.to_lowercase()))
            {
                if *full == "-recurse" {
                    recursive |= !matches!(value.to_lowercase().as_str(), "$false" | "false" | "0");
                }
                if matches!(*full, "-path" | "-literalpath") {
                    push_targets(&mut targets, name, value);
                }
                continue;
            }
            // A PowerShell parameter, by any unambiguous prefix of three letters or more (`-Rec`, `-Recurse`).
            let parameter = (lower.len() >= 3).then(|| POWERSHELL_PARAMETERS.iter().find(|(full, _)| full.starts_with(&lower))).flatten();
            match parameter {
                Some((full, takes_value)) => {
                    recursive |= *full == "-recurse";
                    if *takes_value {
                        if matches!(*full, "-path" | "-literalpath")
                            && let Some(path) = args.get(index)
                        {
                            push_targets(&mut targets, name, path);
                        }
                        index += 1;
                    }
                }
                // POSIX short options, combined or not: `-r`, `-R`, `-rf`, `-fR`.
                None => recursive |= lower.contains('r'),
            }
            continue;
        }
        push_targets(&mut targets, name, arg);
    }
    if recursive { targets } else { Vec::new() }
}

/// The start points of a `find` that deletes everything it walks: `-delete`, or `-exec rm -r…`, with nothing
/// that filters what it finds (`-name`, `-type`, `-mtime` and the like leave the tree itself standing).
fn find_targets<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let starts: Vec<&str> = args.iter().copied().take_while(|arg| !arg.starts_with('-') && *arg != "(" && *arg != "!").collect();
    let mut deletes = false;
    let mut index = starts.len();
    while let Some(arg) = args.get(index).copied() {
        index += 1;
        match arg {
            "-delete" => deletes = true,
            "-depth" | "-xdev" | "-mount" | "-L" | "-H" | "-P" => {}
            "-mindepth" | "-maxdepth" => index += 1,
            "-exec" | "-execdir" | "-ok" | "-okdir" => {
                let end =
                    args[index..].iter().position(|arg| *arg == ";" || *arg == "\\;" || *arg == "+").map_or(args.len(), |end| index + end);
                let command = &args[index..end];
                if command.first().is_some_and(|first| program(first) == "rm")
                    && !recursive_targets("rm", &command[1..].iter().copied().chain(["{}"]).collect::<Vec<_>>()).is_empty()
                {
                    deletes = true;
                }
                index = end + 1;
            }
            _ => return Vec::new(),
        }
    }
    match (deletes, starts.is_empty()) {
        (false, _) => Vec::new(),
        (true, true) => vec!["."],
        (true, false) => starts,
    }
}

/// The verdict for one recursive-delete `target`: refused when it is ambiguous and could mean a
/// catastrophic folder, held when it plainly names one, and nothing when it is ordinary.
fn classify(
    target: &str,
    cwd: Option<&Abs>,
    cwd_ambiguous: Option<&str>,
    scope: &DeleteScope,
    guard: &Guard,
    platform: Platform,
) -> Option<DeleteVerdict> {
    // A bare wildcard with no known folder to run in could empty a protected root: refuse it
    // instead of guessing. The same goes for `~` when no home is known.
    if cwd.is_none() && unresolved_wildcard(target) {
        return Some(DeleteVerdict::Reject(target.to_string()));
    }
    if scope.home.is_none() && target.starts_with('~') && !target.starts_with("~+") && !target.starts_with("~-") {
        return Some(DeleteVerdict::Reject(target.to_string()));
    }
    // The previous folder is never known here: `~-` and `$OLDPWD` could be a
    // protected root, and a current-folder spelling with no known folder is
    // the bare wildcard case above.
    let lower = target.to_lowercase();
    if target.starts_with("~-")
        || lower.starts_with("$oldpwd")
        || lower.starts_with("${oldpwd}")
        || (cwd.is_none()
            && (target.starts_with("~+") || lower.starts_with("$pwd") || lower.starts_with("${pwd}") || lower.starts_with("%cd%")))
    {
        return Some(DeleteVerdict::Reject(target.to_string()));
    }
    // A cross-platform drive spelling is never resolved onto the drive and held. When the drive
    // it could mean is catastrophic, the spelling itself is refused; when it could only mean an
    // ordinary folder, the target is read as written below.
    if let Some(mapped) = compat_drive_spelling(target, platform)
        && let Some(path) = resolve(&mapped, cwd, scope, platform)
        && guard.catastrophic(&path)
    {
        return Some(DeleteVerdict::Reject(target.to_string()));
    }
    let path = resolve(target, cwd, scope, platform)?;
    if !guard.catastrophic(&path) {
        return None;
    }
    // A relative target inside a folder reached through an ambiguous spelling inherits the
    // ambiguity: `cd /mnt/c && rm -rf *` is refused like `rm -rf /mnt/c/`.
    let relative = !target.starts_with(['/', '\\', '~', '$', '%']) && !looks_like_drive(target);
    if relative && let Some(spelling) = cwd_ambiguous {
        return Some(DeleteVerdict::Reject(spelling.to_string()));
    }
    Some(DeleteVerdict::Hold(path.display()))
}

/// A wildcard target that means the folder it runs in, or a folder above it: `*`, `./*`, `.*`,
/// `../*`. Only the running folder gives it a meaning, so with that unknown it is ambiguous.
fn unresolved_wildcard(target: &str) -> bool {
    if target.starts_with(['/', '\\', '~', '$', '%']) || looks_like_drive(target) {
        return false;
    }
    let pieces: Vec<&str> = target.split(['/', '\\']).filter(|piece| !piece.is_empty()).collect();
    !pieces.is_empty()
        && pieces.iter().any(|piece| is_glob(piece))
        && pieces.iter().all(|piece| *piece == "." || *piece == ".." || is_glob(piece))
}

/// Resolve `word` against `cwd`, following `~`, `$HOME` and its Windows forms, and dropping trailing globs
/// (`dir/*` deletes what `dir` holds). `None` when the path can't be known. Cross-platform drive
/// spellings are not resolved here: `classify` refuses the dangerous ones and reads the rest as
/// written, so an ordinary POSIX folder never becomes a drive.
fn resolve(word: &str, cwd: Option<&Abs>, scope: &DeleteScope, platform: Platform) -> Option<Abs> {
    let home = scope.home.as_deref();
    let mut text = word.to_string();
    // Spellings whose folder is fixed by the scope itself: the home, the
    // current folder (`~+`, `$PWD`, `%CD%`), another user's home (`~ana`,
    // beside this user's home), and the Windows system drive and folder.
    let drive = cwd.and_then(|cwd| cwd.drive.clone()).or_else(|| {
        [home, scope.workspace.as_deref()].into_iter().flatten().find(|raw| looks_like_drive(raw)).map(|raw| raw[..2].to_lowercase())
    });
    let mut substituted = false;
    for (prefix, replacement) in [
        ("~", home.map(str::to_string)),
        ("$HOME", home.map(str::to_string)),
        ("${HOME}", home.map(str::to_string)),
        ("%USERPROFILE%", home.map(str::to_string)),
        ("$env:USERPROFILE", home.map(str::to_string)),
        ("$env:HOME", home.map(str::to_string)),
        ("~+", cwd.map(|cwd| cwd.display())),
        ("$PWD", cwd.map(|cwd| cwd.display())),
        ("${PWD}", cwd.map(|cwd| cwd.display())),
        ("%CD%", cwd.map(|cwd| cwd.display())),
        ("%SystemDrive%", drive.as_ref().map(|drive| format!("{drive}\\"))),
        ("$env:SystemDrive", drive.as_ref().map(|drive| format!("{drive}\\"))),
        ("%windir%", drive.as_ref().map(|drive| format!("{drive}\\Windows"))),
        ("%SystemRoot%", drive.as_ref().map(|drive| format!("{drive}\\Windows"))),
        ("$env:windir", drive.as_ref().map(|drive| format!("{drive}\\Windows"))),
        ("$env:SystemRoot", drive.as_ref().map(|drive| format!("{drive}\\Windows"))),
    ] {
        let rest_at = prefix.len();
        let head = text.get(..rest_at);
        let rest = text.get(rest_at..);
        if let (Some(head), Some(rest)) = (head, rest)
            && head.eq_ignore_ascii_case(prefix)
            && rest.chars().next().is_none_or(|c| c == '/' || c == '\\')
        {
            text = format!("{}{rest}", replacement?);
            substituted = true;
            break;
        }
    }
    if !substituted && text.starts_with('~') && text.len() > 1 {
        // `~ana` is ana's home: beside this user's home, except root's.
        let user_end = text.find(['/', '\\']).unwrap_or(text.len());
        let user = &text[1..user_end];
        if !user.is_empty() && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
            let home = home?;
            let base = if user.eq_ignore_ascii_case("root") && platform == Platform::Posix {
                "/root".to_string()
            } else {
                let separator = if home.contains('\\') { '\\' } else { '/' };
                let parent = home.trim_end_matches(['/', '\\']).rsplit_once(separator).map_or("", |(parent, _)| parent);
                // Root's own home (`/root`) sits beside no one: other homes are under `/home`.
                if parent.is_empty() { format!("/home/{user}") } else { format!("{parent}{separator}{user}") }
            };
            text = format!("{base}{}", &text[user_end..]);
        }
    }
    // Any other variable is unknown here.
    if text.contains('$') || text.contains('%') || text.starts_with('~') || text.contains("://") {
        return None;
    }
    // A Windows long path (`\\?\C:\`, `//?/C:/`) is a native spelling, not a cross-platform one:
    // it names its drive plainly, so it resolves and is held like `C:\`. In a POSIX scope it is
    // just an odd folder name and is read as written.
    let text = if platform == Platform::Posix { text } else { long_path_spelling(&text).unwrap_or(text) };
    let bytes = text.as_bytes();
    let (drive, rest, absolute) = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (Some(text[..2].to_lowercase()), &text[2..], true)
    } else if text.starts_with('/') || text.starts_with('\\') {
        (cwd.and_then(|cwd| cwd.drive.clone()), text.as_str(), true)
    } else {
        (cwd.and_then(|cwd| cwd.drive.clone()), text.as_str(), false)
    };
    let mut parts = if absolute { Vec::new() } else { cwd?.parts.clone() };
    let pieces: Vec<&str> = rest.split(['/', '\\']).filter(|piece| !piece.is_empty() && *piece != ".").collect();
    let glob_from = pieces.iter().rposition(|piece| !is_glob(piece)).map_or(0, |last| last + 1);
    if pieces[..glob_from].iter().any(|piece| is_glob(piece)) {
        return None;
    }
    for piece in &pieces[..glob_from] {
        if *piece == ".." {
            parts.pop();
        } else {
            parts.push((*piece).to_string());
        }
    }
    Some(Abs { drive, parts })
}

/// The drive a cross-platform spelling could mean, as `X:` plus the rest, or `None` when `text`
/// is not such a spelling. The forms are the WSL mount `/mnt/c/`, the Cygwin mount
/// `/cygdrive/c`, and the MSYS and Git Bash forms `/c/` and `//c/`. The mount forms are
/// ambiguous in any scope, since a POSIX `/mnt/c` may be a mounted Windows drive or an ordinary
/// folder. The one-letter forms are only drive spellings outside a POSIX scope: on Linux or
/// macOS `/c` is an ordinary top-level folder and is never read as a drive.
fn compat_drive_spelling(text: &str, platform: Platform) -> Option<String> {
    let unified = text.replace('\\', "/");
    let tail = match unified.strip_prefix("/cygdrive/").or_else(|| unified.strip_prefix("/mnt/")) {
        Some(tail) => tail,
        None if platform != Platform::Posix && unified.starts_with('/') => unified.trim_start_matches('/'),
        None => return None,
    };
    let mut chars = tail.chars();
    let letter = chars.next().filter(char::is_ascii_alphabetic)?;
    let after = chars.as_str();
    if !(after.is_empty() || after.starts_with('/')) {
        return None;
    }
    Some(format!("{}:{}", letter.to_ascii_lowercase(), if after.is_empty() { "/" } else { after }))
}

/// A Windows long path as `X:` plus the rest: `\\?\C:\` and `//?/C:/`, and the device form
/// `\\.\C:\`. `None` for anything else.
fn long_path_spelling(text: &str) -> Option<String> {
    let unified = text.replace('\\', "/");
    unified.strip_prefix("//?/").or_else(|| unified.strip_prefix("//./")).filter(|rest| looks_like_drive(rest)).map(str::to_string)
}

fn is_glob(piece: &str) -> bool {
    piece.contains(['*', '?', '['])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unix() -> DeleteScope {
        DeleteScope { cwd: "/home/ana/code/app".into(), home: Some("/home/ana".into()), workspace: Some("/home/ana/code/app".into()) }
    }

    fn windows() -> DeleteScope {
        DeleteScope {
            cwd: r"C:\Users\ana\code\app".into(),
            home: Some(r"C:\Users\ana".into()),
            workspace: Some(r"C:\Users\ana\code\app".into()),
        }
    }

    fn hit(command: &str, scope: &DeleteScope) -> Option<String> {
        match delete_verdict(command, scope) {
            Some(DeleteVerdict::Hold(target)) => Some(target),
            _ => None,
        }
    }

    fn verdict(command: &str, scope: &DeleteScope) -> Option<DeleteVerdict> {
        delete_verdict(command, scope)
    }

    #[test]
    fn roots_system_folders_homes_and_workspace_ancestors_are_caught() {
        let scope = unix();
        for (command, target) in [
            ("rm -rf /", "/"),
            ("rm -rf /*", "/"),
            ("rm -r -f /usr", "/usr"),
            ("sudo rm -Rf /etc", "/etc"),
            ("rm --recursive --force /System/Library", "/System/Library"),
            ("rm -rf ~", "/home/ana"),
            ("rm -rf ~/", "/home/ana"),
            ("rm -rf $HOME/*", "/home/ana"),
            ("rm -rf \"${HOME}/Documents\"", "/home/ana/Documents"),
            ("rm -rf ~/.ssh", "/home/ana/.ssh"),
            ("rm -rf /home/bob", "/home/bob"),
            ("rm -rf /Users/bob", "/Users/bob"),
            ("rm -rf ..", "/home/ana/code"),
            ("rm -rf .", "/home/ana/code/app"),
            ("rm -rf *", "/home/ana/code/app"),
            ("rm -rf /home/ana/code/app/..", "/home/ana/code"),
            ("find / -delete", "/"),
            ("find ~ -mindepth 1 -delete", "/home/ana"),
            ("find ~ -exec rm -rf {} +", "/home/ana"),
        ] {
            assert_eq!(hit(command, &scope).as_deref(), Some(target), "{command}");
        }
    }

    #[test]
    fn ordinary_deletes_stay_unprompted() {
        let scope = unix();
        for command in [
            "rm -rf node_modules",
            "rm -rf ./target dist",
            "rm -rf /tmp/build",
            "rm -rf /tmp",
            "rm -rf /var/tmp/x",
            "rm -rf ~/code/old-project",
            "rm -rf ~/Documents/old",
            "rm -rf /opt/tool/cache",
            "rm -f ~/notes.txt",
            "rm /etc/hosts.bak",
            "rmdir /home/ana/empty",
            "find . -name '*.pyc' -delete",
            "find / -name '*.log' -delete",
            "find ~ -type d -name node_modules -exec rm -rf {} +",
            "find / -name core",
            "rm -rf $BUILD_DIR",
            "rm -rf /home/*/cache",
            "git rm -r --cached .",
            "echo rm -rf /",
            "ls -la /",
        ] {
            assert_eq!(hit(command, &scope), None, "{command}");
        }
    }

    #[test]
    fn directory_changes_and_nested_shells_are_followed() {
        let scope = unix();
        assert_eq!(hit("cd / && rm -rf *", &scope).as_deref(), Some("/"));
        assert_eq!(hit("cd ~; rm -rf ./*", &scope).as_deref(), Some("/home/ana"));
        assert_eq!(hit("cd; rm -rf .", &scope).as_deref(), Some("/home/ana"));
        assert_eq!(hit("cd .. && rm -rf app", &scope).as_deref(), Some("/home/ana/code/app"));
        assert_eq!(hit("cd /tmp && rm -rf *", &scope), None);
        assert_eq!(
            verdict("cd \"$TARGET\" && rm -rf *", &scope),
            Some(DeleteVerdict::Reject("*".into())),
            "a bare wildcard in an unknown folder is refused, not guessed"
        );
        assert_eq!(hit("bash -c 'rm -rf ~'", &scope).as_deref(), Some("/home/ana"));
        assert_eq!(hit("sh -lc \"cd / && rm -rf usr\"", &scope).as_deref(), Some("/usr"));
        assert_eq!(hit("env FOO=1 nohup timeout 30 rm -rf /var", &scope).as_deref(), Some("/var"));
        assert_eq!(hit("echo done; eval 'rm -rf /'", &scope).as_deref(), Some("/"));
        assert_eq!(hit("FOO=bar /bin/rm -rf -- /", &scope).as_deref(), Some("/"));
    }

    #[test]
    fn windows_dialects_and_paths_are_caught() {
        let scope = windows();
        for (command, target) in [
            (r"rd /s /q C:\", r"C:\"),
            (r"rmdir /S /Q C:\Windows", r"C:\Windows"),
            (r"del /f /s /q C:\Users\ana\*", r"C:\Users\ana"),
            (r#"Remove-Item -Recurse -Force "C:\Program Files""#, r"C:\Program Files"),
            (r"Remove-Item -LiteralPath $env:USERPROFILE -Recurse", r"C:\Users\ana"),
            (r"rm -r -fo %USERPROFILE%\Desktop", r"C:\Users\ana\Desktop"),
            (r"ri -Rec D:\", r"D:\"),
            (r#"cmd /c "rd /s /q C:\Users\bob""#, r"C:\Users\bob"),
            (r#"powershell -NoProfile -Command "Remove-Item -Recurse C:\Users\ana\code""#, r"C:\Users\ana\code"),
            (r"Set-Location C:\ ; Remove-Item -Recurse *", r"C:\"),
            (r"rm -rf /", r"C:\"),
        ] {
            assert_eq!(hit(command, &scope).as_deref(), Some(target), "{command}");
        }
        for command in [
            r"rd /s /q build",
            r"Remove-Item -Recurse -Force .\node_modules",
            r"Remove-Item -Force C:\Windows\Temp\x.log",
            r"del /q C:\Users\ana\notes.txt",
            r"rd C:\Users\ana\empty",
            r"Remove-Item -Recurse $env:TEMP\koko",
            r"rmdir /s /q C:\Users\ana\AppData\Local\Temp\x",
        ] {
            assert_eq!(hit(command, &scope), None, "{command}");
        }
    }

    #[test]
    fn literal_percent_signs_and_odd_names_do_not_resolve_to_a_root() {
        let scope = unix();
        // A file whose name holds an encoded-looking sequence is not decoded onto a root.
        assert_eq!(hit("rm -rf ./%2F", &scope), None);
        assert_eq!(hit("rm -rf 'report 100%'", &scope), None);
        assert_eq!(hit("rm -rf %2e%2e", &scope), None);
    }

    #[test]
    fn the_reason_names_the_resolved_target() {
        let reason = confirmation_reason("/home/ana");
        assert!(reason.contains("recursively deletes /home/ana") && reason.contains("even in Full access"), "{reason}");
    }

    #[test]
    fn a_bare_wildcard_means_the_folder_it_runs_in() {
        let mut home_scope = unix();
        home_scope.cwd = "/home/ada".into();
        assert_eq!(hit("rm -rf *", &home_scope).as_deref(), Some("/home/ada"));
        assert_eq!(hit("rm -rf ./*", &home_scope).as_deref(), Some("/home/ada"));
        assert_eq!(hit("rm -rf .*", &home_scope).as_deref(), Some("/home/ada"));
        let mut root_scope = windows();
        root_scope.cwd = "C:\\".into();
        assert_eq!(hit("del /s /q *", &root_scope).as_deref(), Some("C:\\"));
        // The explicit spelling of the same target classifies the same.
        assert_eq!(hit("rm -rf /home/ada/*", &home_scope), hit("rm -rf *", &home_scope));
    }

    #[test]
    fn cross_platform_drive_spellings_are_refused_not_resolved() {
        let scope = windows();
        // Each of these could mean the C: root or a folder under it that is held when named
        // natively, so the spelling itself is refused instead of resolving onto the drive.
        for command in [
            "rm -rf /c/",
            "rm -rf //c/",
            "rm -rf /cygdrive/c",
            "rm -rf /mnt/c/",
            "rm -rf /c/Windows",
            "rm -rf //c/Users/ada",
            "rm -rf /mnt/c/Users/ada/*",
            "cd /mnt/c && rm -rf *",
            "cd /c/Users/ada && rm -rf *",
        ] {
            assert!(
                matches!(verdict(command, &scope), Some(DeleteVerdict::Reject(_))),
                "{command} is refused, got {:?}",
                verdict(command, &scope)
            );
        }
        // The refusal names the spelling as typed and says to use the explicit native path.
        let reason = rejection_reason("/mnt/c/");
        assert!(reason.contains("/mnt/c/") && reason.contains("explicit native path"), "{reason}");
        // A spelling that could only mean an ordinary folder is read as written and stays
        // unprompted, like its explicit form. A multi-letter folder under /mnt is not a drive.
        assert_eq!(verdict("rm -rf /c/Users/ada/project/build", &scope), None);
        assert_eq!(verdict("rm -rf /mnt/data/tmp", &unix()), None);
        assert_eq!(verdict("rm -rf /mnt/data/tmp", &scope), None);
        // A Windows long path is a native spelling: it resolves and is held like the drive.
        assert_eq!(hit("rm -rf //?/C:/", &scope).as_deref(), Some("C:\\"));
        assert_eq!(hit(r"rd /s /q \\?\C:\", &scope).as_deref(), Some("C:\\"));
    }

    #[test]
    fn posix_one_letter_folders_are_not_drives() {
        let scope = unix();
        // On Linux or macOS /c and /a are ordinary top-level folders, distinct from drives.
        for command in ["rm -rf /c", "rm -rf /a/", "rm -rf //c/", "cd /c && rm -rf *", "rm -rf /c/project/build"] {
            assert_eq!(verdict(command, &scope), None, "{command}");
        }
        // The mount spellings stay ambiguous in a POSIX scope: /mnt/c may be a mounted
        // Windows drive, so a target that would be catastrophic as a drive is refused.
        for command in ["rm -rf /mnt/c/", "rm -rf /cygdrive/c", "cd /mnt/c && rm -rf *"] {
            assert!(matches!(verdict(command, &scope), Some(DeleteVerdict::Reject(_))), "{command}");
        }
        // A workspace under a mount spelling is still held when named as itself.
        let mut mounted = unix();
        mounted.cwd = "/mnt/c/project".into();
        mounted.workspace = Some("/mnt/c/project".into());
        assert_eq!(hit("rm -rf /mnt/c/project", &mounted).as_deref(), Some("/mnt/c/project"));
        assert_eq!(hit("rm -rf *", &mounted).as_deref(), Some("/mnt/c/project"));
    }

    #[test]
    fn a_bare_wildcard_with_an_unknown_working_directory_is_refused() {
        let unknown = DeleteScope { cwd: String::new(), home: Some("/home/ana".into()), workspace: Some("/home/ana/code/app".into()) };
        for command in ["rm -rf *", "rm -rf ./*", "rm -rf .*", "rm -rf ../*", "bash -c 'rm -rf *'", "cd \"$TARGET\" && rm -rf *"] {
            assert!(matches!(verdict(command, &unknown), Some(DeleteVerdict::Reject(_))), "{command}");
        }
        // Naming the folder first settles it: an ordinary folder stays unprompted and a
        // protected one is held with its name.
        assert_eq!(verdict("cd /tmp && rm -rf *", &unknown), None);
        assert_eq!(hit("cd ~ && rm -rf *", &unknown).as_deref(), Some("/home/ana"));
        // A named subfolder with an unknown working directory is not a bare wildcard.
        assert_eq!(verdict("rm -rf build", &unknown), None);
        // No known home: `~` could mean any user's home, so it is refused too.
        let homeless = DeleteScope { cwd: "/tmp/work".into(), home: None, workspace: None };
        assert_eq!(verdict("rm -rf ~", &homeless), Some(DeleteVerdict::Reject("~".into())));
    }

    #[test]
    fn nested_quotes_do_not_hide_the_target() {
        let scope = unix();
        assert!(hit("bash -c \"rm -rf '/'\"", &scope).is_some());
        assert!(hit("sh -c 'bash -c \"rm -rf ~\"'", &scope).is_some());
        assert!(hit("bash -lc \"cd / && rm -rf *\"", &scope).is_some());
        let windows = windows();
        assert!(hit("cmd /c \"rd /s /q \\\"C:\\Program Files\\\"\"", &windows).is_some_and(|t| t.to_lowercase().contains("program files")));
        assert!(
            hit("powershell -Command \"Remove-Item -Recurse -Force 'C:\\Program Files'\"", &windows)
                .is_some_and(|t| t.to_lowercase().contains("program files")),
            "a path with a space stays one target through the nested shell"
        );
    }

    #[test]
    fn deterministic_spellings_do_not_bypass_the_hold() {
        let scope = unix();
        for (command, target) in [
            ("rm -rf ~ana", "/home/ana"),
            ("rm -rf ~bob", "/home/bob"),
            ("rm -rf ~root", "/root"),
            ("rm -rf ~+", "/home/ana/code/app"),
            ("rm -rf $PWD", "/home/ana/code/app"),
            ("rm -rf ${PWD}/*", "/home/ana/code/app"),
            ("rm -rf {/,/tmp}", "/"),
            ("rm -rf /{etc,usr}", "/etc"),
            (r"r\m -rf /", "/"),
            ("timeout -s KILL 5 rm -rf /etc", "/etc"),
            ("ionice -c 3 rm -rf /etc", "/etc"),
            ("cd /tmp && popd && rm -rf *", "*"),
            ("cd /tmp && cd - && rm -rf *", "*"),
        ] {
            let verdict = verdict(command, &scope);
            assert!(
                matches!(&verdict, Some(DeleteVerdict::Hold(held)) if held == target)
                    || matches!(&verdict, Some(DeleteVerdict::Reject(spelling)) if spelling == target),
                "{command}: {verdict:?}"
            );
        }
        assert_eq!(hit("rm -rf ~ana/code/old", &scope), None, "a subfolder of a home stays ordinary");
        assert!(matches!(verdict("rm -rf ~-", &scope), Some(DeleteVerdict::Reject(_))));
        assert!(matches!(verdict("rm -rf $OLDPWD", &scope), Some(DeleteVerdict::Reject(_))));
        let windows = windows();
        for command in [
            r"Remove-Item -Recurse -LiteralPath:C:\Users\ana",
            r"Remove-Item -Recurse:$true -Path:'C:\Program Files'",
            r"Remove-Item -Recurse C:\Users\ana, C:\Windows",
            r"del /s /q %SystemDrive%\Users\ana\*",
            r"rd /s /q %windir%",
            r"Remove-Item -Recurse $env:SystemRoot",
            r"del /s /q %CD%\*",
        ] {
            assert!(hit(command, &windows).is_some(), "{command}: {:?}", verdict(command, &windows));
        }
        assert_eq!(hit(r"Remove-Item -Recurse:$false C:\Users\ana", &windows), None, "not recursive");
    }

    #[test]
    fn backslashes_survive_quotes_and_wildcard_tails() {
        let scope = windows();
        assert!(hit("rd /s /q \"C:\\Users\\ada\\\"", &scope).is_some(), "a trailing separator before the closing quote");
        assert!(hit("Remove-Item -Recurse \"C:\\Users\\ada\\*\"", &scope).is_some());
        assert_eq!(hit("rm -rf C:\\Users\\ada\\*", &scope), hit("rm -rf C:/Users/ada/*", &scope));
    }
}
