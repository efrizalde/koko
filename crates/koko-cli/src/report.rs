//! `koko report`: the terminal fallback for "the app won't start" (#133).
//!
//! Runs entirely locally, before any daemon connection, so it works when the
//! desktop app or the daemon cannot start. It reads the crash file the
//! desktop leaves beside its logs (`gpuix-crash.json`) and the tail of the
//! app log, redacts both the same way the in-app report sheet does (paths,
//! user and computer names, e-mail addresses, credentials, network
//! addresses), and prints a draft GitHub issue plus the prefilled-issue
//! address. Nothing is sent anywhere: the person reviews the printed text
//! and opens or pastes it themselves. The crash file is left in place, so
//! the next successful start still offers its own report.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// The public repository reports go to, matching the in-app report sheet.
const REPORT_REPO_URL: &str = "https://github.com/efrizalde/koko";
/// GitHub refuses an address much beyond this.
const URL_LIMIT: usize = 7000;
/// Each attachment's starting share of the body, before the address limit trims further.
const CRASH_LIMIT: usize = 4000;
const LOG_LIMIT: usize = 4000;
/// How much of a log file is read to find its last lines.
const LOG_TAIL_BYTES: u64 = 32 * 1024;

#[derive(Debug, Serialize)]
pub struct ReportDraft {
    pub title: String,
    pub body: String,
    pub url: String,
    pub crash_found: bool,
    pub log_found: bool,
}

/// The crash record the desktop writes (`apps/gpuix/src/shell/crash.ts`).
#[derive(Debug, Default)]
struct CrashRecord {
    at: String,
    version: Option<String>,
    os: String,
    arch: String,
    message: String,
    stack: Option<String>,
}

fn read_crash(dir: &Path) -> Option<CrashRecord> {
    let text = std::fs::read_to_string(dir.join("gpuix-crash.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let message = value.get("message")?.as_str()?.trim().to_string();
    if message.is_empty() {
        return None;
    }
    let field = |name: &str| value.get(name).and_then(|v| v.as_str()).map(str::to_string);
    Some(CrashRecord {
        at: field("at").unwrap_or_default(),
        version: field("version"),
        os: field("os").unwrap_or_default(),
        arch: field("arch").unwrap_or_default(),
        message,
        stack: field("stack"),
    })
}

fn crash_text(record: &CrashRecord) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(version) = &record.version {
        lines.push(format!("Koko {version}"));
    }
    let system = [record.os.as_str(), record.arch.as_str()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    if !system.is_empty() {
        lines.push(system);
    }
    if !record.at.is_empty() {
        lines.push(format!("At {}", record.at));
    }
    lines.push(record.message.clone());
    if let Some(stack) = &record.stack
        && stack != &record.message
    {
        lines.push(stack.clone());
    }
    lines.join("\n")
}

/// The last bytes of a file as text, dropping a first partial line.
fn tail_of_file(file: &Path, max_bytes: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut handle) = std::fs::File::open(file) else { return String::new() };
    let Ok(size) = handle.metadata().map(|meta| meta.len()) else { return String::new() };
    if size == 0 {
        return String::new();
    }
    let start = size.saturating_sub(max_bytes);
    if handle.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buffer = Vec::with_capacity((size - start) as usize);
    if handle.read_to_end(&mut buffer).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&buffer).into_owned();
    if start > 0 {
        match text.find('\n') {
            Some(index) => text[index + 1..].to_string(),
            None => String::new(),
        }
    } else {
        text
    }
}

/// The app log's last lines: the desktop's own error log, or the daemon's when the desktop wrote none.
fn app_log_tail(dir: &Path) -> String {
    let desktop = tail_of_file(&dir.join("gpuix-errors.log"), LOG_TAIL_BYTES);
    if !desktop.trim().is_empty() {
        return desktop.trim().to_string();
    }
    tail_of_file(&dir.join("daemon.log"), LOG_TAIL_BYTES).trim().to_string()
}

/// Names that must not reach a public issue: the home folder, the account
/// name, and the computer name, as this process can learn them.
struct Names {
    homes: Vec<String>,
    words: Vec<String>,
}

fn local_names() -> Names {
    let mut homes = Vec::new();
    let mut words = Vec::new();
    if let Some(base) = directories::BaseDirs::new() {
        let home = base.home_dir().to_string_lossy().into_owned();
        if let Some(name) = base.home_dir().file_name().and_then(|n| n.to_str()) {
            words.push(name.to_string());
        }
        homes.push(home);
    }
    for key in ["USER", "USERNAME", "HOSTNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(key) {
            words.push(value);
        }
    }
    if let Ok(host) = std::fs::read_to_string("/etc/hostname") {
        words.push(host.trim().to_string());
    }
    Names { homes, words }
}

const SECRET: &str = "<redacted>";
const PATH_MARK: &str = "<path>";

const SECRET_NEEDLES: [&str; 16] = [
    "token",
    "secret",
    "password",
    "passwd",
    "pwd",
    "api_key",
    "apikey",
    "api-key",
    "auth",
    "credential",
    "cookie",
    "session",
    "private_key",
    "private-key",
    "signature",
    "bearer",
];

/// Whether a `key` names a credential in `key=value` / `key: value` form.
fn secret_key(key: &str) -> bool {
    let key = key.trim_matches(|c: char| matches!(c, '"' | '\'' | '`')).to_ascii_lowercase();
    SECRET_NEEDLES.iter().any(|needle| key.contains(needle))
}

/// A quote that may be escaped, at `at`: the quote byte and how many bytes it spans.
fn delimiter_at(bytes: &[u8], at: usize) -> Option<(u8, usize)> {
    match bytes.get(at) {
        Some(quote @ (b'"' | b'\'')) => Some((*quote, 1)),
        Some(b'\\') => match bytes.get(at + 1) {
            Some(quote @ (b'"' | b'\'')) => Some((*quote, 2)),
            _ => None,
        },
        _ => None,
    }
}

fn skip_blanks(bytes: &[u8], mut at: usize) -> usize {
    while matches!(bytes.get(at), Some(b' ' | b'\t')) {
        at += 1;
    }
    at
}

/// The end of the credential key starting at `at`, when it is one.
fn secret_key_end(bytes: &[u8], at: usize) -> Option<usize> {
    let mut end = at;
    while matches!(bytes.get(end), Some(byte) if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')) {
        end += 1;
    }
    (end > at && secret_key(std::str::from_utf8(&bytes[at..end]).ok()?)).then_some(end)
}

/// A quoted credential value starting at `at`: where the value starts, its quote, and the backslashes before that
/// quote. Mirrors `maskQuotedSecrets` in `packages/koko-client/src/report.ts`.
fn quoted_secret_at(bytes: &[u8], at: usize) -> Option<(usize, u8, usize)> {
    // A header inside a quoted log line: `\"Cookie: session=...\"`. The opening quote closes the value.
    if let Some((quote, len)) = delimiter_at(bytes, at) {
        let rest = &bytes[at + len..bytes.len().min(at + len + "authorization".len())];
        let lower = std::str::from_utf8(rest).ok()?.to_ascii_lowercase();
        for header in ["set-cookie", "cookie", "authorization"] {
            if lower.starts_with(header) {
                let after_name = skip_blanks(bytes, at + len + header.len());
                if bytes.get(after_name) == Some(&b':') {
                    return Some((skip_blanks(bytes, after_name + 1), quote, len - 1));
                }
            }
        }
    }
    // A flag: `--password "correct horse"`, or the same pair as quoted arguments.
    if bytes[at..].starts_with(b"--")
        && let Some(key_end) = secret_key_end(bytes, at + 2)
    {
        let after_key = skip_blanks(bytes, key_end);
        if after_key > key_end
            && let Some((quote, len)) = delimiter_at(bytes, after_key)
        {
            return Some((after_key + len, quote, len - 1));
        }
        if let Some((_, len)) = delimiter_at(bytes, key_end) {
            let comma = skip_blanks(bytes, key_end + len);
            if bytes.get(comma) == Some(&b',')
                && let Some((quote, len)) = delimiter_at(bytes, skip_blanks(bytes, comma + 1))
            {
                let value = skip_blanks(bytes, comma + 1);
                return Some((value + len, quote, len - 1));
            }
        }
    }
    // A key with a quoted value: `\"password\": \"correct horse\"`.
    let key_start = match delimiter_at(bytes, at) {
        Some((_, len)) => at + len,
        None => {
            // Mid-word positions are covered by the word's own start.
            if at > 0 && (bytes[at - 1].is_ascii_alphanumeric() || matches!(bytes[at - 1], b'_' | b'.' | b'-')) {
                return None;
            }
            at
        }
    };
    let key_end = secret_key_end(bytes, key_start)?;
    let after_key = match delimiter_at(bytes, key_end) {
        Some((_, len)) => key_end + len,
        None => key_end,
    };
    let separator = skip_blanks(bytes, after_key);
    if !matches!(bytes.get(separator), Some(b':' | b'=')) {
        return None;
    }
    let value = skip_blanks(bytes, separator + 1);
    let (quote, len) = delimiter_at(bytes, value)?;
    Some((value + len, quote, len - 1))
}

/// Quoted credential values masked to their closing quote. A log line that carries JSON as text escapes its quotes,
/// and a quoted flag value can hold spaces, so the word-sized rules below would leave everything after the first
/// space readable. A quote inside the value is escaped one level deeper than the closing quote (`\\\"` inside
/// `\"...\"`, `\"` inside `"..."`), so the closing quote is the one with the same number of backslashes before it as
/// the opening quote. An unterminated value is masked to the end of its line.
fn mask_quoted_secrets(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut at = 0;
    while at < bytes.len() {
        let Some((value_start, quote, slashes)) = quoted_secret_at(bytes, at) else {
            at += 1;
            continue;
        };
        let mut end = value_start;
        while end < bytes.len() && bytes[end] != b'\n' {
            if bytes[end] == quote {
                let mut run = 0;
                while end > run && bytes[end - run - 1] == b'\\' {
                    run += 1;
                }
                if run == slashes {
                    break;
                }
            }
            end += 1;
        }
        let closed = end < bytes.len() && bytes[end] == quote;
        out.push_str(&text[cursor..value_start]);
        out.push_str(SECRET);
        if closed {
            out.push_str(&text[end - slashes..=end]);
            cursor = end + 1;
        } else {
            cursor = end;
        }
        at = cursor;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Known credential shapes, by prefix.
fn token_shape(word: &str) -> bool {
    let prefixes = [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "sk-ant-",
        "sk-proj-",
        "sk-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
        "AKIA",
        "ASIA",
        "AIza",
    ];
    if prefixes.iter().any(|prefix| word.starts_with(prefix)) && word.len() >= 16 {
        return true;
    }
    // A JWT: three base64url runs, the first naming its header.
    word.starts_with("eyJ") && word.matches('.').count() == 2 && word.len() >= 24
}

/// A long mixed run of letters and digits that is not a word, a UUID, or a commit hash: a pasted key.
fn long_secret_run(word: &str) -> bool {
    if word.len() < 32 || !word.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '/' | '=' | '-')) {
        return false;
    }
    let letters = word.chars().any(|c| c.is_ascii_alphabetic());
    let digits = word.chars().any(|c| c.is_ascii_digit());
    if !letters || !digits {
        return false;
    }
    if word.len() == 40 && word.chars().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    let uuid = word.len() == 36 && word.chars().filter(|c| *c == '-').count() == 4;
    !uuid
}

fn looks_like_email(word: &str) -> bool {
    let Some((local, domain)) = word.split_once('@') else { return false };
    !local.is_empty()
        && domain.contains('.')
        && domain.rsplit('.').next().is_some_and(|tld| tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic()))
        && !domain.contains('/')
}

fn looks_like_ip(word: &str) -> bool {
    let host = word.rsplit_once(':').map_or(
        word,
        |(host, port)| {
            if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() { host } else { word }
        },
    );
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|part| {
            !part.is_empty() && part.len() <= 3 && part.chars().all(|c| c.is_ascii_digit()) && part.parse::<u16>().is_ok_and(|n| n <= 255)
        })
        && host != "127.0.0.1"
        && host != "0.0.0.0"
}

fn local_hostname(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    [".ts.net", ".local", ".lan", ".internal", ".home.arpa", ".localdomain"].iter().any(|suffix| lower.ends_with(suffix))
}

/// An absolute path on any OS: Unix roots where a person's files live, a
/// Windows drive path, a UNC share, or a `~/` path.
fn looks_like_path(word: &str) -> bool {
    if word.starts_with("~/") || word.starts_with("~\\") {
        return true;
    }
    let bytes = word.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\') {
        return true;
    }
    if word.starts_with("\\\\") {
        return true;
    }
    const ROOTS: [&str; 19] = [
        "/Users/",
        "/home/",
        "/root/",
        "/var/",
        "/private/",
        "/tmp/",
        "/opt/",
        "/mnt/",
        "/Volumes/",
        "/srv/",
        "/run/",
        "/media/",
        "/etc/",
        "/usr/",
        "/snap/",
        "/workspace/",
        "/workspaces/",
        "/app/",
        "/data/",
    ];
    ROOTS.iter().any(|root| word.starts_with(root))
}

/// A URL with its userinfo and credential query values removed.
fn redact_url(word: &str) -> String {
    let Some((scheme, rest)) = word.split_once("://") else { return word.to_string() };
    let rest = match rest.rsplit_once('@') {
        // `user:password@host`: only when the `@` comes before any path.
        Some((userinfo, host)) if !userinfo.contains('/') => format!("{SECRET}@{host}"),
        _ => rest.to_string(),
    };
    let (base, query) = match rest.split_once('?') {
        Some((base, query)) => (base.to_string(), Some(query.to_string())),
        None => (rest, None),
    };
    match query {
        None => format!("{scheme}://{base}"),
        Some(query) => {
            let cleaned = query
                .split('&')
                .map(|pair| match pair.split_once('=') {
                    Some((key, _)) if secret_key(key) => format!("{key}={SECRET}"),
                    _ => pair.to_string(),
                })
                .collect::<Vec<_>>()
                .join("&");
            format!("{scheme}://{base}?{cleaned}")
        }
    }
}

/// One whitespace-delimited word, redacted. `previous` is the word before it,
/// so `Bearer <value>` loses its value.
fn redact_word(word: &str, previous: Option<&str>, names: &Names) -> String {
    // Keep surrounding punctuation (brackets, quotes, commas) in place.
    let lead_len = word.len() - word.trim_start_matches(['(', '[', '{', '"', '\'', '`', '<']).len();
    let trail_len = word.len() - word.trim_end_matches([')', ']', '}', '"', '\'', '`', ',', ';', '>']).len();
    if lead_len + trail_len >= word.len() {
        return word.to_string();
    }
    let (lead, rest) = word.split_at(lead_len);
    let (core, trail) = rest.split_at(rest.len() - trail_len);
    let wrap = |replacement: &str| format!("{lead}{replacement}{trail}");
    // The home folder was already replaced whole; what follows it is the
    // person's own filing and goes with it.
    if rest.starts_with("path>/") || rest.starts_with("path>\\") {
        return format!("{}{PATH_MARK}{trail}", lead.trim_end_matches('<'));
    }
    // A marker this redaction already wrote is finished text, not a value
    // to redact again (its closing bracket reads as trailing punctuation).
    if core.ends_with("<redacted") || core == "redacted" {
        return word.to_string();
    }

    if matches!(previous, Some(prev) if ["bearer", "basic", "token"].contains(&prev.trim_end_matches(':').to_ascii_lowercase().as_str()))
        && core.len() >= 8
        && core != "redacted"
    {
        return wrap(SECRET);
    }
    if core.contains("://") {
        // A pairing link carries its one-time code and address whole.
        if core.to_ascii_lowercase().contains("://pair?") {
            return wrap("<pairing link>");
        }
        return wrap(&redact_url(core));
    }
    // `key=value` and `key: value` (the value here, when it is one word).
    for separator in ['=', ':'] {
        if let Some((key, value)) = core.split_once(separator)
            && !value.is_empty()
            && secret_key(key)
            && !key.contains('/')
        {
            // A quoted value already masked above keeps the rest of its word, such as the next field of compact
            // escaped JSON; every quoted credential in the word was masked in that pass.
            if ["\"<redacted", "'<redacted", "\\\"<redacted", "\\'<redacted"].iter().any(|masked| value.starts_with(masked)) {
                return word.to_string();
            }
            return wrap(&format!("{key}{separator}{SECRET}"));
        }
    }
    if looks_like_email(core) {
        return wrap("<email>");
    }
    if looks_like_path(core) {
        return wrap(PATH_MARK);
    }
    if looks_like_ip(core) || local_hostname(core) {
        return wrap("<address>");
    }
    if token_shape(core) || long_secret_run(core) {
        return wrap(SECRET);
    }
    for name in &names.words {
        if name.len() >= 3
            && !["root", "user", "admin", "name", "home", "test", "this", "local"].contains(&name.to_ascii_lowercase().as_str())
            && core.eq_ignore_ascii_case(name)
        {
            return wrap("<user>");
        }
    }
    word.to_string()
}

/// `text` with local paths, names, e-mail addresses, credentials, pairing
/// links, and network addresses replaced, mirroring `redactForReport` in
/// `packages/koko-client/src/report.ts`. Safe to call twice.
fn redact(text: &str, names: &Names) -> String {
    let mut out = mask_quoted_secrets(text);
    // The home folder first, whole, in both separator spellings.
    let mut homes: Vec<&String> = names.homes.iter().collect();
    homes.sort_by_key(|home| std::cmp::Reverse(home.len()));
    for home in homes {
        let trimmed = home.trim_end_matches(['/', '\\']);
        if trimmed.len() >= 3 {
            out = out.replace(trimmed, PATH_MARK);
            out = out.replace(&trimmed.replace('/', "\\"), PATH_MARK);
        }
    }
    // Whole header values: a cookie header carries several credentials at once.
    let out = out
        .lines()
        .map(|line| {
            let lower = line.trim_start().to_ascii_lowercase();
            for header in ["cookie:", "set-cookie:", "authorization:"] {
                if lower.starts_with(header) {
                    let indent = &line[..line.len() - line.trim_start().len()];
                    let name = &line.trim_start()[..header.len()];
                    return format!("{indent}{name} {SECRET}");
                }
            }
            line.to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    // Private keys, whole blocks.
    let out = match out.find("-----BEGIN") {
        Some(start) if out[start..].contains("PRIVATE KEY-----") => {
            let end = out[start..]
                .find("-----END")
                .and_then(|at| out[start + at..].find("-----").map(|close| start + at + close + 5))
                .unwrap_or(out.len());
            format!("{}{}{}", &out[..start], SECRET, &out[end..])
        }
        _ => out,
    };
    // Word by word, keeping the original spacing.
    let mut result = String::with_capacity(out.len());
    let mut previous: Option<String> = None;
    let mut word = String::new();
    let flush = |word: &mut String, result: &mut String, previous: &mut Option<String>| {
        if !word.is_empty() {
            result.push_str(&redact_word(word, previous.as_deref(), names));
            *previous = Some(std::mem::take(word));
        }
    };
    for ch in out.chars() {
        if ch.is_whitespace() {
            flush(&mut word, &mut result, &mut previous);
            result.push(ch);
        } else {
            word.push(ch);
        }
    }
    flush(&mut word, &mut result, &mut previous);
    result
}

/// A fence long enough that `text` cannot end the code block early.
fn fence_for(text: &str) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    "`".repeat((longest + 1).max(3))
}

/// The head of `text`: a crash's cause and first frames come first.
fn head_of(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let head: String = text.chars().take(limit).collect();
    format!("{}\n[…]", head.trim_end())
}

/// The newest whole lines of `text` that fit `limit`: a log's end is where the crash happened.
fn tail_of(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let tail: String = text.chars().skip(text.chars().count() - limit).collect();
    match tail.find('\n') {
        Some(index) => format!("[…]\n{}", tail[index + 1..].trim_start()),
        None => format!("[…]\n{}", tail.trim_start()),
    }
}

fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn issue_url(title: &str, body: &str) -> String {
    format!("{REPORT_REPO_URL}/issues/new?title={}&body={}", percent_encode(title), percent_encode(body))
}

/// Compose the draft from what is on disk. Pure over its inputs, so the
/// redaction and trimming are testable without a real data folder.
fn compose(crash: Option<&CrashRecord>, log: &str, describe: Option<&str>, title_override: Option<&str>, names: &Names) -> ReportDraft {
    let clean = |text: &str| redact(text, names);
    let title = match title_override.map(str::trim).filter(|t| !t.is_empty()) {
        Some(title) => clean(title).replace('\n', " "),
        None => match crash {
            Some(record) => format!("Crash: {}", clean(&record.message).replace('\n', " ")),
            None => "Koko did not start".to_string(),
        },
    };
    let title: String = title.chars().take(140).collect();
    let mut crash_part = crash.map(|record| head_of(clean(&crash_text(record)).trim(), CRASH_LIMIT)).unwrap_or_default();
    let mut log_part = tail_of(clean(log).trim(), LOG_LIMIT);
    let version = crash.and_then(|record| record.version.clone()).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let system = match crash {
        Some(record) if !record.os.is_empty() => {
            [record.os.as_str(), record.arch.as_str()].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ")
        }
        _ => format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
    };
    let compose_body = |crash_part: &str, log_part: &str| {
        let mut lines: Vec<String> = vec!["**What I was doing**".into(), String::new()];
        if let Some(describe) = describe.map(str::trim).filter(|d| !d.is_empty()) {
            lines.push(clean(describe));
            lines.push(String::new());
        }
        if crash.is_some() {
            let fence = fence_for(crash_part);
            lines.extend(["**Crash**".into(), fence.clone(), crash_part.to_string(), fence, String::new()]);
        } else {
            lines.extend([
                "**Problem**".into(),
                "Koko did not start, and no crash file was left behind. This draft was composed from the terminal with `koko report`."
                    .into(),
                String::new(),
            ]);
        }
        if !log_part.is_empty() {
            let fence = fence_for(log_part);
            lines.extend(["**App log (last lines)**".into(), fence.clone(), log_part.to_string(), fence, String::new()]);
        }
        lines.extend(["**This computer**".into(), format!("- Koko {}", clean(&version)), format!("- {}", clean(&system))]);
        lines.join("\n").trim_end().to_string()
    };
    let mut body = compose_body(&crash_part, &log_part);
    // Trim until the issue address carries the body whole: the log gives up
    // its oldest lines first, then the crash its last frames, so the printed
    // draft and the address carry identical text.
    while issue_url(&title, &body).len() > URL_LIMIT && (!log_part.is_empty() || crash_part.chars().count() > 200) {
        if !log_part.is_empty() {
            let kept = log_part.chars().count() * 7 / 10;
            log_part = tail_of(log_part.trim_start_matches("[…]\n"), kept);
            if log_part.chars().count() <= 8 {
                log_part = String::new();
            }
        } else {
            let kept = crash_part.chars().count() * 8 / 10;
            crash_part = head_of(crash_part.trim_end_matches("\n[…]"), kept);
        }
        body = compose_body(&crash_part, &log_part);
    }
    ReportDraft { url: issue_url(&title, &body), title, body, crash_found: crash.is_some(), log_found: !log.trim().is_empty() }
}

/// The data folder the desktop and daemon use: `--data-dir`, then
/// `KOKO_DATA_DIR`, then `~/.koko`.
fn data_dir(override_dir: Option<PathBuf>) -> Option<PathBuf> {
    override_dir
        .or_else(|| std::env::var_os("KOKO_DATA_DIR").map(PathBuf::from))
        .or_else(|| directories::BaseDirs::new().map(|base| base.home_dir().join(".koko")))
}

/// Print the draft. Never connects, never sends, never consumes the crash file.
pub fn run(data_dir_override: Option<PathBuf>, describe: Option<String>, title: Option<String>, json: bool) -> anyhow::Result<()> {
    let Some(dir) = data_dir(data_dir_override) else {
        anyhow::bail!("could not find your home folder; pass --data-dir with Koko's data folder");
    };
    let crash = read_crash(&dir);
    let log = app_log_tail(&dir);
    let draft = compose(crash.as_ref(), &log, describe.as_deref(), title.as_deref(), &local_names());
    if json {
        println!("{}", serde_json::to_string_pretty(&draft)?);
        return Ok(());
    }
    println!("{}\n\n{}", draft.title, draft.body);
    println!("\n---\nNothing has been sent. Review the draft above, then open it on GitHub:\n{}", draft.url);
    if draft.crash_found {
        println!("The crash file was left in place, so the next start still offers its own report.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names() -> Names {
        Names { homes: vec!["/home/ada".to_string()], words: vec!["ada".to_string(), "ada-laptop".to_string()] }
    }

    #[test]
    fn redaction_removes_paths_names_emails_and_credentials() {
        let text = "boom at /home/ada/projects/secret-app/src/main.ts:4 for ada@example.com on ada-laptop\n\
                    token=supersecretvalue Authorization: Bearer abcdefghijklmnop\n\
                    see https://user:hunter2@example.com/x?token=abc123&ok=1 and ghp_1234567890abcdefghij\n\
                    windows C:\\Users\\ada\\koko\\log.txt peer 192.168.1.20 host ada-laptop.local loopback 127.0.0.1";
        let cleaned = redact(text, &names());
        for leaked in [
            "ada@example.com",
            "supersecretvalue",
            "abcdefghijklmnop",
            "hunter2",
            "abc123",
            "ghp_1234567890abcdefghij",
            "192.168.1.20",
            "ada-laptop",
            "/home/ada",
            "C:\\Users",
        ] {
            assert!(!cleaned.contains(leaked), "{leaked} leaked in: {cleaned}");
        }
        assert!(cleaned.contains("127.0.0.1"), "loopback stays: {cleaned}");
        assert_eq!(redact(&cleaned, &names()), cleaned, "redaction is idempotent");
    }

    #[test]
    fn redaction_masks_quoted_credentials_whole() {
        let cases = [
            (
                r#"request {\"password\": \"correct horse battery\", \"ok\": true} done"#,
                r#"request {\"password\": \"<redacted>\", \"ok\": true} done"#,
            ),
            (r#"{\"access_token\":\"abc def ghi\",\"name\":\"x\"}"#, r#"{\"access_token\":\"<redacted>\",\"name\":\"x\"}"#),
            (r#"{"password": "correct horse", "ok": true}"#, r#"{"password": "<redacted>", "ok": true}"#),
            // A quote inside the value is escaped one level deeper than the closing quote.
            (r#"{\"password\": \"say \\\"hello world\\\" now\", \"ok\": true}"#, r#"{\"password\": \"<redacted>\", \"ok\": true}"#),
            (
                r#"headers {\"Cookie: session=first value; theme=second\", \"ok\": true}"#,
                r#"headers {\"Cookie: <redacted>\", \"ok\": true}"#,
            ),
            (r#"run --password "correct horse battery" --verbose"#, r#"run --password "<redacted>" --verbose"#),
            (r#"argv [\"--password\", \"correct horse\", \"--verbose\"]"#, r#"argv [\"--password\", \"<redacted>\", \"--verbose\"]"#),
        ];
        for (input, expected) in cases {
            assert_eq!(redact(input, &names()), expected, "{input}");
            assert_eq!(redact(expected, &names()), expected, "redacting twice: {expected}");
        }
    }

    #[test]
    fn compose_without_a_crash_still_drafts_from_the_log() {
        let draft =
            compose(None, "daemon failed to bind /home/ada/.koko/daemon.sock", Some("clicked the icon, nothing opened"), None, &names());
        assert_eq!(draft.title, "Koko did not start");
        assert!(!draft.crash_found && draft.log_found);
        assert!(draft.body.contains("clicked the icon, nothing opened"));
        assert!(!draft.body.contains("/home/ada"), "{}", draft.body);
        assert!(draft.url.starts_with("https://github.com/efrizalde/koko/issues/new?title="));
        assert!(draft.url.len() <= URL_LIMIT);
    }

    #[test]
    fn compose_with_a_crash_titles_and_trims_to_the_url_limit() {
        let record = CrashRecord {
            at: "2026-12-17T00:00:00Z".into(),
            version: Some("0.2.9".into()),
            os: "Linux 6.8.0".into(),
            arch: "x64".into(),
            message: "render exploded for ada".into(),
            stack: Some("at paint (/home/ada/app/src/main.ts:9:3)".into()),
        };
        let log = (0..400).map(|i| format!("log line {i} with some padding text to fill the tail")).collect::<Vec<_>>().join("\n");
        let draft = compose(Some(&record), &log, None, None, &names());
        assert!(draft.title.starts_with("Crash: render exploded"), "{}", draft.title);
        assert!(draft.crash_found);
        assert!(!draft.body.contains("/home/ada"), "{}", draft.body);
        assert!(draft.url.len() <= URL_LIMIT, "url is {} chars", draft.url.len());
    }

    #[test]
    fn a_title_override_wins_and_is_redacted() {
        let draft = compose(None, "", None, Some("ada cannot start Koko"), &names());
        assert!(!draft.title.contains("ada"), "{}", draft.title);
        assert!(!draft.log_found);
    }
}
