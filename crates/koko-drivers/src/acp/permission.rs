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
/// there), an edit inside the workspace in Accept edits, and purely read-only inspection in Auto
/// (see `is_read_only_inspection`). Every other Auto request is the agent's own classifier
/// refusing something, so it reaches the user.
pub(crate) fn auto_decision(mode: PermissionMode, fields: &ToolCallUpdateFields, cwd: &Path) -> Option<ApprovalDecision> {
    match mode {
        PermissionMode::FullAccess => Some(ApprovalDecision::AllowOnce),
        PermissionMode::AcceptEdits if is_workspace_edit(fields, cwd) => Some(ApprovalDecision::AllowOnce),
        PermissionMode::Auto if is_read_only_inspection(fields, cwd) => Some(ApprovalDecision::AllowOnce),
        _ => None,
    }
}

/// Whether a request names a credential or secret path, in its locations or its raw input. Such a
/// request always reaches the user, even when its kind only reads.
pub(crate) fn names_secret_path(fields: &ToolCallUpdateFields, cwd: &Path) -> bool {
    named_path_texts(fields).iter().any(|text| secret_path_text_in(text, cwd))
}

/// `secret_path_text` for a path that may sit inside `cwd`: only the part below the workspace
/// counts, so a workspace folder whose own name mentions a token does not block every read.
fn secret_path_text_in(text: &str, cwd: &Path) -> bool {
    match Path::new(text).strip_prefix(cwd) {
        Ok(relative) => secret_path_text(&relative.to_string_lossy()),
        Err(_) => secret_path_text(text),
    }
}

/// Every path text a request names: its locations, then its raw input's paths.
fn named_path_texts(fields: &ToolCallUpdateFields) -> Vec<String> {
    let mut texts: Vec<String> = fields.locations.iter().flatten().map(|location| location.path.to_string_lossy().into_owned()).collect();
    if let Some(input) = &fields.raw_input {
        texts.extend(input_paths(input).into_iter().map(|named| named.text));
    }
    texts
}

/// A purely read-only inspection Koko may answer in Auto mode without a card. Deterministic and
/// fail closed: a typed read or search of named non-secret paths, thinking, or an execute whose
/// every segment is an allowlisted read-only command with exact flags. Anything Koko cannot
/// classify this way, including a secret-named path, still asks. The answer is always Allow once,
/// so no authorization is inherited by a later turn.
fn is_read_only_inspection(fields: &ToolCallUpdateFields, cwd: &Path) -> bool {
    match fields.kind {
        Some(ToolKind::Think) => true,
        Some(ToolKind::Read) => {
            let texts = named_path_texts(fields);
            !texts.is_empty() && texts.iter().all(|text| plain_non_secret_path(text, cwd))
        }
        // A search counts only with a named scope: an unscoped search could sweep secret files.
        Some(ToolKind::Search) => {
            !location_paths(fields).is_empty() && named_path_texts(fields).iter().all(|text| plain_non_secret_path(text, cwd))
        }
        Some(ToolKind::Execute) => {
            fields.raw_input.as_ref().and_then(input_command).is_some_and(|command| is_read_only_command(&command, cwd))
        }
        _ => false,
    }
}

/// A path text that names a credential or secret, by any component: `.env` files, key and
/// credential stores, private keys, and the folders that hold them. A `rev:path` or URL is checked
/// part by part, so `HEAD:.env` counts. Matching is deliberately broad: a false match only asks.
fn secret_path_text(text: &str) -> bool {
    text.split(':').any(|part| {
        part.split(['/', '\\']).any(|component| {
            let name = component.trim().trim_end_matches(['.', ' ']).to_ascii_lowercase();
            if name.is_empty() {
                return false;
            }
            if matches!(
                name.as_str(),
                ".env"
                    | ".envrc"
                    | ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".kube"
                    | ".docker"
                    | ".git"
                    | ".netrc"
                    | ".npmrc"
                    | ".pypirc"
                    | ".git-credentials"
                    | ".credentials"
                    | "credentials"
                    | "auth.json"
                    | ".authinfo"
                    | "hosts.yml"
                    | "shadow"
                    | "gshadow"
                    | ".htpasswd"
                    | "htpasswd"
                    | ".pgpass"
                    | ".s3cfg"
                    | "logins.json"
                    | "key4.db"
                    | "cert9.db"
                    | "cookies"
            ) {
                return true;
            }
            if name.starts_with(".env.") || name.ends_with(".env") {
                return true;
            }
            if ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"].iter().any(|prefix| name.starts_with(prefix)) {
                return true;
            }
            if [".pem", ".key", ".p12", ".pfx", ".kdbx", ".keystore", ".keytab", ".age", ".gpg"].iter().any(|suffix| name.ends_with(suffix))
                || name.contains("service-account")
                || name.contains("service_account")
            {
                return true;
            }
            name.split(['-', '_', '.']).any(|segment| {
                matches!(
                    segment,
                    "secret" | "secrets" | "credential" | "credentials" | "password" | "passwd" | "token" | "tokens" | "wallet"
                )
            })
        })
    })
}

/// A plain path Koko may let a read-only command touch: no secret name, nothing that needs
/// expanding or interpreting, no device, proc or sys entry, and no symlink into any of those. A
/// path that does not exist is harmless to name; a dangling symlink is not, since it points
/// somewhere Koko cannot settle.
fn plain_non_secret_path(text: &str, cwd: &Path) -> bool {
    if text.is_empty() || text == "-" || secret_path_text_in(text, cwd) || needs_interpretation(text) {
        return false;
    }
    let lowered = text.to_ascii_lowercase().replace('\\', "/");
    if ["/dev/", "/proc/", "/sys/"].iter().any(|prefix| lowered.starts_with(prefix))
        || matches!(lowered.as_str(), "/dev" | "/proc" | "/sys")
    {
        return false;
    }
    let path = Path::new(text);
    let joined = if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) };
    match joined.canonicalize() {
        Ok(found) => {
            let shown = found.to_string_lossy().to_ascii_lowercase().replace('\\', "/");
            !secret_path_text_in(&shown, cwd) && !["/dev/", "/proc/", "/sys/"].iter().any(|prefix| shown.starts_with(prefix))
        }
        Err(_) => !joined.symlink_metadata().is_ok_and(|meta| meta.file_type().is_symlink()),
    }
}

/// A revision, ref, pattern or pathspec a read-only version-control query may name.
fn plain_revision(text: &str) -> bool {
    !text.is_empty() && text != "-" && !text.starts_with('-') && !secret_path_text(text) && !needs_interpretation(text)
}

/// Whether `command` is only read-only inspection: segments joined by `|`, `&&`, `||` or `;`,
/// each an allowlisted program with exact flags. Shell syntax beyond those separators (quotes,
/// substitution, redirection, globbing, grouping, backgrounding, escapes) is refused outright, as
/// is any flag not named for its program, abbreviated long flags included.
fn is_read_only_command(command: &str, cwd: &Path) -> bool {
    if command.len() > 4096 {
        return false;
    }
    let Some(segments) = command_segments(command) else {
        return false;
    };
    !segments.is_empty()
        && segments.len() <= 8
        && segments.iter().all(|(stdin, tokens)| !tokens.is_empty() && tokens.len() <= 64 && read_only_segment(tokens, *stdin, cwd))
}

/// Split a command into `(reads_stdin, tokens)` segments, or `None` on any shell syntax the
/// classifier does not model exactly.
fn command_segments(command: &str) -> Option<Vec<(bool, Vec<String>)>> {
    let mut segments: Vec<(bool, Vec<String>)> = Vec::new();
    let mut tokens: Vec<String> = Vec::new();
    let mut token = String::new();
    let mut stdin = false;
    let mut chars = command.chars().peekable();
    let flush_token = |token: &mut String, tokens: &mut Vec<String>| {
        if !token.is_empty() {
            tokens.push(std::mem::take(token));
        }
    };
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => flush_token(&mut token, &mut tokens),
            '|' | '&' | ';' => {
                flush_token(&mut token, &mut tokens);
                if tokens.is_empty() {
                    return None;
                }
                let pipe = match c {
                    '|' if chars.peek() == Some(&'|') => {
                        chars.next();
                        false
                    }
                    '|' => true,
                    '&' if chars.peek() == Some(&'&') => {
                        chars.next();
                        false
                    }
                    '&' => return None,
                    _ => false,
                };
                segments.push((stdin, std::mem::take(&mut tokens)));
                stdin = pipe;
            }
            c if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | ':' | '=' | '@' | '%' | '+' | ',' | '~' | '^') => {
                token.push(c);
            }
            _ => return None,
        }
    }
    flush_token(&mut token, &mut tokens);
    if tokens.is_empty() {
        return None;
    }
    segments.push((stdin, tokens));
    Some(segments)
}

/// One segment's flags and positionals. A flag is `(name, value)`: short bundles expand to one
/// entry per letter, a value-taking flag carries its attached or following word, and a long flag
/// written `--name=value` carries the value.
struct Parsed {
    flags: Vec<(String, Option<String>)>,
    positionals: Vec<String>,
}

impl Parsed {
    fn has(&self, name: &str) -> bool {
        self.flags.iter().any(|(flag, _)| flag == name)
    }

    /// Every value of the named flags satisfies `check`.
    fn values_ok(&self, names: &[&str], check: impl Fn(&str) -> bool) -> bool {
        self.flags.iter().filter(|(flag, _)| names.contains(&flag.as_str())).all(|(_, value)| value.as_deref().is_some_and(&check))
    }
}

/// Parse `tokens` after the program name. `short_values` are short flag letters that take a value
/// (`-n 20`, `-n20`); `long_values` are long flags that take a following word when written without
/// `=`. `None` when a value is missing.
fn parse_args(tokens: &[String], short_values: &str, long_values: &[&str]) -> Option<Parsed> {
    let mut parsed = Parsed { flags: Vec::new(), positionals: Vec::new() };
    let mut rest = tokens.iter();
    let mut positional_only = false;
    while let Some(token) = rest.next() {
        if positional_only {
            parsed.positionals.push(token.clone());
        } else if token == "--" {
            positional_only = true;
        } else if let Some(long) = token.strip_prefix("--") {
            if long.is_empty() {
                return None;
            }
            match long.split_once('=') {
                Some((name, value)) => parsed.flags.push((format!("--{name}"), Some(value.to_string()))),
                None if long_values.contains(&token.as_str()) => {
                    let value = rest.next()?;
                    parsed.flags.push((token.clone(), Some(value.clone())));
                }
                None => parsed.flags.push((token.clone(), None)),
            }
        } else if token.starts_with('-') && token.len() > 1 {
            let letters: Vec<char> = token[1..].chars().collect();
            let mut index = 0;
            while index < letters.len() {
                let letter = letters[index];
                if short_values.contains(letter) {
                    let attached: String = letters[index + 1..].iter().collect();
                    let value = if attached.is_empty() { rest.next()?.clone() } else { attached };
                    parsed.flags.push((format!("-{letter}"), Some(value)));
                    index = letters.len();
                } else {
                    parsed.flags.push((format!("-{letter}"), None));
                    index += 1;
                }
            }
        } else {
            parsed.positionals.push(token.clone());
        }
    }
    Some(parsed)
}

fn numeric(text: &str) -> bool {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())
}

/// Short flag names for every letter in `letters`, as a fixed list built by the caller through
/// `short_flag_names`. Kept as data so each program names its exact set.
fn short_flag_names(letters: &str) -> Vec<String> {
    letters.chars().map(|letter| format!("-{letter}")).collect()
}

/// Whether every flag is a named short letter, a named long boolean, or a named valued flag.
fn flags_allowed(parsed: &Parsed, short_letters: &str, long_booleans: &[&str], valued: &[&str]) -> bool {
    let short = short_flag_names(short_letters);
    parsed.flags.iter().all(|(flag, value)| match value {
        None => short.iter().any(|name| name == flag) || long_booleans.contains(&flag.as_str()),
        Some(_) => valued.contains(&flag.as_str()),
    })
}

fn paths_ok(positionals: &[String], cwd: &Path) -> bool {
    positionals.iter().all(|path| plain_non_secret_path(path, cwd))
}

fn revisions_ok(positionals: &[String]) -> bool {
    positionals.iter().all(|text| plain_revision(text))
}

/// One allowlisted read-only segment. `stdin` says the previous segment pipes into this one, which
/// is the only way a filtering command may run without naming a file.
fn read_only_segment(tokens: &[String], stdin: bool, cwd: &Path) -> bool {
    let Some((program, args)) = tokens.split_first() else {
        return false;
    };
    match program.as_str() {
        "ls" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "aAbBcCdDeEfFgGhHiIklLmnNopqQrRsStTuUvVwWxXZ1",
                &[
                    "--all",
                    "--almost-all",
                    "--author",
                    "--classify",
                    "--color",
                    "--dereference",
                    "--dereference-command-line",
                    "--directory",
                    "--escape",
                    "--file-type",
                    "--group-directories-first",
                    "--human-readable",
                    "--inode",
                    "--kibibytes",
                    "--literal",
                    "--no-group",
                    "--numeric-uid-gid",
                    "--quote-name",
                    "--recursive",
                    "--reverse",
                    "--si",
                    "--size",
                ],
                &["--color", "--format", "--indicator-style", "--quoting-style", "--sort", "--time", "--time-style", "--width"],
            ) && parsed.values_ok(&["--width"], numeric)
                && paths_ok(&parsed.positionals, cwd)
        }),
        "pwd" => parse_args(args, "", &[])
            .is_some_and(|parsed| flags_allowed(&parsed, "LP", &["--logical", "--physical"], &[]) && parsed.positionals.is_empty()),
        "cat" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "AbEnsTuv",
                &["--number", "--number-nonblank", "--show-all", "--show-ends", "--show-nonprinting", "--show-tabs", "--squeeze-blank"],
                &[],
            ) && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "head" | "tail" => parse_args(args, "nc", &["--lines", "--bytes"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "qv0123456789", &["--quiet", "--silent", "--verbose"], &["-n", "-c", "--lines", "--bytes"])
                && parsed.values_ok(&["-n", "-c", "--lines", "--bytes"], numeric)
                && (stdin || !parsed.positionals.is_empty())
                && paths_ok(&parsed.positionals, cwd)
        }),
        "wc" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "clmwL", &["--bytes", "--chars", "--lines", "--max-line-length", "--words"], &[])
                && (stdin || !parsed.positionals.is_empty())
                && paths_ok(&parsed.positionals, cwd)
        }),
        "file" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "bikLNprsuvz0",
                &[
                    "--brief",
                    "--dereference",
                    "--keep-going",
                    "--mime",
                    "--mime-encoding",
                    "--mime-type",
                    "--no-pad",
                    "--preserve-date",
                    "--raw",
                    "--special-files",
                    "--uncompress",
                ],
                &[],
            ) && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "stat" => parse_args(args, "c", &["--format", "--printf"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "fLt", &["--dereference", "--file-system", "--terse"], &["-c", "--format", "--printf"])
                && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "du" => parse_args(args, "", &["--max-depth", "--threshold", "--block-size", "--exclude", "--time-style"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "abchHkLmPsSx0",
                &[
                    "--all",
                    "--apparent-size",
                    "--bytes",
                    "--count-links",
                    "--dereference",
                    "--human-readable",
                    "--inodes",
                    "--null",
                    "--one-file-system",
                    "--separate-dirs",
                    "--si",
                    "--summarize",
                    "--total",
                ],
                &["--max-depth", "--threshold", "--block-size", "--exclude", "--time-style"],
            ) && parsed.values_ok(&["--max-depth"], numeric)
                && paths_ok(&parsed.positionals, cwd)
        }),
        "df" => parse_args(args, "tx", &["--type", "--exclude-type", "--block-size", "--output"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "ahHiklmPT",
                &["--all", "--human-readable", "--inodes", "--local", "--portability", "--print-type", "--si", "--sync", "--total"],
                &["-t", "-x", "--type", "--exclude-type", "--block-size", "--output"],
            ) && paths_ok(&parsed.positionals, cwd)
        }),
        "find" => find_ok(args, cwd),
        "grep" => grep_ok(args, stdin, cwd),
        "sort" => parse_args(args, "kt", &["--key", "--field-separator", "--parallel"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "bdfghiMnrRsSuvVz",
                &[
                    "--dictionary-order",
                    "--general-numeric-sort",
                    "--human-numeric-sort",
                    "--ignore-case",
                    "--ignore-leading-blanks",
                    "--month-sort",
                    "--numeric-sort",
                    "--random-sort",
                    "--reverse",
                    "--stable",
                    "--unique",
                    "--version-sort",
                    "--zero-terminated",
                ],
                &["-k", "-t", "--key", "--field-separator", "--parallel"],
            ) && parsed.values_ok(&["--parallel"], numeric)
                && (stdin || !parsed.positionals.is_empty())
                && paths_ok(&parsed.positionals, cwd)
        }),
        "uniq" => parse_args(args, "fsw", &["--skip-fields", "--skip-chars", "--check-chars"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "cduiz",
                &["--count", "--group", "--ignore-case", "--repeated", "--unique", "--zero-terminated"],
                &["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"],
            ) && parsed.values_ok(&["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"], numeric)
                && parsed.positionals.len() <= 1
                && (stdin || parsed.positionals.len() == 1)
                && paths_ok(&parsed.positionals, cwd)
        }),
        "cut" => parse_args(args, "dfcb", &["--delimiter", "--fields", "--characters", "--bytes"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "sz",
                &["--complement", "--only-delimited", "--zero-terminated"],
                &["-d", "-f", "-c", "-b", "--delimiter", "--fields", "--characters", "--bytes"],
            ) && (stdin || !parsed.positionals.is_empty())
                && paths_ok(&parsed.positionals, cwd)
        }),
        "jq" => jq_ok(args, stdin, cwd),
        "readlink" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "efmnqsvz",
                &[
                    "--canonicalize",
                    "--canonicalize-existing",
                    "--canonicalize-missing",
                    "--no-newline",
                    "--quiet",
                    "--silent",
                    "--verbose",
                    "--zero",
                ],
                &[],
            ) && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "md5sum" | "sha1sum" | "sha224sum" | "sha256sum" | "sha384sum" | "sha512sum" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "bt", &["--binary", "--text"], &[])
                && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "shasum" => parse_args(args, "a", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "bpt", &["--binary", "--portable", "--text"], &["-a"])
                && parsed.values_ok(&["-a"], |value| matches!(value, "1" | "224" | "256" | "384" | "512"))
                && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "base64" => parse_args(args, "w", &["--wrap"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "di", &["--decode", "--ignore-garbage"], &["-w", "--wrap"])
                && parsed.values_ok(&["-w", "--wrap"], numeric)
                && parsed.positionals.len() <= 1
                && (stdin || parsed.positionals.len() == 1)
                && paths_ok(&parsed.positionals, cwd)
        }),
        "strings" => parse_args(args, "nst", &["--bytes", "--radix", "--separator"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "af", &["--all", "--print-file-name"], &["-n", "-s", "-t", "--bytes", "--radix", "--separator"])
                && parsed.values_ok(&["-n", "--bytes"], numeric)
                && !parsed.positionals.is_empty()
                && paths_ok(&parsed.positionals, cwd)
        }),
        "date" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "uRI", &["--iso-8601", "--rfc-2822", "--rfc-email", "--universal", "--utc"], &["--iso-8601"])
                && parsed.positionals.iter().all(|text| text.starts_with('+'))
                && parsed.positionals.len() <= 1
        }),
        "uname" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "amnprsvio",
                &[
                    "--all",
                    "--hardware-platform",
                    "--kernel-name",
                    "--kernel-release",
                    "--kernel-version",
                    "--machine",
                    "--nodename",
                    "--operating-system",
                    "--processor",
                ],
                &[],
            ) && parsed.positionals.is_empty()
        }),
        "whoami" => args.is_empty(),
        "hostname" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "adfiIsy", &["--alias", "--all-ip-addresses", "--domain", "--fqdn", "--ip-address", "--short"], &[])
                && parsed.positionals.is_empty()
        }),
        "id" => parse_args(args, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "gGnruz", &["--groups", "--group", "--name", "--real", "--user", "--zero"], &[])
                && parsed.positionals.is_empty()
        }),
        "journalctl" => parse_args(
            args,
            "nup",
            &["--lines", "--unit", "--priority", "--since", "--until", "--output", "--grep", "--identifier", "--facility"],
        )
        .is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "alrx",
                &["--all", "--full", "--no-hostname", "--no-pager", "--reverse", "--utc"],
                &[
                    "-n",
                    "-u",
                    "-p",
                    "--lines",
                    "--unit",
                    "--priority",
                    "--since",
                    "--until",
                    "--output",
                    "--grep",
                    "--identifier",
                    "--facility",
                ],
            ) && parsed.values_ok(&["-n", "--lines"], |value| numeric(value) || value == "all")
                && parsed.positionals.is_empty()
        }),
        "ffprobe" => ffprobe_ok(args, cwd),
        "curl" => curl_ok(args),
        "git" => git_ok(args, cwd),
        "gh" => gh_ok(args),
        _ => false,
    }
}

/// `find` with only listing predicates: no action that runs, writes or deletes is named, so any
/// such predicate asks. Paths come before predicates, as find itself reads them.
fn find_ok(args: &[String], cwd: &Path) -> bool {
    const BOOLEAN: &[&str] = &[
        "-depth",
        "-empty",
        "-executable",
        "-false",
        "-ls",
        "-mount",
        "-nogroup",
        "-nouser",
        "-not",
        "-a",
        "-o",
        "-and",
        "-or",
        "-print",
        "-print0",
        "-prune",
        "-quit",
        "-readable",
        "-true",
        "-writable",
        "-xdev",
    ];
    const VALUED: &[&str] = &[
        "-amin",
        "-anewer",
        "-atime",
        "-cmin",
        "-cnewer",
        "-ctime",
        "-gid",
        "-group",
        "-ilname",
        "-iname",
        "-inum",
        "-ipath",
        "-iregex",
        "-iwholename",
        "-links",
        "-lname",
        "-maxdepth",
        "-mindepth",
        "-mmin",
        "-mtime",
        "-name",
        "-newer",
        "-path",
        "-perm",
        "-regex",
        "-samefile",
        "-size",
        "-type",
        "-uid",
        "-user",
        "-wholename",
    ];
    let mut index = 0;
    while index < args.len() && matches!(args[index].as_str(), "-H" | "-L" | "-P") {
        index += 1;
    }
    while index < args.len() && !args[index].starts_with('-') {
        if !plain_non_secret_path(&args[index], cwd) {
            return false;
        }
        index += 1;
    }
    while index < args.len() {
        let predicate = args[index].as_str();
        if BOOLEAN.contains(&predicate) {
            index += 1;
        } else if VALUED.contains(&predicate) {
            let Some(value) = args.get(index + 1) else {
                return false;
            };
            let value_ok = match predicate {
                "-anewer" | "-cnewer" | "-newer" | "-samefile" => plain_non_secret_path(value, cwd),
                "-type" => matches!(value.as_str(), "b" | "c" | "d" | "f" | "l" | "p" | "s"),
                "-amin" | "-atime" | "-cmin" | "-ctime" | "-gid" | "-inum" | "-links" | "-maxdepth" | "-mindepth" | "-mmin" | "-mtime"
                | "-uid" => numeric(value),
                "-size" => {
                    let size = value.trim_end_matches(['b', 'c', 'w', 'k', 'M', 'G']);
                    numeric(size)
                }
                _ => true,
            };
            if !value_ok {
                return false;
            }
            index += 2;
        } else {
            return false;
        }
    }
    true
}

/// `grep` over explicitly named non-secret files, or over a pipe. Recursive search is not
/// allowed, in a pipe or on named files: sweeping a folder would read secret files inside it
/// without naming them, and a recursive search with no file operand ignores its pipe input.
fn grep_ok(args: &[String], stdin: bool, cwd: &Path) -> bool {
    let Some(parsed) = parse_args(
        args,
        "mABCef",
        &["--max-count", "--after-context", "--before-context", "--context", "--exclude", "--include", "--label"],
    ) else {
        return false;
    };
    if !flags_allowed(
        &parsed,
        "acEFGhHiIlLnoqsvwx",
        &[
            "--basic-regexp",
            "--byte-offset",
            "--color",
            "--count",
            "--extended-regexp",
            "--files-with-matches",
            "--files-without-match",
            "--fixed-strings",
            "--ignore-case",
            "--invert-match",
            "--line-number",
            "--line-regexp",
            "--no-filename",
            "--no-messages",
            "--only-matching",
            "--quiet",
            "--silent",
            "--text",
            "--with-filename",
            "--word-regexp",
        ],
        &[
            "-m",
            "-A",
            "-B",
            "-C",
            "-e",
            "-f",
            "--max-count",
            "--after-context",
            "--before-context",
            "--context",
            "--exclude",
            "--include",
            "--label",
            "--binary-files",
            "--color",
        ],
    ) {
        return false;
    }
    if !parsed.values_ok(&["-m", "-A", "-B", "-C", "--max-count", "--after-context", "--before-context", "--context"], numeric) {
        return false;
    }
    if !parsed.values_ok(&["-f"], |path| plain_non_secret_path(path, cwd)) {
        return false;
    }
    let files: &[String] = if parsed.has("-e") || parsed.has("-f") {
        &parsed.positionals
    } else {
        if parsed.positionals.is_empty() {
            return false;
        }
        &parsed.positionals[1..]
    };
    (stdin || !files.is_empty())
        && files.iter().all(|path| {
            plain_non_secret_path(path, cwd) && {
                let joined = if Path::new(path).is_absolute() { Path::new(path).to_path_buf() } else { cwd.join(path) };
                joined.metadata().is_ok_and(|meta| meta.is_file())
            }
        })
}

/// `jq` with a plain filter over named non-secret files or a pipe. No null input, so a filter
/// cannot reach the environment, and no file-loading flags.
fn jq_ok(args: &[String], stdin: bool, cwd: &Path) -> bool {
    let Some(parsed) = parse_args(args, "", &[]) else {
        return false;
    };
    if !flags_allowed(
        &parsed,
        "acejRrSs",
        &[
            "--ascii-output",
            "--compact-output",
            "--exit-status",
            "--join-output",
            "--raw-input",
            "--raw-output",
            "--seq",
            "--slurp",
            "--sort-keys",
        ],
        &[],
    ) {
        return false;
    }
    let Some((filter, files)) = parsed.positionals.split_first() else {
        return false;
    };
    if filter == "env" || filter.starts_with("env.") || filter.contains("$ENV") {
        return false;
    }
    (stdin || !files.is_empty()) && paths_ok(files, cwd)
}

/// `ffprobe` of one named non-secret file, the attachment probe: only reporting flags.
fn ffprobe_ok(args: &[String], cwd: &Path) -> bool {
    let mut index = 0;
    let mut inputs: Vec<&str> = Vec::new();
    while index < args.len() {
        let token = args[index].as_str();
        match token {
            "-hide_banner"
            | "-pretty"
            | "-sexagesimal"
            | "-show_chapters"
            | "-show_format"
            | "-show_programs"
            | "-show_streams"
            | "-unit"
            | "-prefix"
            | "-byte_binary_prefix" => index += 1,
            "-v" | "-loglevel" | "-of" | "-print_format" | "-select_streams" | "-show_entries" | "-read_intervals" => {
                if args.get(index + 1).is_none() {
                    return false;
                }
                index += 2;
            }
            "-i" => {
                let Some(path) = args.get(index + 1) else {
                    return false;
                };
                inputs.push(path);
                index += 2;
            }
            _ if token.starts_with('-') => return false,
            _ => {
                inputs.push(token);
                index += 1;
            }
        }
    }
    inputs.len() == 1 && plain_non_secret_path(inputs[0], cwd)
}

/// A safe GET: `curl` with no write, header, credential or redirect-following flag, to one public
/// https host on the standard port. Internal, loopback and private targets ask.
fn curl_ok(args: &[String]) -> bool {
    let Some(parsed) = parse_args(args, "m", &["--max-time", "--connect-timeout", "--retry"]) else {
        return false;
    };
    if !flags_allowed(
        &parsed,
        "fIsS",
        &["--fail", "--fail-with-body", "--head", "--show-error", "--silent"],
        &["-m", "--max-time", "--connect-timeout", "--retry"],
    ) || !parsed.values_ok(&["-m", "--max-time", "--connect-timeout", "--retry"], numeric)
    {
        return false;
    }
    let [url] = parsed.positionals.as_slice() else {
        return false;
    };
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, path),
        None => (rest, ""),
    };
    if authority.contains('@') || secret_path_text(path) {
        return false;
    }
    let host = match authority.split_once(':') {
        Some((host, "443")) => host,
        Some(_) => return false,
        None => authority,
    };
    let host = host.to_ascii_lowercase();
    if host == "localhost" || !host.contains('.') {
        return false;
    }
    if [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet"].iter().any(|suffix| host.ends_with(suffix)) {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.iter().any(|label| {
        label.is_empty() || label.starts_with('-') || label.ends_with('-') || !label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    }) {
        return false;
    }
    // A numeric label in octal or hex form can name a private address the decimal check below
    // would read as public, and a short all-numeric host is still an address. Only plain
    // dotted decimal may pass as a numeric host.
    let ambiguous = |label: &str| {
        (label.len() > 1 && label.starts_with('0') && numeric(label))
            || label.strip_prefix("0x").is_some_and(|hex| !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()))
    };
    if labels.iter().any(|label| ambiguous(label)) {
        return false;
    }
    if labels.len() != 4 && labels.iter().all(|label| numeric(label)) {
        return false;
    }
    // An IPv4 literal must be a public address.
    if labels.len() == 4 && labels.iter().all(|label| numeric(label)) {
        let octets: Vec<u32> = labels.iter().filter_map(|label| label.parse().ok()).collect();
        if octets.len() != 4 || octets.iter().any(|octet| *octet > 255) {
            return false;
        }
        let (a, b) = (octets[0], octets[1]);
        let private = a == 0
            || a == 10
            || a == 127
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 169 && b == 254)
            || (a == 100 && (64..=127).contains(&b))
            || (a == 198 && (18..=19).contains(&b))
            || a >= 224;
        if private {
            return false;
        }
    }
    true
}

/// Read-only version-control queries. Every subcommand and flag is named exactly, so a mutation
/// subcommand, a mutation flag, and an abbreviated long flag all ask. Content-printing forms are
/// limited to summaries, or to one named non-secret file, so a query cannot print a secret file
/// that happens to be tracked or changed.
fn git_ok(args: &[String], cwd: &Path) -> bool {
    let Some((subcommand, rest)) = args.split_first() else {
        return false;
    };
    match subcommand.as_str() {
        "--version" | "version" => rest.is_empty(),
        "status" => parse_args(rest, "", &["--untracked-files", "--ignore-submodules"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "bsz",
                &[
                    "--ahead-behind",
                    "--branch",
                    "--ignored",
                    "--long",
                    "--no-ahead-behind",
                    "--no-renames",
                    "--null",
                    "--porcelain",
                    "--renames",
                    "--short",
                ],
                &["--column", "--ignore-submodules", "--porcelain", "--untracked-files"],
            ) && parsed.values_ok(&["--porcelain"], |value| matches!(value, "v1" | "v2"))
                && parsed.values_ok(&["--untracked-files"], |value| matches!(value, "all" | "normal" | "no"))
                && revisions_ok(&parsed.positionals)
        }),
        "diff" => {
            parse_args(rest, "", &["--diff-filter", "--find-copies", "--find-renames", "--line-prefix", "--src-prefix", "--dst-prefix"])
                .is_some_and(|parsed| {
                    flags_allowed(
                        &parsed,
                        "CMz0123456789",
                        &[
                            "--cached",
                            "--check",
                            "--name-only",
                            "--name-status",
                            "--no-renames",
                            "--null",
                            "--numstat",
                            "--renames",
                            "--shortstat",
                            "--staged",
                            "--stat",
                            "--summary",
                        ],
                        &[
                            "--diff-filter",
                            "--dst-prefix",
                            "--find-copies",
                            "--find-renames",
                            "--line-prefix",
                            "--src-prefix",
                            "--stat-count",
                            "--stat-name-width",
                            "--stat-width",
                        ],
                    ) && parsed.values_ok(&["--stat-count", "--stat-name-width", "--stat-width"], numeric)
                        && ["--stat", "--shortstat", "--name-only", "--name-status", "--numstat", "--summary"]
                            .iter()
                            .any(|flag| parsed.has(flag))
                        && revisions_ok(&parsed.positionals)
                })
        }
        "log" => parse_args(
            rest,
            "n",
            &[
                "--author",
                "--before",
                "--after",
                "--committer",
                "--date",
                "--format",
                "--grep",
                "--max-count",
                "--max-parents",
                "--min-parents",
                "--pretty",
                "--since",
                "--skip",
                "--until",
            ],
        )
        .is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "g0123456789",
                &[
                    "--all",
                    "--author-date-order",
                    "--boundary",
                    "--branches",
                    "--cherry-pick",
                    "--date-order",
                    "--decorate",
                    "--first-parent",
                    "--full-history",
                    "--graph",
                    "--left-right",
                    "--merges",
                    "--name-only",
                    "--name-status",
                    "--no-decorate",
                    "--no-merges",
                    "--numstat",
                    "--oneline",
                    "--remotes",
                    "--reverse",
                    "--shortstat",
                    "--simplify-merges",
                    "--source",
                    "--stat",
                    "--summary",
                    "--tags",
                    "--topo-order",
                    "--walk-reflogs",
                ],
                &[
                    "-n",
                    "--after",
                    "--author",
                    "--before",
                    "--committer",
                    "--date",
                    "--decorate",
                    "--format",
                    "--grep",
                    "--max-count",
                    "--max-parents",
                    "--min-parents",
                    "--pretty",
                    "--since",
                    "--skip",
                    "--until",
                ],
            ) && parsed.values_ok(&["-n", "--max-count", "--max-parents", "--min-parents", "--skip"], numeric)
                && revisions_ok(&parsed.positionals)
        }),
        "show" => parse_args(rest, "", &["--date", "--format", "--pretty"]).is_some_and(|parsed| {
            let summary =
                ["--stat", "--shortstat", "--name-only", "--name-status", "--numstat", "--summary"].iter().any(|flag| parsed.has(flag));
            if summary {
                flags_allowed(
                    &parsed,
                    "",
                    &["--name-only", "--name-status", "--numstat", "--oneline", "--shortstat", "--stat", "--summary"],
                    &["--date", "--format", "--pretty"],
                ) && revisions_ok(&parsed.positionals)
            } else {
                // One named file at one revision, and nothing else.
                parsed.flags.is_empty()
                    && parsed.positionals.len() == 1
                    && parsed.positionals[0]
                        .split_once(':')
                        .is_some_and(|(rev, path)| plain_revision(rev) && plain_non_secret_path(path, cwd))
            }
        }),
        "branch" => {
            parse_args(rest, "", &["--contains", "--format", "--merged", "--no-merged", "--points-at", "--sort"]).is_some_and(|parsed| {
                flags_allowed(
                    &parsed,
                    "alrv",
                    &["--all", "--list", "--no-color", "--remotes", "--show-current", "--verbose"],
                    &["--abbrev", "--color", "--contains", "--format", "--merged", "--no-merged", "--points-at", "--sort"],
                ) && parsed.values_ok(&["--abbrev"], numeric)
                    && (parsed.has("-l") || parsed.has("--list") || parsed.positionals.is_empty())
                    && revisions_ok(&parsed.positionals)
            })
        }
        "tag" => {
            parse_args(rest, "", &["--contains", "--format", "--merged", "--no-merged", "--points-at", "--sort"]).is_some_and(|parsed| {
                flags_allowed(
                    &parsed,
                    "ln0123456789",
                    &["--list", "--no-color"],
                    &["--color", "--contains", "--format", "--merged", "--no-merged", "--points-at", "--sort"],
                ) && (parsed.has("-l") || parsed.has("--list") || parsed.positionals.is_empty())
                    && revisions_ok(&parsed.positionals)
            })
        }
        "rev-parse" => parse_args(rest, "", &[]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "q",
                &[
                    "--abbrev-ref",
                    "--git-common-dir",
                    "--git-dir",
                    "--is-bare-repository",
                    "--is-inside-git-dir",
                    "--is-inside-work-tree",
                    "--is-shallow-repository",
                    "--quiet",
                    "--short",
                    "--show-cdup",
                    "--show-prefix",
                    "--show-toplevel",
                    "--symbolic-full-name",
                    "--verify",
                ],
                &["--short"],
            ) && parsed.values_ok(&["--short"], numeric)
                && revisions_ok(&parsed.positionals)
        }),
        "ls-files" => parse_args(rest, "", &["--exclude", "--with-tree"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "cdfikmostuvz",
                &[
                    "--cached",
                    "--deduplicate",
                    "--deleted",
                    "--directory",
                    "--eol",
                    "--error-unmatch",
                    "--full-name",
                    "--ignored",
                    "--killed",
                    "--modified",
                    "--no-empty-directory",
                    "--others",
                    "--recurse-submodules",
                    "--resolve-undo",
                    "--sparse",
                    "--stage",
                    "--unmerged",
                ],
                &["--abbrev", "--exclude", "--with-tree"],
            ) && parsed.values_ok(&["--abbrev"], numeric)
                && parsed.values_ok(&["--with-tree"], plain_revision)
                && revisions_ok(&parsed.positionals)
        }),
        "ls-tree" => parse_args(rest, "", &["--format"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "dlrtz",
                &["--full-name", "--full-tree", "--long", "--name-only", "--name-status", "--object-only"],
                &["--format"],
            ) && !parsed.positionals.is_empty()
                && revisions_ok(&parsed.positionals)
        }),
        "remote" => rest.is_empty() || rest == ["-v"] || rest == ["--verbose"],
        "describe" => parse_args(rest, "", &["--candidates", "--exclude", "--match"]).is_some_and(|parsed| {
            flags_allowed(
                &parsed,
                "",
                &["--all", "--always", "--broken", "--dirty", "--first-parent", "--long", "--tags"],
                &["--abbrev", "--candidates", "--exclude", "--match"],
            ) && parsed.values_ok(&["--abbrev", "--candidates"], numeric)
                && revisions_ok(&parsed.positionals)
        }),
        "blame" => git_blame_ok(rest, cwd),
        "cat-file" => parse_args(rest, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "est", &[], &[])
                && parsed.flags.len() == 1
                && parsed.positionals.len() == 1
                && revisions_ok(&parsed.positionals)
        }),
        "merge-base" => parse_args(rest, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "", &["--independent", "--is-ancestor", "--octopus"], &[])
                && parsed.positionals.len() >= 2
                && (!parsed.has("--is-ancestor") || parsed.positionals.len() == 2)
                && revisions_ok(&parsed.positionals)
        }),
        "symbolic-ref" => parse_args(rest, "", &[]).is_some_and(|parsed| {
            flags_allowed(&parsed, "q", &["--quiet", "--short"], &[])
                && parsed.positionals.len() == 1
                && (parsed.positionals[0] == "HEAD" || parsed.positionals[0].starts_with("refs/"))
                && revisions_ok(&parsed.positionals)
        }),
        "worktree" => match rest.split_first() {
            Some((action, tail)) if action == "list" => parse_args(tail, "", &[])
                .is_some_and(|parsed| flags_allowed(&parsed, "z", &["--porcelain"], &[]) && parsed.positionals.is_empty()),
            _ => false,
        },
        "stash" => match rest.split_first() {
            Some((action, tail)) if action == "list" => parse_args(tail, "n", &["--format", "--max-count"]).is_some_and(|parsed| {
                flags_allowed(&parsed, "", &["--oneline"], &["-n", "--format", "--max-count"])
                    && parsed.values_ok(&["-n", "--max-count"], numeric)
                    && parsed.positionals.is_empty()
            }),
            _ => false,
        },
        "rev-list" => {
            parse_args(rest, "n", &["--author", "--grep", "--max-count", "--max-parents", "--min-parents", "--since", "--skip", "--until"])
                .is_some_and(|parsed| {
                    flags_allowed(
                        &parsed,
                        "0123456789",
                        &[
                            "--all",
                            "--boundary",
                            "--branches",
                            "--count",
                            "--date-order",
                            "--first-parent",
                            "--left-right",
                            "--merges",
                            "--no-merges",
                            "--remotes",
                            "--reverse",
                            "--tags",
                            "--topo-order",
                        ],
                        &["-n", "--author", "--grep", "--max-count", "--max-parents", "--min-parents", "--since", "--skip", "--until"],
                    ) && parsed.values_ok(&["-n", "--max-count", "--max-parents", "--min-parents", "--skip"], numeric)
                        && revisions_ok(&parsed.positionals)
                })
        }
        "shortlog" => parse_args(rest, "", &["--format", "--group", "--since", "--until"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "ns", &["--numbered", "--summary"], &["--format", "--group", "--since", "--until"])
                && revisions_ok(&parsed.positionals)
        }),
        "reflog" => {
            // Bare or `show` only: any other first word is an action such as `expire` or
            // `delete`, which mutates the reflog, not a revision to read.
            let tail: &[String] = match rest.split_first() {
                None => rest,
                Some((action, tail)) if action == "show" => tail,
                Some((first, _)) if first.starts_with('-') => rest,
                Some(_) => return false,
            };
            parse_args(tail, "n", &["--date", "--format", "--max-count", "--pretty"]).is_some_and(|parsed| {
                flags_allowed(&parsed, "0123456789", &["--all", "--oneline"], &["-n", "--date", "--format", "--max-count", "--pretty"])
                    && parsed.values_ok(&["-n", "--max-count"], numeric)
                    && parsed.positionals.len() <= 1
                    && revisions_ok(&parsed.positionals)
            })
        }
        "name-rev" => parse_args(rest, "", &["--refs"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "", &["--all", "--name-only", "--tags"], &["--refs"]) && revisions_ok(&parsed.positionals)
        }),
        "for-each-ref" => parse_args(rest, "", &["--contains", "--count", "--format", "--merged", "--no-merged", "--points-at", "--sort"])
            .is_some_and(|parsed| {
                flags_allowed(
                    &parsed,
                    "",
                    &["--ignore-case", "--perl", "--python", "--shell", "--tcl"],
                    &["--contains", "--count", "--format", "--merged", "--no-merged", "--points-at", "--sort"],
                ) && parsed.values_ok(&["--count"], numeric)
                    && revisions_ok(&parsed.positionals)
            }),
        "show-ref" => parse_args(rest, "", &["--hash"]).is_some_and(|parsed| {
            flags_allowed(&parsed, "dq", &["--dereference", "--head", "--heads", "--quiet", "--tags", "--verify"], &["--hash"])
                && parsed.values_ok(&["--hash"], numeric)
                && revisions_ok(&parsed.positionals)
        }),
        _ => false,
    }
}

/// `git blame` of one named non-secret file, optionally at one revision.
fn git_blame_ok(args: &[String], cwd: &Path) -> bool {
    let (before, after): (&[String], &[String]) = match args.iter().position(|token| token == "--") {
        Some(split) => (&args[..split], &args[split + 1..]),
        None => (args, &[]),
    };
    let Some(parsed) = parse_args(before, "L", &["--date", "--ignore-rev", "--ignore-revs-file"]) else {
        return false;
    };
    if !flags_allowed(
        &parsed,
        "flnstw",
        &["--incremental", "--line-porcelain", "--porcelain", "--root", "--show-name", "--show-number", "--show-stats"],
        &["-L", "--date", "--ignore-rev", "--ignore-revs-file"],
    ) || !parsed.values_ok(&["--ignore-rev"], plain_revision)
        || !parsed.values_ok(&["--ignore-revs-file"], |path| plain_non_secret_path(path, cwd))
    {
        return false;
    }
    if after.is_empty() {
        parsed.positionals.len() == 1 && plain_non_secret_path(&parsed.positionals[0], cwd)
    } else {
        after.len() == 1 && parsed.positionals.len() <= 1 && revisions_ok(&parsed.positionals) && plain_non_secret_path(&after[0], cwd)
    }
}

/// Read-only hosting queries through `gh`: named list and view actions, plus a GET `gh api` call
/// to a public-resource endpoint. Anything that writes, opens a browser, or names an account,
/// credential or secret resource asks.
fn gh_ok(args: &[String]) -> bool {
    let Some((group, rest)) = args.split_first() else {
        return false;
    };
    if group == "--version" || group == "version" {
        return rest.is_empty();
    }
    if group == "api" {
        return gh_api_ok(rest);
    }
    let Some((action, tail)) = rest.split_first() else {
        return false;
    };
    // The most positionals the action may name; search terms are the exception.
    let max_positionals = match (group.as_str(), action.as_str()) {
        ("pr", "list" | "status")
        | ("issue", "list" | "status")
        | ("run", "list")
        | ("workflow", "list")
        | ("release", "list")
        | ("label", "list")
        | ("extension", "list") => 0,
        ("pr", "view" | "checks" | "diff")
        | ("issue", "view")
        | ("repo", "list" | "view")
        | ("run", "view")
        | ("workflow", "view")
        | ("release", "view") => 1,
        ("search", "code" | "commits" | "issues" | "prs" | "repos" | "users") => 64,
        _ => return false,
    };
    let Some(parsed) = parse_args(
        tail,
        "LRq",
        &[
            "--app",
            "--assignee",
            "--author",
            "--base",
            "--branch",
            "--commenter",
            "--created",
            "--event",
            "--extension",
            "--filename",
            "--head",
            "--involves",
            "--job",
            "--jq",
            "--json",
            "--label",
            "--language",
            "--license",
            "--limit",
            "--match",
            "--mention",
            "--merged-at",
            "--order",
            "--org",
            "--owner",
            "--path",
            "--repo",
            "--review-requested",
            "--reviewed-by",
            "--search",
            "--size",
            "--sort",
            "--state",
            "--status",
            "--team",
            "--topic",
            "--type",
            "--updated",
            "--user",
            "--visibility",
            "--workflow",
        ],
    ) else {
        return false;
    };
    if !flags_allowed(
        &parsed,
        "c",
        &[
            "--archived",
            "--comments",
            "--draft",
            "--exit-status",
            "--fork",
            "--internal",
            "--log",
            "--log-failed",
            "--merged",
            "--name-only",
            "--private",
            "--public",
            "--source",
            "--template",
            "--verbose",
        ],
        &[
            "-L",
            "-R",
            "-q",
            "--app",
            "--assignee",
            "--author",
            "--base",
            "--branch",
            "--commenter",
            "--created",
            "--event",
            "--extension",
            "--filename",
            "--head",
            "--involves",
            "--job",
            "--jq",
            "--json",
            "--label",
            "--language",
            "--license",
            "--limit",
            "--match",
            "--mention",
            "--merged-at",
            "--order",
            "--org",
            "--owner",
            "--path",
            "--repo",
            "--review-requested",
            "--reviewed-by",
            "--search",
            "--size",
            "--sort",
            "--state",
            "--status",
            "--team",
            "--topic",
            "--type",
            "--updated",
            "--user",
            "--visibility",
            "--workflow",
        ],
    ) {
        return false;
    }
    if !parsed.values_ok(&["-L", "--limit"], numeric)
        || !parsed.values_ok(&["-q", "--jq"], |filter| !filter.split(['.', '|']).any(|word| word == "env"))
    {
        return false;
    }
    // A diff prints content; only its file list is inspection.
    if group == "pr" && action == "diff" && !parsed.has("--name-only") {
        return false;
    }
    parsed.positionals.len() <= max_positionals
        && (group != "search" || !parsed.positionals.is_empty())
        && parsed.positionals.iter().all(|text| !secret_path_text(text) && !text.starts_with('-'))
}

/// `gh api` as a plain GET of a public resource. Field, input, header and method flags ask, as
/// does any endpoint under the authenticated account or naming a credential resource.
fn gh_api_ok(args: &[String]) -> bool {
    let Some(parsed) = parse_args(args, "qX", &["--jq", "--method"]) else {
        return false;
    };
    if !flags_allowed(&parsed, "i", &["--include", "--paginate", "--slurp"], &["-q", "-X", "--jq", "--method"])
        || !parsed.values_ok(&["-X", "--method"], |method| method == "GET")
        || !parsed.values_ok(&["-q", "--jq"], |filter| !filter.split(['.', '|']).any(|word| word == "env"))
    {
        return false;
    }
    let [endpoint] = parsed.positionals.as_slice() else {
        return false;
    };
    let endpoint = endpoint.strip_prefix('/').unwrap_or(endpoint);
    if endpoint.contains("..") || secret_path_text(endpoint) {
        return false;
    }
    if endpoint.split('/').any(|segment| matches!(segment, "keys" | "key" | "tokens" | "secrets" | "credentials")) {
        return false;
    }
    ["repos/", "orgs/", "users/", "search/", "rate_limit", "meta", "zen", "licenses", "gitignore", "emojis", "events"]
        .iter()
        .any(|prefix| endpoint == prefix.trim_end_matches('/') || endpoint.starts_with(prefix))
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
/// option; Accept edits and Auto allow once, and ask when the agent can't allow it just once, so a
/// read-only answer never becomes a standing grant.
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
