//! Bounded, redacted diagnostics for provider events Koko does not map.
//!
//! Harnesses evolve faster than the event mapping. When a driver meets a frame,
//! notification or event type it does not recognize, it records it here instead
//! of dropping it silently: harness, native type name, a count, first/last seen
//! times, and a few size-capped structural previews. The previews are redacted
//! before they are stored (credential-shaped keys and assignments, authorization
//! and cookie headers, URL credentials, bearer tokens, environment tuples and
//! serialized JSON containers), and image or binary payloads are stripped to
//! metadata. Nothing here leaves the machine on its own: the daemon serves the
//! snapshot to local clients, and samples reach a problem report only when the
//! person adds them in the review sheet.
//!
//! Capture is cheap on hot paths. Recognized traffic never reaches this module;
//! an unrecognized type costs one map lookup and a counter increment, and the
//! sanitizer runs only while a type still has sample room, so a flood of
//! delta-shaped unknown events keeps counts, not bodies.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

/// Distinct (harness, type) pairs kept at once. A harness inventing endless type
/// names cannot grow this without bound; new types past the cap are dropped.
pub const MAX_TYPES: usize = 64;
/// Previews kept per type. Later events of the same type only move the count.
pub const MAX_SAMPLES_PER_TYPE: usize = 3;
/// Serialized size cap for one stored preview.
pub const MAX_SAMPLE_BYTES: usize = 2048;
/// Entries not seen for this long are pruned on the next record or snapshot.
pub const EXPIRY_SECS: i64 = 48 * 60 * 60;

const MAX_DEPTH: usize = 10;
const MAX_KEYS: usize = 32;
const MAX_ITEMS: usize = 16;
const MAX_STRING_CHARS: usize = 256;
const MAX_TYPE_CHARS: usize = 128;
/// A serialized JSON container longer than this is treated as plain text.
const MAX_JSON_CONTAINER_BYTES: usize = 64 * 1024;

const REDACTED: &str = "<redacted>";

/// One unrecognized event type from one harness, as stored and as served.
#[derive(Debug, Clone, PartialEq)]
pub struct UnrecognizedEntry {
    pub harness: String,
    pub native_type: String,
    pub count: u64,
    pub first_seen: i64,
    pub last_seen: i64,
    pub samples: Vec<Value>,
}

#[derive(Default)]
struct Registry {
    entries: BTreeMap<(String, String), UnrecognizedEntry>,
}

impl Registry {
    fn prune(&mut self, now: i64) {
        self.entries.retain(|_, entry| now - entry.last_seen <= EXPIRY_SECS);
    }

    fn record(&mut self, harness: &str, native_type: &str, payload: &Value, now: i64) {
        let native_type = clean_type_name(native_type);
        if native_type.is_empty() || is_heartbeat(&native_type) {
            return;
        }
        self.prune(now);
        let key = (harness.to_string(), native_type.clone());
        if !self.entries.contains_key(&key) && self.entries.len() >= MAX_TYPES {
            return;
        }
        let entry = self.entries.entry(key).or_insert_with(|| UnrecognizedEntry {
            harness: harness.to_string(),
            native_type,
            count: 0,
            first_seen: now,
            last_seen: now,
            samples: Vec::new(),
        });
        entry.count = entry.count.saturating_add(1);
        entry.last_seen = now;
        if entry.samples.len() < MAX_SAMPLES_PER_TYPE {
            entry.samples.push(bounded_sample(payload));
        }
    }

    fn snapshot(&mut self, now: i64) -> Vec<UnrecognizedEntry> {
        self.prune(now);
        let mut entries: Vec<UnrecognizedEntry> = self.entries.values().cloned().collect();
        entries.sort_by(|a, b| {
            b.last_seen.cmp(&a.last_seen).then_with(|| a.harness.cmp(&b.harness)).then_with(|| a.native_type.cmp(&b.native_type))
        });
        entries
    }
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

/// Record one event of a type the driver does not map. Recognized-but-ignored
/// traffic (heartbeats, keep-alives) must not be passed here; heartbeat-shaped
/// names are filtered again as a backstop.
pub fn record_unrecognized(harness: &str, native_type: &str, payload: &Value) {
    if let Ok(mut registry) = registry().lock() {
        registry.record(harness, native_type, payload, now_secs());
    }
}

/// Every captured entry, newest activity first. Expired entries are pruned.
pub fn unrecognized_snapshot() -> Vec<UnrecognizedEntry> {
    registry().lock().map(|mut registry| registry.snapshot(now_secs())).unwrap_or_default()
}

/// Drop every captured entry (the person's Clear action in settings).
pub fn clear_unrecognized() {
    if let Ok(mut registry) = registry().lock() {
        registry.entries.clear();
    }
}

fn clean_type_name(native_type: &str) -> String {
    native_type.chars().filter(|c| !c.is_control()).take(MAX_TYPE_CHARS).collect::<String>().trim().to_string()
}

fn is_heartbeat(native_type: &str) -> bool {
    let normalized: String = native_type.chars().filter(|c| c.is_ascii_alphanumeric()).flat_map(char::to_lowercase).collect();
    matches!(normalized.as_str(), "keepalive" | "heartbeat" | "ping" | "pong")
}

/// The stored preview for one payload: sanitized, then size-capped. The cap is
/// applied after redaction, so truncation can never resurrect a secret tail.
fn bounded_sample(payload: &Value) -> Value {
    let sanitized = sanitize(payload, 0);
    let serialized = sanitized.to_string();
    if serialized.len() <= MAX_SAMPLE_BYTES {
        return sanitized;
    }
    let mut preview: String = serialized.chars().take(MAX_SAMPLE_BYTES - 64).collect();
    preview.push_str("…<truncated>");
    let mut object = Map::new();
    object.insert("<truncated preview>".to_string(), Value::String(preview));
    Value::Object(object)
}

/// A bounded, redacted structural preview of `value`. Depth, items per array,
/// keys per object and string length are all capped; the depth cap is deep
/// enough to clear real tool envelopes, which nest several levels before the
/// interesting fields appear.
pub fn sanitize_preview(value: &Value) -> Value {
    sanitize(value, 0)
}

fn sanitize(value: &Value, depth: usize) -> Value {
    if depth > MAX_DEPTH {
        return Value::String("<truncated: depth>".to_string());
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(text) => Value::String(sanitize_string(text, depth)),
        Value::Array(items) => {
            // An environment tuple: ["NAME", value]. The name stays (it is the
            // diagnostic signal); the value never does.
            if items.len() == 2
                && let Some(name) = items[0].as_str()
                && (is_env_name(name) || sensitive_key(name))
            {
                return Value::Array(vec![Value::String(name.to_string()), Value::String(REDACTED.to_string())]);
            }
            let mut out: Vec<Value> = items.iter().take(MAX_ITEMS).map(|item| sanitize(item, depth + 1)).collect();
            if items.len() > MAX_ITEMS {
                out.push(Value::String(format!("<truncated: {} more items>", items.len() - MAX_ITEMS)));
            }
            Value::Array(out)
        }
        Value::Object(object) => sanitize_object(object, depth),
    }
}

fn sanitize_object(object: &Map<String, Value>, depth: usize) -> Value {
    let usage_shape = is_usage_shape(object);
    // A {name|key, value} pair naming a credential or environment variable:
    // keep the name, redact the value, whatever shape the value has.
    let pair_name = ["name", "key"].iter().find_map(|field| object.get(*field).and_then(Value::as_str));
    let pair_is_sensitive = pair_name.is_some_and(|name| is_env_name(name) || sensitive_key(name)) && object.contains_key("value");

    let mut out = Map::new();
    for (key, value) in object.iter().take(MAX_KEYS) {
        let cleaned = if pair_is_sensitive && key == "value" {
            Value::String(REDACTED.to_string())
        } else if usage_shape && is_usage_counter(key) && value.is_number() {
            // Usage counters are allowlisted only inside a known usage shape,
            // so a payload borrowing a counter name elsewhere stays redacted.
            value.clone()
        } else if sensitive_key(key) {
            Value::String(REDACTED.to_string())
        } else if is_env_container(key) {
            sanitize_env_container(value, depth)
        } else if is_binary_key(key) && value.as_str().is_some_and(|text| text.len() > 64) {
            Value::String(binary_placeholder(value.as_str().unwrap_or_default()))
        } else {
            sanitize(value, depth + 1)
        };
        out.insert(key.clone(), cleaned);
    }
    if object.len() > MAX_KEYS {
        out.insert("<truncated>".to_string(), Value::String(format!("{} more keys", object.len() - MAX_KEYS)));
    }
    Value::Object(out)
}

/// An `env`/`environment` object: variable names are kept, every value redacted.
fn sanitize_env_container(value: &Value, depth: usize) -> Value {
    match value {
        Value::Object(object) => {
            let mut out = Map::new();
            for key in object.keys().take(MAX_KEYS) {
                out.insert(key.clone(), Value::String(REDACTED.to_string()));
            }
            if object.len() > MAX_KEYS {
                out.insert("<truncated>".to_string(), Value::String(format!("{} more keys", object.len() - MAX_KEYS)));
            }
            Value::Object(out)
        }
        other => sanitize(other, depth + 1),
    }
}

fn normalized(key: &str) -> String {
    key.chars().filter(|c| c.is_ascii_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Whether a key names a credential. Over-redacting is the safe direction.
fn sensitive_key(key: &str) -> bool {
    let key = normalized(key);
    if key == "author" || key == "authors" {
        return false;
    }
    const NEEDLES: [&str; 16] = [
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "privatekey",
        "signature",
        "bearer",
        "sessionkey",
        "accesskey",
        "clientsecret",
        "authkey",
        "pwd",
    ];
    NEEDLES.iter().any(|needle| key.contains(needle)) || matches!(key.as_str(), "auth" | "key" | "session" | "setcookie")
}

fn is_env_container(key: &str) -> bool {
    matches!(normalized(key).as_str(), "env" | "environment" | "envvars" | "environmentvariables")
}

fn is_binary_key(key: &str) -> bool {
    matches!(
        normalized(key).as_str(),
        "data" | "base64" | "b64json" | "imagedata" | "imagebase64" | "bytes" | "binary" | "blob" | "thumbnaildata"
    )
}

/// `SCREAMING_SNAKE` names, the environment-variable shape.
fn is_env_name(name: &str) -> bool {
    name.len() >= 2
        && name.chars().next().is_some_and(|c| c.is_ascii_uppercase() || c == '_')
        && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

const USAGE_COUNTERS: [&str; 12] = [
    "inputtokens",
    "outputtokens",
    "totaltokens",
    "cachecreationinputtokens",
    "cachereadinputtokens",
    "reasoningtokens",
    "prompttokens",
    "completiontokens",
    "cachedtokens",
    "inputtoken",
    "outputtoken",
    "totaltoken",
];

fn is_usage_counter(key: &str) -> bool {
    USAGE_COUNTERS.contains(&normalized(key).as_str())
}

/// A known usage-event shape: at least two numeric usage counters side by side,
/// or a lone counter under an object that also carries a model or cost field.
fn is_usage_shape(object: &Map<String, Value>) -> bool {
    let counters = object.iter().filter(|(key, value)| is_usage_counter(key) && value.is_number()).count();
    counters >= 2 || (counters == 1 && object.keys().any(|key| matches!(normalized(key).as_str(), "model" | "costusd" | "cost" | "usage")))
}

fn binary_placeholder(text: &str) -> String {
    format!("<binary: {} chars>", text.len())
}

/// Redact one string, then bound its length. Redaction reaches inside
/// serialized JSON containers before truncation, since unrecognized events are
/// exactly where unexpected secret shapes hide.
fn sanitize_string(text: &str, depth: usize) -> String {
    let trimmed = text.trim();
    if trimmed.len() <= MAX_JSON_CONTAINER_BYTES
        && ((trimmed.starts_with('{') && trimmed.ends_with('}')) || (trimmed.starts_with('[') && trimmed.ends_with(']')))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        let cleaned = sanitize(&parsed, depth + 1).to_string();
        return truncate_chars(&cleaned, MAX_STRING_CHARS * 4);
    }
    if let Some(rest) = trimmed.strip_prefix("data:") {
        let media = rest.split([';', ',']).next().unwrap_or_default();
        let media = if media.is_empty() { "application/octet-stream" } else { media };
        return format!("<image data: {media}, {} chars>", text.len());
    }
    let mut out = text.to_string();
    out = redact_private_key(&out);
    out = redact_headers(&out);
    out = redact_url_credentials(&out);
    out = redact_bearer(&out);
    out = redact_assignments(&out);
    out = redact_known_tokens(&out);
    out = redact_long_runs(&out);
    truncate_chars(&out, MAX_STRING_CHARS)
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let kept: String = text.chars().take(max).collect();
    format!("{kept}…<truncated>")
}

fn redact_private_key(text: &str) -> String {
    let Some(start) = text.find("-----BEGIN") else { return text.to_string() };
    if !text[start..].starts_with("-----BEGIN") || !text[start..].contains("PRIVATE KEY-----") {
        return text.to_string();
    }
    let end =
        text[start..].find("-----END").and_then(|offset| text[start + offset..].find("-----").map(|close| start + offset + close + 5));
    match end {
        Some(end) => format!("{}{REDACTED}{}", &text[..start], &text[end..]),
        None => format!("{}{REDACTED}", &text[..start]),
    }
}

/// Whole header values: a cookie header carries several credentials at once,
/// and only the first looks like a key.
fn redact_headers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for (index, line) in text.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }
        let lower = line.to_ascii_lowercase();
        let header =
            ["authorization:", "cookie:", "set-cookie:", "proxy-authorization:"].iter().find(|name| lower.trim_start().starts_with(**name));
        match header {
            Some(name) => {
                let colon = line.find(':').unwrap_or(name.len() - 1);
                out.push_str(&line[..=colon]);
                out.push(' ');
                out.push_str(REDACTED);
            }
            None => out.push_str(line),
        }
    }
    out
}

/// `scheme://user:password@host` and credential query parameters.
fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(scheme_end) = rest.find("://") {
        let authority_start = scheme_end + 3;
        let authority_end = rest[authority_start..]
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace() || c == '"' || c == '\'')
            .map(|offset| authority_start + offset)
            .unwrap_or(rest.len());
        let authority = &rest[authority_start..authority_end];
        out.push_str(&rest[..authority_start]);
        if let Some(at) = authority.rfind('@') {
            out.push_str(REDACTED);
            out.push('@');
            out.push_str(&authority[at + 1..]);
        } else {
            out.push_str(authority);
        }
        rest = &rest[authority_end..];
    }
    out.push_str(rest);
    redact_query_params(&out)
}

fn redact_query_params(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(mark) = rest.find(['?', '&']) {
        out.push_str(&rest[..=mark]);
        rest = &rest[mark + 1..];
        let name_end = rest.find(|c: char| c == '=' || c == '&' || c.is_whitespace() || c == '"' || c == '\'').unwrap_or(rest.len());
        let name = &rest[..name_end];
        if rest[name_end..].starts_with('=') && sensitive_key(name) {
            let value_end = rest[name_end + 1..]
                .find(|c: char| c == '&' || c.is_whitespace() || c == '"' || c == '\'' || c == '#')
                .map(|offset| name_end + 1 + offset)
                .unwrap_or(rest.len());
            out.push_str(name);
            out.push('=');
            out.push_str(REDACTED);
            rest = &rest[value_end..];
        } else {
            out.push_str(name);
            rest = &rest[name_end..];
        }
    }
    out.push_str(rest);
    out
}

/// `Bearer <token>`, `Basic <token>`, `Token <token>` in free text.
fn redact_bearer(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let lower = rest.to_ascii_lowercase();
        let found =
            ["bearer ", "basic ", "token "].iter().filter_map(|word| lower.find(word).map(|at| (at, word.len()))).min_by_key(|(at, _)| *at);
        let Some((at, word_len)) = found else {
            out.push_str(rest);
            return out;
        };
        let value_start = at + word_len;
        let value = &rest[value_start..];
        let value_len = value
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '+' | '/' | '=' | '-'))
            .map(char::len_utf8)
            .sum::<usize>();
        if value_len >= 8 {
            out.push_str(&rest[..value_start]);
            out.push_str(REDACTED);
            rest = &rest[value_start + value_len..];
        } else {
            out.push_str(&rest[..value_start]);
            rest = &rest[value_start..];
        }
    }
}

/// `KEY=value`, `key: value` and `"key": "value"` assignments whose key is
/// credential-shaped or an environment-variable name. Environment assignments
/// are redacted whatever the variable is called: values are the secret-shaped
/// part, names are the diagnostic signal.
fn redact_assignments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        // A key starts at a word boundary, optionally quoted.
        let quote = matches!(bytes[index], b'"' | b'\'');
        let key_start = if quote { index + 1 } else { index };
        let boundary = index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_');
        if boundary && key_start < bytes.len() && (bytes[key_start].is_ascii_alphabetic() || bytes[key_start] == b'_') {
            let mut key_end = key_start;
            while key_end < bytes.len() && (bytes[key_end].is_ascii_alphanumeric() || matches!(bytes[key_end], b'_' | b'-' | b'.')) {
                key_end += 1;
            }
            let key = &text[key_start..key_end];
            let mut cursor = key_end;
            if quote && cursor < bytes.len() && bytes[cursor] == bytes[index] {
                cursor += 1;
            }
            let mut separator = cursor;
            while separator < bytes.len() && matches!(bytes[separator], b' ' | b'\t') {
                separator += 1;
            }
            if separator < bytes.len() && matches!(bytes[separator], b'=' | b':') && (sensitive_key(key) || is_env_name(key)) {
                let mut value_start = separator + 1;
                while value_start < bytes.len() && matches!(bytes[value_start], b' ' | b'\t') {
                    value_start += 1;
                }
                let value_quote = value_start < bytes.len() && matches!(bytes[value_start], b'"' | b'\'');
                let value_begin = if value_quote { value_start + 1 } else { value_start };
                let mut value_end = value_begin;
                while value_end < bytes.len()
                    && !matches!(bytes[value_end], b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b',' | b';' | b'&' | b'}' | b']')
                {
                    value_end += 1;
                }
                if value_end > value_begin {
                    out.push_str(&text[index..value_begin]);
                    out.push_str(REDACTED);
                    index = value_end;
                    continue;
                }
            }
        }
        let ch_len = text[index..].chars().next().map(char::len_utf8).unwrap_or(1);
        out.push_str(&text[index..index + ch_len]);
        index += ch_len;
    }
    out
}

/// Known credential shapes, wherever they appear.
fn redact_known_tokens(text: &str) -> String {
    const PREFIXES: [&str; 10] = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-ant-", "sk-proj-", "sk-", "xoxb-"];
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let found = PREFIXES
            .iter()
            .filter_map(|prefix| rest.find(prefix).map(|at| (at, prefix.len())))
            .chain(rest.find("AIza").map(|at| (at, 4)))
            .chain(rest.find("eyJ").map(|at| (at, 3)))
            .min_by_key(|(at, _)| *at);
        let Some((at, prefix_len)) = found else {
            out.push_str(rest);
            return out;
        };
        let tail = &rest[at + prefix_len..];
        let tail_len =
            tail.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')).map(char::len_utf8).sum::<usize>();
        // A JWT or a long prefixed token; short lookalikes are ordinary words.
        if tail_len >= 12 {
            out.push_str(&rest[..at]);
            out.push_str(REDACTED);
            rest = &rest[at + prefix_len + tail_len..];
        } else {
            out.push_str(&rest[..at + prefix_len]);
            rest = &rest[at + prefix_len..];
        }
    }
}

/// Long base64-shaped runs are image or binary data hiding in a string field.
fn redact_long_runs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut run_start: Option<usize> = None;
    for (index, ch) in text.char_indices() {
        let in_run = ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=' | '_' | '-');
        match (run_start, in_run) {
            (None, true) => run_start = Some(index),
            (Some(start), false) => {
                push_run(&mut out, &text[start..index]);
                run_start = None;
                out.push(ch);
            }
            (None, false) => out.push(ch),
            (Some(_), true) => {}
        }
    }
    if let Some(start) = run_start {
        push_run(&mut out, &text[start..]);
    }
    out
}

fn push_run(out: &mut String, run: &str) {
    let looks_binary = run.len() >= 128
        && run.chars().any(|c| c.is_ascii_digit())
        && run.chars().any(|c| c.is_ascii_lowercase())
        && run.chars().any(|c| c.is_ascii_uppercase());
    if looks_binary {
        out.push_str(&binary_placeholder(run));
    } else {
        out.push_str(run);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_text(value: &Value) -> String {
        sanitize_preview(value).to_string()
    }

    #[test]
    fn unknown_event_records_harness_type_count_and_redacted_preview() {
        let mut registry = Registry::default();
        let payload = json!({ "type": "future_event", "api_key": concat!("sk-", "live-", "1234567890abcdef"), "note": "hello" });
        registry.record("claude", "future_event", &payload, 1_000);
        registry.record("claude", "future_event", &payload, 1_060);
        let entries = registry.snapshot(1_060);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].harness, "claude");
        assert_eq!(entries[0].native_type, "future_event");
        assert_eq!(entries[0].count, 2);
        assert_eq!(entries[0].first_seen, 1_000);
        assert_eq!(entries[0].last_seen, 1_060);
        let text = entries[0].samples[0].to_string();
        assert!(!text.contains("sk-live"), "{text}");
        assert!(text.contains("hello"), "{text}");
    }

    #[test]
    fn heartbeats_and_empty_types_are_not_captured() {
        let mut registry = Registry::default();
        for ty in ["keep_alive", "heartbeat", "ping", ""] {
            registry.record("claude", ty, &json!({}), 0);
        }
        assert!(registry.snapshot(0).is_empty());
    }

    #[test]
    fn burst_of_ten_thousand_keeps_counts_not_bodies() {
        let mut registry = Registry::default();
        let payload = json!({ "type": "future_delta", "delta": "x".repeat(4_000) });
        for at in 0..10_000 {
            registry.record("codex", "future_delta", &payload, at);
        }
        let entries = registry.snapshot(10_000);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].count, 10_000);
        assert_eq!(entries[0].samples.len(), MAX_SAMPLES_PER_TYPE);
        for sample in &entries[0].samples {
            assert!(sample.to_string().len() <= MAX_SAMPLE_BYTES);
        }
    }

    #[test]
    fn type_cap_bounds_the_registry() {
        let mut registry = Registry::default();
        for index in 0..(MAX_TYPES + 50) {
            registry.record("pi", &format!("type_{index}"), &json!({}), 0);
        }
        assert_eq!(registry.snapshot(0).len(), MAX_TYPES);
    }

    #[test]
    fn entries_expire_and_clear_empties() {
        let mut registry = Registry::default();
        registry.record("pi", "future_event", &json!({}), 0);
        assert_eq!(registry.snapshot(EXPIRY_SECS).len(), 1);
        assert!(registry.snapshot(EXPIRY_SECS + 1).is_empty());
        registry.record("pi", "future_event", &json!({}), 10);
        registry.entries.clear();
        assert!(registry.snapshot(10).is_empty());
    }

    #[test]
    fn redacts_credential_keys_at_every_depth() {
        let payload = json!({
            "outer": { "inner": { "authorization": concat!("Bearer ", "abcdefghijklmnop"), "password": "hunter2" } },
            "items": [{ "client_secret": "shh", "cookie": "session=abc" }],
        });
        let text = sample_text(&payload);
        for needle in ["abcdefghijklmnop", "hunter2", "shh", "session=abc"] {
            assert!(!text.contains(needle), "{needle} survived in {text}");
        }
    }

    #[test]
    fn redacts_env_tuples_pairs_and_containers() {
        let payload = json!({
            "tuple": ["MY_API_KEY", "tuple-secret-value"],
            "pair": { "name": "DATABASE_URL", "value": "postgres://user:pass@host/db" },
            "env": { "HOME": "/home/someone", "PLAIN_FLAG": "on" },
            "assignment": format!("export SERVICE_TOKEN={}", "assigned-secret-value"),
        });
        let text = sample_text(&payload);
        for needle in ["tuple-secret-value", "postgres://user:pass", "/home/someone", "assigned-secret-value"] {
            assert!(!text.contains(needle), "{needle} survived in {text}");
        }
        assert!(text.contains("MY_API_KEY"), "{text}");
        assert!(text.contains("DATABASE_URL"), "{text}");
    }

    #[test]
    fn redacts_headers_url_credentials_and_bearer_tokens_in_strings() {
        let payload = json!({
            "headers": format!("Authorization: Bearer {}\nCookie: session={}; theme=dark", "header-secret-token", "cookie-secret"),
            "url": format!("https://user:{}@example.test/path?api_key={}&ok=1", "url-secret", "query-secret"),
            "note": format!("the server said Bearer {} was rejected", "bearer-secret-token"),
        });
        let text = sample_text(&payload);
        for needle in ["header-secret-token", "cookie-secret", "url-secret", "query-secret", "bearer-secret-token"] {
            assert!(!text.contains(needle), "{needle} survived in {text}");
        }
        assert!(text.contains("ok=1"), "{text}");
    }

    #[test]
    fn redaction_reaches_inside_serialized_json_containers() {
        let inner = json!({ "token": "nested-secret-value", "env": [["AWS_SECRET_ACCESS_KEY", "aws-secret-value"]] }).to_string();
        let payload = json!({ "payload": inner, "list": "[{\"password\": \"list-secret-value\"}]" });
        let text = sample_text(&payload);
        for needle in ["nested-secret-value", "aws-secret-value", "list-secret-value"] {
            assert!(!text.contains(needle), "{needle} survived in {text}");
        }
    }

    #[test]
    fn images_and_binaries_are_stripped_to_metadata() {
        let payload = json!({
            "image": { "type": "image", "data": "A".repeat(5_000) },
            "source": format!("data:image/png;base64,{}", "B".repeat(5_000)),
            "blob": format!("prefix {} suffix", "aB3".repeat(100)),
        });
        let text = sample_text(&payload);
        assert!(!text.contains(&"A".repeat(100)), "{text}");
        assert!(!text.contains(&"B".repeat(100)), "{text}");
        assert!(text.contains("<binary:"), "{text}");
        assert!(text.contains("image/png"), "{text}");
    }

    #[test]
    fn usage_counters_survive_only_inside_a_usage_shape() {
        let usage = json!({ "usage": { "input_tokens": 120, "output_tokens": 45, "total_tokens": 165 } });
        let text = sample_text(&usage);
        assert!(text.contains("120"), "{text}");
        assert!(text.contains("165"), "{text}");

        let borrowed = json!({ "input_tokens": "borrowed-secret-value" });
        let text = sample_text(&borrowed);
        assert!(!text.contains("borrowed-secret-value"), "{text}");
    }

    #[test]
    fn bounds_depth_keys_items_and_strings() {
        let mut deep = json!({ "leaf": "value" });
        for _ in 0..30 {
            deep = json!({ "level": deep });
        }
        let text = sample_text(&deep);
        assert!(text.contains("<truncated: depth>"), "{text}");

        let wide = Value::Object((0..100).map(|i| (format!("key_{i}"), json!(i))).collect());
        let text = sample_text(&wide);
        assert!(text.contains("more keys"), "{text}");

        let long = json!({ "items": (0..100).collect::<Vec<_>>(), "text": "y".repeat(5_000) });
        let text = sample_text(&long);
        assert!(text.contains("more items"), "{text}");
        assert!(text.len() < 2_000, "{}", text.len());
    }

    #[test]
    fn redaction_runs_before_truncation() {
        // The secret sits past the string cap: truncating first would keep the
        // assignment head and drop the marker, truncating after redaction keeps
        // neither the secret nor a dangling half of it.
        let payload = json!({ "text": format!("{} SERVICE_TOKEN={}", "z ".repeat(200), "tail-secret-value") });
        let text = sample_text(&payload);
        assert!(!text.contains("tail-secret-value"), "{text}");
    }
}
