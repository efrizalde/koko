// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! One memory entry on disk: `<type>_<slug>.md` with a small YAML frontmatter
//! (title, description, type, updatedAt) and a Markdown body. Mirrors the upstream
//! shard storage (`packages/maker-core/src/memory/storage.ts`).

use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat, Utc};
use koko_protocol::{MEMORY_DESCRIPTION_MAX_CHARS, MEMORY_SLUG_MAX_CHARS, MemoryEntry, MemoryEntrySummary, MemoryType};

use super::MemoryError;

const EXT: &str = ".md";

/// A parsed entry file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shard {
    pub kind: MemoryType,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub updated_at: DateTime<Utc>,
    pub body: String,
}

impl Shard {
    /// `<type>_<slug>`, the entry's name on the wire.
    pub fn name(&self) -> String {
        entry_name(self.kind, &self.slug)
    }

    pub fn file_name(&self) -> String {
        format!("{}{EXT}", self.name())
    }

    pub fn summary(&self) -> MemoryEntrySummary {
        MemoryEntrySummary {
            name: self.name(),
            kind: self.kind,
            title: self.title.clone(),
            description: self.description.clone(),
            updated_at: self.updated_at,
            project: None,
        }
    }

    pub fn entry(&self) -> MemoryEntry {
        MemoryEntry { summary: self.summary(), body: self.body.clone() }
    }

    /// The file text: frontmatter, then the body and one trailing newline.
    pub fn render(&self) -> String {
        format!(
            "---\ntitle: {}\ndescription: {}\ntype: {}\nupdatedAt: '{}'\n---\n{}\n",
            yaml_scalar(&self.title),
            yaml_scalar(&self.description),
            self.kind.as_str(),
            format_time(self.updated_at),
            self.body.trim_end(),
        )
    }
}

pub(crate) fn entry_name(kind: MemoryType, slug: &str) -> String {
    format!("{}_{slug}", kind.as_str())
}

pub(crate) fn format_time(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// A slug is `[a-z0-9_-]`, 1 to 64 characters.
pub(crate) fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= MEMORY_SLUG_MAX_CHARS
        && slug.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-')
}

/// `<type>_<slug>.md` → (type, slug). Anything else (`USER.md`, `README.md`,
/// temporary files) is not an entry.
pub(crate) fn parse_file_name(file_name: &str) -> Option<(MemoryType, String)> {
    let stem = file_name.strip_suffix(EXT)?;
    parse_entry_name(stem)
}

/// `<type>_<slug>` → (type, slug).
pub(crate) fn parse_entry_name(name: &str) -> Option<(MemoryType, String)> {
    let (kind, slug) = name.split_once('_')?;
    let kind = MemoryType::parse(kind)?;
    valid_slug(slug).then(|| (kind, slug.to_string()))
}

/// The entry name a tool call addresses when it knows the type: a bare slug,
/// `<type>_<slug>` or `<type>_<slug>.md` all name the same entry.
pub(crate) fn address(kind: MemoryType, raw: &str) -> Result<String, MemoryError> {
    let trimmed = raw.trim();
    let explicit = trimmed.ends_with(EXT);
    let stem = trimmed.strip_suffix(EXT).unwrap_or(trimmed);
    if explicit
        && let Some((other, _)) = parse_entry_name(stem)
        && other != kind
    {
        return Err(MemoryError::Invalid(format!(
            "{trimmed} belongs to type \"{}\", which does not match type \"{}\"",
            other.as_str(),
            kind.as_str()
        )));
    }
    let prefix = format!("{}_", kind.as_str());
    let slug = stem.strip_prefix(&prefix).unwrap_or(stem);
    let example = format!("brief-{}", kind.as_str());
    if slug == kind.as_str() {
        return Err(MemoryError::Invalid(format!(
            "the name must not equal the type \"{}\"; pass a bare slug such as \"{example}\"",
            kind.as_str()
        )));
    }
    for separator in ['_', '-'] {
        let doubled = format!("{}{separator}", kind.as_str());
        if slug.starts_with(&doubled) {
            return Err(MemoryError::Invalid(format!(
                "the name \"{slug}\" already carries the type prefix \"{doubled}\"; pass a bare slug such as \"{example}\""
            )));
        }
    }
    if slug.len() > MEMORY_SLUG_MAX_CHARS {
        return Err(MemoryError::Invalid(format!("the name is longer than {MEMORY_SLUG_MAX_CHARS} characters: \"{slug}\"")));
    }
    if !valid_slug(slug) {
        return Err(MemoryError::Invalid(format!("a name may only use a to z, 0 to 9, _ and -; got \"{slug}\"")));
    }
    Ok(entry_name(kind, slug))
}

/// The name a call without a type addresses: `<type>_<slug>` with an optional `.md`.
pub(crate) fn full_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stem = trimmed.strip_suffix(EXT).unwrap_or(trimmed);
    parse_entry_name(stem).map(|(kind, slug)| entry_name(kind, &slug))
}

/// Read-only separator tolerance: `feedback_short-answers` finds `feedback_short_answers`.
pub(crate) fn loose_key(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_separator = false;
    for ch in name.trim().trim_end_matches(EXT).chars() {
        if ch == '-' || ch == '_' {
            if !last_separator {
                out.push('-');
            }
            last_separator = true;
        } else {
            out.push(ch.to_ascii_lowercase());
            last_separator = false;
        }
    }
    out
}

/// Parses an entry file. Hand-edited files are read leniently: a missing title
/// falls back to the first heading or the slug, a missing description to the
/// body's first sentence, a missing date to the file's modification time. The
/// type always comes from the file name, which is the entry's identity.
pub(crate) fn parse(file_name: &str, text: &str, modified: DateTime<Utc>) -> Option<Shard> {
    let (kind, slug) = parse_file_name(file_name)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (fields, body) = split_frontmatter(text);
    let body = body.trim().to_string();
    let mut title = None;
    let mut description = None;
    let mut updated_at = None;
    for (key, value) in fields {
        match key.as_str() {
            "title" if !value.is_empty() => title = Some(collapse_whitespace(&value)),
            "description" if !value.is_empty() => description = Some(collapse_whitespace(&value)),
            "updatedAt" => updated_at = DateTime::parse_from_rfc3339(&value).ok().map(|time| time.with_timezone(&Utc)),
            _ => {}
        }
    }
    let title = title.or_else(|| first_heading(&body)).unwrap_or_else(|| slug.replace(['_', '-'], " "));
    let description = description.unwrap_or_else(|| describe(&body));
    Some(Shard { kind, slug, title, description, updated_at: updated_at.unwrap_or(modified), body })
}

/// The frontmatter's `key: value` lines and the rest of the text.
fn split_frontmatter(text: &str) -> (Vec<(String, String)>, &str) {
    let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return (Vec::new(), text);
    };
    let mut fields = Vec::new();
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        offset += line.len();
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed == "---" || trimmed == "..." {
            return (fields, &rest[offset..]);
        }
        if trimmed.starts_with([' ', '\t', '#']) {
            continue;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            fields.push((key.trim().to_string(), yaml_value(value.trim())));
        }
    }
    // No closing fence: not frontmatter after all.
    (Vec::new(), text)
}

fn yaml_value(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
        return raw[1..raw.len() - 1].replace("''", "'");
    }
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        return serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw[1..raw.len() - 1].to_string());
    }
    match raw.find(" #") {
        Some(comment) => raw[..comment].trim_end().to_string(),
        None => raw.to_string(),
    }
}

/// A one-line value as YAML: plain when that reads back unchanged, else single-quoted.
fn yaml_scalar(value: &str) -> String {
    let lower = value.to_ascii_lowercase();
    let keyword = matches!(lower.as_str(), "true" | "false" | "null" | "yes" | "no" | "on" | "off" | "~");
    let plain = !value.is_empty()
        && !keyword
        && value.trim() == value
        && !value.starts_with(['-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"', '%', '@', '`'])
        && !value.contains(": ")
        && !value.contains(" #")
        && !value.ends_with(':')
        && !value.chars().any(char::is_control)
        && value.parse::<f64>().is_err()
        && !value.starts_with(|ch: char| ch.is_ascii_digit());
    if plain { value.to_string() } else { format!("'{}'", value.replace('\'', "''")) }
}

pub(crate) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn first_heading(body: &str) -> Option<String> {
    body.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix('#'))
        .map(|heading| collapse_whitespace(heading.trim_start_matches('#')))
        .filter(|heading| !heading.is_empty())
        .map(|heading| truncate_chars(&heading, koko_protocol::MEMORY_TITLE_MAX_CHARS))
}

/// The body's first sentence as plain text, at most 200 characters: the
/// description the user surface refreshes without a model call.
pub(crate) fn describe(body: &str) -> String {
    let plain = body
        .lines()
        .map(|line| {
            let line = line.trim().trim_start_matches(['#', '>']).trim_start();
            let line = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")).unwrap_or(line);
            line.replace("**", "")
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let plain = collapse_whitespace(&plain);
    let chars: Vec<char> = plain.chars().collect();
    let mut end = chars.len();
    for (index, ch) in chars.iter().enumerate() {
        let closes = match ch {
            '。' | '！' | '？' | '!' | '?' | '；' | ';' => true,
            '.' => chars.get(index + 1).is_none_or(|next| next.is_whitespace()),
            _ => false,
        };
        if closes {
            end = index + 1;
            break;
        }
    }
    let sentence: String = chars[..end].iter().collect();
    truncate_chars(sentence.trim(), MEMORY_DESCRIPTION_MAX_CHARS)
}

/// At most `max` characters; a cut ends with an ellipsis that counts toward `max`.
pub(crate) fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out = out.trim_end().to_string();
    out.push('…');
    out
}

/// Writes `text` to `target` through a temporary file in the same folder, so a
/// crash never leaves half an entry and readers never see one.
pub(crate) fn write_atomic(target: &Path, text: &str) -> std::io::Result<()> {
    let dir = target.parent().ok_or_else(|| std::io::Error::other("the entry has no folder"))?;
    std::fs::create_dir_all(dir)?;
    let file_name = target.file_name().and_then(|name| name.to_str()).unwrap_or("entry");
    let temporary: PathBuf = dir.join(format!(".{file_name}.tmp-{}", uuid::Uuid::now_v7().simple()));
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
    }
    std::fs::rename(&temporary, target).inspect_err(|_| {
        // The rename failed; the temporary copy is all that is left to clean up.
        let _ = std::fs::remove_file(&temporary);
    })
}

#[cfg(test)]
#[path = "shard_tests.rs"]
mod tests;
