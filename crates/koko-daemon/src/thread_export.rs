//! Export a thread as a ZIP the user keeps (`threads.export`).
//!
//! The archive holds a readable Markdown transcript, a machine-readable
//! thread file, a README documenting both shapes, and the attachments that
//! fit the size caps; attachments over a cap, or no longer on this machine,
//! are listed by name in the manifest and the transcript instead of failing
//! the export. The daemon builds the archive on the thread's own machine,
//! holds it under `<data>/exports/` for about an hour, and the client
//! fetches it from `GET /exports/{id}` and writes it where the user chooses.
//! Export never sends anything anywhere else.
//!
//! Memory stays bounded on a very long thread: events are read in
//! byte-budgeted pages, folded, and settled rows are drained to a spool
//! file as they finalize; both transcript files then stream from the spool,
//! and attachments stream from disk. Nothing holds the whole transcript.
//!
//! Secrets never enter the archive. Stored copies of secret answers are
//! already redacted at the persistence boundary; on top of that, every text
//! value written here passes the same credential-shape scrub the clients
//! apply before a quote reaches an OS notification (`scrubSecrets` in the
//! shared client), so a key pasted into chat or printed by a tool is
//! replaced with "…" in both transcript files.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use base64::Engine;
use chrono::{DateTime, Utc};
use koko_protocol::methods::ThreadsExportResult;
use koko_protocol::{ContentPart, MEDIA_REF_KEY, MediaRef, Thread, TranscriptEntry};
use koko_store::{Store, TranscriptFold};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::config::Paths;

/// How long a built archive waits for its client to fetch it.
pub(crate) const EXPORT_TTL: Duration = Duration::from_secs(60 * 60);
/// One attachment larger than this is listed, not included. Matches the
/// upload cap, so anything the user attached fits; media a tool produced
/// can be larger.
const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
/// All included attachments together. Past this, later attachments are
/// listed by name and the archive says so.
const MAX_ATTACHMENTS_TOTAL_BYTES: u64 = 200 * 1024 * 1024;
/// A single tool result larger than this is replaced in the machine file by
/// a truncation marker with a preview, and counted in the manifest. The
/// readable transcript previews tool input and output far below this.
const MAX_TOOL_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
/// Tool input/output preview kept in the readable transcript.
const MD_PREVIEW_BYTES: usize = 32 * 1024;
/// Event page budget while folding: rows drain between pages.
const EVENT_PAGE_BYTES: usize = 4 * 1024 * 1024;
const EVENT_PAGE_COUNT: u32 = 512;

/// Build the archive for `thread` and return its fetch handle. Blocking:
/// call from `spawn_blocking`. A failure leaves no partial archive behind.
pub(crate) fn build_export(store: &Store, paths: &Paths, thread: &Thread) -> Result<ThreadsExportResult> {
    let dir = paths.exports.clone();
    std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    sweep_exports(&dir);
    let export_id = Uuid::new_v4();
    let partial = dir.join(format!(".{export_id}.part"));
    let spool = dir.join(format!(".{export_id}.spool"));
    let built = build_inner(store, paths, thread, &spool, &partial);
    let _ = std::fs::remove_file(&spool);
    match built {
        Ok(mut result) => {
            let target = dir.join(format!("{export_id}.zip"));
            std::fs::rename(&partial, &target).with_context(|| format!("finish export {}", target.display()))?;
            result.export_id = export_id.to_string();
            result.size_bytes = std::fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
            Ok(result)
        }
        Err(error) => {
            let _ = std::fs::remove_file(&partial);
            Err(error)
        }
    }
}

/// The archive file for a fetch, when `id` is one this daemon built.
pub(crate) fn export_file(paths: &Paths, id: &str) -> Option<PathBuf> {
    let id = Uuid::parse_str(id).ok()?;
    let path = paths.exports.join(format!("{id}.zip"));
    path.is_file().then_some(path)
}

/// Drop archives and leftovers older than the fetch window. Runs on each
/// export, so a daemon that exports rarely still cleans up after itself.
fn sweep_exports(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let cutoff = SystemTime::now() - EXPORT_TTL;
    for entry in entries.flatten() {
        let stale = entry.metadata().and_then(|meta| meta.modified()).is_ok_and(|modified| modified < cutoff);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// One attachment the transcript references, before caps are applied.
struct AttachmentRef {
    /// Stable key entries point at: `asset:<id>`, `media:<hash>`,
    /// `inline:<hash>`, `image:<entry id>`, `visual:<id>`.
    key: String,
    name: String,
    media_type: Option<String>,
    size: Option<u64>,
    source: &'static str,
    /// Where the bytes are, when this machine has them.
    file: Option<PathBuf>,
    /// Why the bytes cannot be included, when known before caps.
    unavailable: Option<&'static str>,
}

/// The manifest row written into the archive and counted in the result.
struct ManifestEntry {
    key: String,
    name: String,
    /// `attachments/<name>` inside the archive, when included.
    path: Option<String>,
    media_type: Option<String>,
    size: Option<u64>,
    source: &'static str,
    reason: Option<String>,
    file: Option<PathBuf>,
}

impl ManifestEntry {
    fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "path": self.path,
            "media_type": self.media_type,
            "size_bytes": self.size,
            "source": self.source,
            "included": self.path.is_some(),
            "reason": self.reason,
        })
    }
}

fn build_inner(store: &Store, paths: &Paths, thread: &Thread, spool_path: &Path, zip_path: &Path) -> Result<ThreadsExportResult> {
    let exported_at = Utc::now();
    let through_seq = thread.last_seq;

    // Pass one: fold in pages, drain settled rows to the spool, and collect
    // the attachments the rows reference.
    let mut spool = BufWriter::new(std::fs::File::create(spool_path).with_context(|| format!("create {}", spool_path.display()))?);
    let mut fold = TranscriptFold::default();
    let mut attachments: Vec<AttachmentRef> = Vec::new();
    let mut seen_attachments: HashSet<String> = HashSet::new();
    let mut entries: u64 = 0;
    let mut truncated_outputs: u64 = 0;
    let mut after = 0;
    let mut write_rows = |rows: Vec<TranscriptEntry>,
                          spool: &mut BufWriter<std::fs::File>,
                          attachments: &mut Vec<AttachmentRef>,
                          seen: &mut HashSet<String>|
     -> Result<()> {
        for row in rows {
            collect_attachments(store, paths, &row, attachments, seen);
            let (value, truncated) = entry_value(&row);
            truncated_outputs += u64::from(truncated);
            serde_json::to_writer(&mut *spool, &value)?;
            spool.write_all(b"\n")?;
            entries += 1;
        }
        Ok(())
    };
    loop {
        let page = store.events_after_bounded(Some(thread.id), after, EVENT_PAGE_COUNT, EVENT_PAGE_BYTES)?;
        if page.is_empty() {
            break;
        }
        let mut last = after;
        for event in &page {
            if event.seq > through_seq {
                break;
            }
            last = event.seq;
            fold.apply(event);
        }
        let drained = fold.drain_settled();
        write_rows(drained, &mut spool, &mut attachments, &mut seen_attachments)?;
        if last == after || last >= through_seq {
            break;
        }
        after = last;
    }
    let rest = fold.finish();
    write_rows(rest, &mut spool, &mut attachments, &mut seen_attachments)?;
    spool.flush()?;
    drop(spool);

    let manifest = resolve_attachments(attachments);
    let included = manifest.iter().filter(|entry| entry.path.is_some()).count() as u32;
    let listed = manifest.len() as u32 - included;
    let by_key: HashMap<&str, &ManifestEntry> = manifest.iter().map(|entry| (entry.key.as_str(), entry)).collect();

    // Pass two: stream the archive. README first, so the shapes are
    // documented before either transcript file is read.
    let file = std::fs::File::create(zip_path).with_context(|| format!("create {}", zip_path.display()))?;
    let mut zip = ZipWriter::new(BufWriter::new(file), exported_at);
    zip.entry("README.md", true, |out| {
        out.write_all(readme(thread, exported_at, entries, &manifest, truncated_outputs).as_bytes())?;
        Ok(())
    })?;
    zip.entry("thread.json", true, |out| {
        write_thread_json(out, thread, exported_at, through_seq, &manifest, truncated_outputs, spool_path)
    })?;
    zip.entry("transcript.md", true, |out| write_transcript_md(out, thread, exported_at, entries, &manifest, &by_key, spool_path))?;
    for entry in &manifest {
        if let (Some(path), Some(source)) = (&entry.path, &entry.file) {
            zip.entry(path, false, |out| {
                let mut input = std::fs::File::open(source).with_context(|| format!("open attachment {}", source.display()))?;
                std::io::copy(&mut input, out)?;
                Ok(())
            })?;
        }
    }
    zip.finish()?;

    Ok(ThreadsExportResult {
        export_id: String::new(),
        file_name: export_file_name(&thread.title),
        size_bytes: 0,
        entries,
        attachments_included: included,
        attachments_listed: listed,
        through_seq,
    })
}

/// Suggested archive name from the thread title: no separators or control
/// characters, never empty, always `.zip`.
fn export_file_name(title: &str) -> String {
    let cleaned: String = title.chars().map(|c| if matches!(c, '/' | '\\' | ':') { '-' } else { c }).filter(|c| !c.is_control()).collect();
    let stem: String = cleaned.trim().trim_start_matches('.').trim().chars().take(100).collect();
    let stem = stem.trim();
    if stem.is_empty() { "Koko thread.zip".into() } else { format!("{stem}.zip") }
}

/// One entry as written to the machine file: credential shapes scrubbed from
/// every text value, and an oversized tool result replaced by a truncation
/// marker so one result cannot dominate the archive.
fn entry_value(row: &TranscriptEntry) -> (Value, bool) {
    let mut value = serde_json::to_value(row).unwrap_or(Value::Null);
    let mut truncated = false;
    if let TranscriptEntry::ToolCall { output: Some(output), .. } = row {
        let bytes = koko_store::json_payload_bytes(output);
        if bytes > MAX_TOOL_OUTPUT_BYTES {
            truncated = true;
            let preview: String = serde_json::to_string(output).unwrap_or_default().chars().take(64 * 1024).collect();
            if let Some(map) = value.as_object_mut() {
                map.insert("output".into(), json!({ "koko_export_truncated": true, "bytes": bytes, "preview": preview }));
            }
        }
    }
    scrub_value(&mut value);
    (value, truncated)
}

fn scrub_value(value: &mut Value) {
    match value {
        Value::String(text) => {
            let scrubbed = scrub_secrets(text);
            if scrubbed != *text {
                *text = scrubbed;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(scrub_value),
        Value::Object(map) => map.values_mut().for_each(scrub_value),
        _ => {}
    }
}

/// Well-known credential shapes replaced with "…": provider key prefixes and
/// PEM private-key blocks. The same narrow set the shared client scrubs
/// before a quote reaches an OS notification (`scrubSecrets`); keep the two
/// in step. Deliberately narrow, so ordinary prose about tokens and keys
/// reads untouched.
pub(crate) fn scrub_secrets(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = pem_block_end(text, i) {
            out.push('…');
            i = end;
            continue;
        }
        if let Some(end) = credential_token_end(text, i) {
            out.push('…');
            i = end;
            continue;
        }
        let ch = text[i..].chars().next().expect("i is a char boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// At `i`, a `-----BEGIN … PRIVATE KEY-----` block: the index just past its
/// END line, or the end of the text when the block never closes.
fn pem_block_end(text: &str, i: usize) -> Option<usize> {
    let rest = &text[i..];
    let after_begin = rest.strip_prefix("-----BEGIN ")?;
    let header_end = after_begin.find("PRIVATE KEY-----")?;
    // The header between BEGIN and PRIVATE KEY is capitals and spaces.
    if !after_begin[..header_end].chars().all(|c| c.is_ascii_uppercase() || c == ' ') {
        return None;
    }
    let body_start = i + "-----BEGIN ".len() + header_end + "PRIVATE KEY-----".len();
    match text[body_start..].find("-----END ") {
        Some(offset) => {
            let end_header = body_start + offset + "-----END ".len();
            match text[end_header..].find("PRIVATE KEY-----") {
                Some(close) => Some(end_header + close + "PRIVATE KEY-----".len()),
                None => Some(text.len()),
            }
        }
        None => Some(text.len()),
    }
}

/// At `i`, one well-known credential token: the index just past it. A token
/// starts at a word boundary, as in the client's pattern.
fn credential_token_end(text: &str, i: usize) -> Option<usize> {
    if i > 0 {
        let before = text[..i].chars().next_back().expect("i is a char boundary");
        if before.is_ascii_alphanumeric() || before == '_' {
            return None;
        }
    }
    let rest = &text[i..];
    // (prefix, minimum run after it, run characters)
    type Shape = (&'static str, usize, fn(u8) -> bool);
    const SHAPES: &[Shape] = &[
        ("sk-", 16, |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
        ("ghp_", 20, |b| b.is_ascii_alphanumeric()),
        ("github_pat_", 20, |b| b.is_ascii_alphanumeric() || b == b'_'),
        ("AKIA", 16, |b| b.is_ascii_digit() || b.is_ascii_uppercase()),
        ("AIza", 20, |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
    ];
    for (prefix, min_run, is_run) in SHAPES {
        if let Some(after) = rest.strip_prefix(prefix) {
            let run = after.bytes().take_while(|b| is_run(*b)).count();
            if run >= *min_run {
                // A trailing hyphen is punctuation, not part of the token.
                let mut end = i + prefix.len() + run;
                while end > i + prefix.len() && text.as_bytes()[end - 1] == b'-' {
                    end -= 1;
                }
                return Some(end);
            }
        }
    }
    // Slack tokens: xox[baprs]-…
    let bytes = rest.as_bytes();
    if bytes.len() > 5 && &bytes[..3] == b"xox" && matches!(bytes[3], b'b' | b'a' | b'p' | b'r' | b's') && bytes[4] == b'-' {
        let run = bytes[5..].iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'-').count();
        if run >= 10 {
            let mut end = i + 5 + run;
            while end > i + 5 && text.as_bytes()[end - 1] == b'-' {
                end -= 1;
            }
            return Some(end);
        }
    }
    None
}

/// Record every attachment one row references, first sighting wins.
fn collect_attachments(
    store: &Store,
    paths: &Paths,
    row: &TranscriptEntry,
    attachments: &mut Vec<AttachmentRef>,
    seen: &mut HashSet<String>,
) {
    let mut push = |attachment: AttachmentRef, attachments: &mut Vec<AttachmentRef>| {
        if seen.insert(attachment.key.clone()) {
            attachments.push(attachment);
        }
    };
    match row {
        TranscriptEntry::User { message, .. } => {
            for part in &message.parts {
                match part {
                    ContentPart::Attachment { asset_id, name, media_type, size, .. } => {
                        let file = paths.assets.join(asset_id.to_string());
                        let present = file.is_file();
                        push(
                            AttachmentRef {
                                key: format!("asset:{asset_id}"),
                                name: name.clone(),
                                media_type: Some(media_type.clone()),
                                size: Some(*size),
                                source: "attachment",
                                file: present.then_some(file),
                                unavailable: (!present).then_some("no longer on this machine"),
                            },
                            attachments,
                        );
                    }
                    ContentPart::Media { media } => push(media_ref(store, media), attachments),
                    ContentPart::Image { media_type, data } => {
                        push(inline_image(paths, media_type, data), attachments);
                    }
                    _ => {}
                }
            }
        }
        TranscriptEntry::Image { id, source, media, .. } => {
            if let Some(media) = media {
                push(media_ref(store, media), attachments);
            } else if let Some((media_type, data)) = data_uri(source) {
                push(inline_image(paths, &media_type, data), attachments);
            } else if !source.is_empty() {
                push(
                    AttachmentRef {
                        key: format!("image:{id}"),
                        name: image_name_from_source(source),
                        media_type: None,
                        size: None,
                        source: "image",
                        file: None,
                        unavailable: Some("not stored on this machine"),
                    },
                    attachments,
                );
            }
        }
        TranscriptEntry::ToolCall { output: Some(output), .. } => {
            collect_media_markers(store, output, attachments, seen);
        }
        TranscriptEntry::Visual { visual, .. } => {
            push(
                AttachmentRef {
                    key: format!("visual:{}", visual.id),
                    name: format!("{}.html", visual.title),
                    media_type: Some("text/html".into()),
                    size: None,
                    source: "visual",
                    file: None,
                    unavailable: Some("an interactive visual, not a file"),
                },
                attachments,
            );
        }
        _ => {}
    }
}

fn media_ref(store: &Store, media: &MediaRef) -> AttachmentRef {
    let file = store.media_dir().and_then(|dir| dir.file(&media.hash)).filter(|path| path.is_file());
    AttachmentRef {
        key: format!("media:{}", media.hash),
        name: format!("{}{}", &media.hash[..12.min(media.hash.len())], extension_for(&media.mime)),
        media_type: Some(media.mime.clone()),
        size: Some(media.size),
        source: "media",
        unavailable: file.is_none().then_some("no longer on this machine"),
        file,
    }
}

/// An image carried inline as base64: spooled beside the archive so it can
/// stream in like any other attachment, deduplicated by content.
fn inline_image(paths: &Paths, media_type: &str, data: &str) -> AttachmentRef {
    let decoded = base64::engine::general_purpose::STANDARD.decode(data.trim());
    match decoded {
        Ok(bytes) => {
            let hash = hex_sha256(&bytes);
            let file = paths.exports.join(format!(".inline-{hash}"));
            let written = file.is_file() || std::fs::write(&file, &bytes).is_ok();
            AttachmentRef {
                key: format!("inline:{hash}"),
                name: format!("image-{}{}", &hash[..12], extension_for(media_type)),
                media_type: Some(media_type.to_string()),
                size: Some(bytes.len() as u64),
                source: "inline_image",
                file: written.then_some(file),
                unavailable: (!written).then_some("could not be read"),
            }
        }
        Err(_) => AttachmentRef {
            key: format!("inline:unreadable-{}", hex_sha256(data.as_bytes())),
            name: format!("image{}", extension_for(media_type)),
            media_type: Some(media_type.to_string()),
            size: None,
            source: "inline_image",
            file: None,
            unavailable: Some("could not be read"),
        },
    }
}

/// Media a tool result carries outside the event log: `{"koko_media": …}`
/// markers anywhere in the output value.
fn collect_media_markers(store: &Store, value: &Value, attachments: &mut Vec<AttachmentRef>, seen: &mut HashSet<String>) {
    match value {
        Value::Object(map) => {
            if map.len() == 1
                && let Some(marker) = map.get(MEDIA_REF_KEY)
                && let Ok(media) = serde_json::from_value::<MediaRef>(marker.clone())
            {
                let attachment = media_ref(store, &media);
                if seen.insert(attachment.key.clone()) {
                    attachments.push(attachment);
                }
                return;
            }
            for child in map.values() {
                collect_media_markers(store, child, attachments, seen);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_media_markers(store, item, attachments, seen);
            }
        }
        _ => {}
    }
}

fn data_uri(source: &str) -> Option<(String, &str)> {
    let rest = source.strip_prefix("data:")?;
    let (media_type, data) = rest.split_once(";base64,")?;
    Some((media_type.to_string(), data))
}

fn image_name_from_source(source: &str) -> String {
    let tail = source.rsplit(['/', '\\']).next().unwrap_or(source);
    let name: String = tail.chars().filter(|c| !c.is_control()).take(80).collect();
    if name.trim().is_empty() { "image".into() } else { name }
}

fn extension_for(media_type: &str) -> &'static str {
    match media_type.split(';').next().unwrap_or("").trim() {
        "image/png" => ".png",
        "image/jpeg" => ".jpg",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/svg+xml" => ".svg",
        "application/pdf" => ".pdf",
        "text/plain" => ".txt",
        "text/markdown" => ".md",
        "application/json" => ".json",
        _ => "",
    }
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Apply the size caps in first-seen order and give included attachments
/// their archive names. Everything not included keeps a plain reason.
fn resolve_attachments(refs: Vec<AttachmentRef>) -> Vec<ManifestEntry> {
    let mut total: u64 = 0;
    let mut used_names: HashSet<String> = HashSet::new();
    refs.into_iter()
        .map(|attachment| {
            let size = attachment.file.as_ref().and_then(|file| std::fs::metadata(file).ok()).map(|meta| meta.len()).or(attachment.size);
            let mut reason: Option<String> = attachment.unavailable.map(str::to_string);
            if reason.is_none() {
                match size {
                    Some(bytes) if bytes > MAX_ATTACHMENT_BYTES => {
                        reason = Some(format!("larger than the {} MB per-file export limit", MAX_ATTACHMENT_BYTES / (1024 * 1024)));
                    }
                    Some(bytes) if total.saturating_add(bytes) > MAX_ATTACHMENTS_TOTAL_BYTES => {
                        reason = Some(format!(
                            "the {} MB attachment limit for one export was already reached",
                            MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024)
                        ));
                    }
                    Some(bytes) => total += bytes,
                    None => reason = Some("its size could not be read".into()),
                }
            }
            let path = if reason.is_none() {
                let name = unique_attachment_name(&attachment.name, &mut used_names);
                Some(format!("attachments/{name}"))
            } else {
                None
            };
            ManifestEntry {
                key: attachment.key,
                name: scrub_secrets(&attachment.name),
                path,
                media_type: attachment.media_type,
                size,
                source: attachment.source,
                reason,
                file: attachment.file,
            }
        })
        .collect()
}

/// A safe, unique file name inside `attachments/`: basename only, no
/// separators or control characters, `-2`, `-3`… on collision.
fn unique_attachment_name(name: &str, used: &mut HashSet<String>) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let cleaned: String = base.chars().map(|c| if c == ':' { '-' } else { c }).filter(|c| !c.is_control()).collect();
    let cleaned: String = cleaned.trim().trim_start_matches('.').trim().chars().take(120).collect();
    let cleaned = if cleaned.trim().is_empty() { "attachment".to_string() } else { cleaned.trim().to_string() };
    if used.insert(cleaned.clone()) {
        return cleaned;
    }
    let (stem, ext) = match cleaned.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && ext.len() <= 10 => (stem.to_string(), format!(".{ext}")),
        _ => (cleaned.clone(), String::new()),
    };
    for n in 2.. {
        let candidate = format!("{stem}-{n}{ext}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    unreachable!("the counter always finds a free name")
}

fn readme(thread: &Thread, exported_at: DateTime<Utc>, entries: u64, manifest: &[ManifestEntry], truncated_outputs: u64) -> String {
    let included = manifest.iter().filter(|entry| entry.path.is_some()).count();
    let listed = manifest.len() - included;
    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", scrub_secrets(&thread.title)));
    out.push_str(&format!("Exported from Koko on {} (UTC). {} transcript entries.\n\n", exported_at.format("%Y-%m-%d %H:%M"), entries));
    out.push_str(
        "## Files\n\n\
         - `transcript.md` — the readable transcript. Tool input and output are previewed; \
         the full values are in `thread.json`.\n\
         - `thread.json` — the machine-readable thread file (shape below).\n\
         - `attachments/` — attachment files included in this export.\n\n",
    );
    out.push_str(&format!(
        "Attachments: {included} included, {listed} listed by name only. \
         One file over {} MB, or attachments past {} MB in total, are listed instead of included; \
         the manifest in `thread.json` and the notes in `transcript.md` say which and why.\n\n",
        MAX_ATTACHMENT_BYTES / (1024 * 1024),
        MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024)
    ));
    if truncated_outputs > 0 {
        out.push_str(&format!(
            "{truncated_outputs} tool result(s) larger than {} MB were replaced in `thread.json` by a \
             `koko_export_truncated` marker with a preview.\n\n",
            MAX_TOOL_OUTPUT_BYTES / (1024 * 1024)
        ));
    }
    out.push_str(
        "## Redaction\n\n\
         Secret answers are never stored, so they are not in this export. Well-known credential \
         shapes (provider key prefixes, PEM private-key blocks) are replaced with \"…\" in both \
         transcript files. Everything else is verbatim: treat this archive as sensitive.\n\n\
         ## `thread.json` shape\n\n\
         ```json\n\
         {\n  \
         \"format\": \"koko-thread-export\",\n  \
         \"version\": 1,\n  \
         \"exported_at\": \"RFC 3339 timestamp\",\n  \
         \"through_seq\": 0,\n  \
         \"thread\": { \"id\": \"…\", \"title\": \"…\", \"provider\": \"claude-code\", \"model\": \"…\", \
         \"status\": \"…\", \"created_at\": \"…\", \"updated_at\": \"…\" },\n  \
         \"attachments\": [\n    \
         { \"name\": \"…\", \"path\": \"attachments/…\" or null, \"media_type\": \"…\", \"size_bytes\": 0, \
         \"source\": \"attachment\", \"included\": true, \"reason\": null }\n  ],\n  \
         \"entries\": [ … ]\n}\n```\n\n\
         `entries` are the transcript rows Koko renders, in order. Each is an object tagged by \
         `role`: `user` (with `message.parts`), `assistant` (`text`, optional `thinking`), \
         `tool_call` (`call.name`, `call.input`, `output`, `is_error`), `approval`, \
         `turn_summary`, `runtime_task`, `notice`, `image`, `visual`, and a few divider rows. \
         Every entry carries `seq` (its place in the thread's event log), `turn_id`, and `at`. \
         Attachment parts reference the manifest: an `attachment` part by `asset_id`, a `media` \
         part and tool-output `koko_media` markers by media `hash` (the manifest `name` starts \
         with its first 12 characters). Fields may be added in later versions; `version` changes \
         only when a field's meaning does.\n",
    );
    out
}

fn write_thread_json(
    out: &mut dyn Write,
    thread: &Thread,
    exported_at: DateTime<Utc>,
    through_seq: i64,
    manifest: &[ManifestEntry],
    truncated_outputs: u64,
    spool_path: &Path,
) -> Result<()> {
    let header = json!({
        "format": "koko-thread-export",
        "version": 1,
        "exported_at": exported_at.to_rfc3339(),
        "through_seq": through_seq,
        "thread": {
            "id": thread.id,
            "title": scrub_secrets(&thread.title),
            "provider": thread.provider.kind.as_str(),
            "model": thread.model,
            "effort": thread.effort,
            "status": serde_json::to_value(thread.status).unwrap_or(Value::Null),
            "created_at": thread.created_at.to_rfc3339(),
            "updated_at": thread.updated_at.to_rfc3339(),
            "parent_thread_id": thread.parent_thread_id,
        },
        "attachments": manifest.iter().map(ManifestEntry::to_json).collect::<Vec<_>>(),
        "truncated_tool_outputs": truncated_outputs,
    });
    let mut header = serde_json::to_string(&header)?;
    header.pop(); // the closing brace; entries stream in before it
    out.write_all(header.as_bytes())?;
    out.write_all(b",\"entries\":[")?;
    let spool = BufReader::new(std::fs::File::open(spool_path)?);
    let mut first = true;
    for line in spool.lines() {
        let line = line?;
        if !first {
            out.write_all(b",")?;
        }
        first = false;
        out.write_all(line.as_bytes())?;
    }
    out.write_all(b"]}\n")?;
    Ok(())
}

fn write_transcript_md(
    out: &mut dyn Write,
    thread: &Thread,
    exported_at: DateTime<Utc>,
    entries: u64,
    manifest: &[ManifestEntry],
    by_key: &HashMap<&str, &ManifestEntry>,
    spool_path: &Path,
) -> Result<()> {
    let agent = thread.provider.kind.display_name();
    let mut head = format!("# {}\n\n", scrub_secrets(&thread.title));
    head.push_str(&format!(
        "Exported from Koko on {} (UTC) · {} · {} entries. \
         Credential shapes are redacted; see `README.md`.\n",
        exported_at.format("%Y-%m-%d %H:%M"),
        agent,
        entries
    ));
    let listed: Vec<&ManifestEntry> = manifest.iter().filter(|entry| entry.path.is_none()).collect();
    if !listed.is_empty() {
        head.push_str(&format!("\n{} attachment(s) are listed by name only, not included:\n", listed.len()));
        for entry in &listed {
            head.push_str(&format!("- `{}` — {}\n", entry.name, entry.reason.as_deref().unwrap_or("not included")));
        }
    }
    out.write_all(head.as_bytes())?;
    let spool = BufReader::new(std::fs::File::open(spool_path)?);
    for line in spool.lines() {
        let line = line?;
        let row: TranscriptEntry = serde_json::from_str(&line)?;
        out.write_all(render_entry(&row, agent, by_key).as_bytes())?;
    }
    Ok(())
}

fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%d %H:%M").to_string()
}

/// Something that happened to the thread between turns, as one line of its own: the export's form of the transcript's
/// wavy event rows ("--- New session ---"). Plain text on both sides, so it never reads as a heading or a rule.
fn event_line(text: &str) -> String {
    format!("\n--- {text} ---\n")
}

/// One transcript row as Markdown. Text arrives already scrubbed from the
/// spool; tool input and output are previewed, with the full values in
/// `thread.json`.
fn render_entry(row: &TranscriptEntry, agent: &str, by_key: &HashMap<&str, &ManifestEntry>) -> String {
    use koko_protocol::{ApprovalDecision, NoticeLevel};
    match row {
        TranscriptEntry::User { message, at, .. } => {
            let mut out = format!("\n## You · {}\n\n", stamp(*at));
            for part in &message.parts {
                out.push_str(&render_part(part, by_key));
            }
            if !out.ends_with('\n') {
                out.push('\n');
            }
            out
        }
        TranscriptEntry::Assistant { text, thinking, at, complete, .. } => {
            let mut out = format!("\n## {agent} · {}\n\n", stamp(*at));
            if let Some(thinking) = thinking.as_deref().filter(|text| !text.trim().is_empty()) {
                out.push_str(&format!("<details><summary>Reasoning</summary>\n\n{}\n\n</details>\n\n", thinking.trim()));
            }
            out.push_str(text.trim());
            out.push('\n');
            if !complete {
                out.push_str("\n_(still writing when exported)_\n");
            }
            out
        }
        TranscriptEntry::ToolCall { call, output, is_error, complete, at, .. } => {
            let mut out = format!("\n### Tool: {} · {}\n\n", call.name, stamp(*at));
            if !call.input.is_null() {
                out.push_str(&fenced("json", &preview_json(&call.input)));
            }
            match output {
                Some(output) => {
                    out.push_str(if *is_error { "\nError:\n\n" } else { "\nResult:\n\n" });
                    out.push_str(&fenced("", &preview_value(output)));
                }
                None if !complete => out.push_str("\n_(still running when exported)_\n"),
                None => {}
            }
            out
        }
        TranscriptEntry::Approval { approval, decision, auto, .. } => {
            let outcome = match decision {
                Some(ApprovalDecision::AllowOnce) if *auto => "allowed automatically".to_string(),
                Some(ApprovalDecision::AllowOnce) => "allowed once".to_string(),
                Some(ApprovalDecision::AllowAlways) => "allowed always".to_string(),
                Some(ApprovalDecision::Deny { reason }) => match reason {
                    Some(reason) if !reason.is_empty() => format!("denied: {reason}"),
                    _ => "denied".to_string(),
                },
                Some(ApprovalDecision::Submit { .. }) => "answered".to_string(),
                None => "not answered".to_string(),
            };
            format!("\n> Approval — {}: {}\n", approval.summary, outcome)
        }
        TranscriptEntry::TurnSummary { stop_reason, usage, cost_usd, duration_ms, error, at, .. } => {
            let mut parts = vec![format!("turn ended {}", stamp(*at)), format!("{:.1}s", *duration_ms as f64 / 1000.0)];
            let tokens = usage.input_tokens + usage.output_tokens;
            if tokens > 0 {
                parts.push(format!("{tokens} tokens"));
            }
            if let Some(cost) = cost_usd {
                parts.push(format!("${cost:.4}"));
            }
            let mut out = format!("\n---\n\n_{}_\n", parts.join(" · "));
            if let Some(error) = error {
                out.push_str(&format!("\n> Error ({stop_reason:?}): {error}\n"));
            }
            out
        }
        TranscriptEntry::RuntimeTask { task, .. } => {
            format!("\n> Task — {}: {:?}\n", task.title, task.status)
        }
        TranscriptEntry::Notice { level, text, .. } => {
            let label = match level {
                NoticeLevel::Info => "Note",
                NoticeLevel::Warning => "Warning",
                NoticeLevel::Error => "Error",
            };
            format!("\n> {label}: {text}\n")
        }
        TranscriptEntry::Image { id, media, source, .. } => {
            let key = match media {
                Some(media) => format!("media:{}", media.hash),
                None => match data_uri(source) {
                    Some((_, data)) => match base64::engine::general_purpose::STANDARD.decode(data.trim()) {
                        Ok(bytes) => format!("inline:{}", hex_sha256(&bytes)),
                        Err(_) => format!("image:{id}"),
                    },
                    None => format!("image:{id}"),
                },
            };
            format!("\n{}\n", attachment_line(by_key.get(key.as_str()).copied(), "image"))
        }
        TranscriptEntry::Visual { visual, answer, .. } => {
            let mut out = format!("\n> Visual — {} (interactive, not included in this export)\n", visual.title);
            if let Some(answer) = answer
                && let Some(label) = &answer.label
            {
                out.push_str(&format!("> Answered: {label}\n"));
            }
            out
        }
        TranscriptEntry::BrowserOpen { request, resolution, .. } => {
            let state = if resolution.is_some() { "opened" } else { "not opened" };
            format!("\n> Browser — {} ({state})\n", request.url)
        }
        TranscriptEntry::Reverted { commit, files_restored, .. } => event_line(&format!(
            "Rewound to {} ({})",
            &commit[..12.min(commit.len())],
            if *files_restored { "files restored" } else { "conversation only" }
        )),
        TranscriptEntry::OutsideRepoChanged { repos, .. } => {
            let names: Vec<&str> = repos.iter().map(|repo| repo.repo.as_str()).collect();
            format!("\n> Changed outside the worktree: {}\n", names.join(", "))
        }
        TranscriptEntry::OutsideEditsDetected { edits, .. } => {
            let folders = if edits.folders.is_empty() { String::new() } else { format!(" in {}", edits.folders.join(", ")) };
            format!(
                "\n> Detected {} edited {} outside this folder{}, not shown here\n",
                edits.files,
                if edits.files == 1 { "file" } else { "files" },
                folders
            )
        }
        TranscriptEntry::PullRequestLinked { link, .. } => {
            format!("\n> Pull request: [{}/{}#{}]({})\n", link.owner, link.repo, link.number, link.url)
        }
        TranscriptEntry::Rotation { handoff, pending, .. } => {
            let mut out = event_line(if *pending { "Context refresh started" } else { "Context refreshed" });
            if let Some(handoff) = handoff.as_deref().filter(|text| !text.trim().is_empty()) {
                out.push_str(&format!("\n<details><summary>Handoff</summary>\n\n{}\n\n</details>\n", handoff.trim()));
            }
            out
        }
        TranscriptEntry::SessionCleared { .. } => event_line("New session"),
        TranscriptEntry::Forked { source_title, .. } => {
            event_line(&format!("Forked from {source_title}: history above is copied, below is this thread's own"))
        }
        TranscriptEntry::SettingsChanged { model, effort, .. } => {
            let mut parts = Vec::new();
            if let Some(model) = model {
                parts.push(format!("model {model}"));
            }
            if let Some(effort) = effort {
                parts.push(format!("effort {effort}"));
            }
            event_line(&format!("Settings changed: {}", parts.join(", ")))
        }
        TranscriptEntry::ContextChanged { permission_mode, previous_permission_mode, branch, previous_branch, .. } => {
            let mut out = String::new();
            if let Some(mode) = permission_mode {
                let from = previous_permission_mode.map(|before| format!("{} → ", before.label())).unwrap_or_default();
                out.push_str(&event_line(&format!("Permissions: {from}{}", mode.label())));
            }
            if let Some(branch) = branch {
                let from = previous_branch.as_deref().map(|before| format!(" (was {before})")).unwrap_or_default();
                out.push_str(&event_line(&format!("Now on branch {branch}{from}")));
            }
            out
        }
        TranscriptEntry::AgentUpdated { provider, .. } => event_line(&format!("{} updated", provider.display_name())),
        TranscriptEntry::History { from_machine_name, from_title, items, omitted, .. } => {
            let mut out = format!("\n## Earlier, on {from_machine_name}: {from_title}\n");
            for item in items {
                let who = match item.role {
                    koko_protocol::HistoryRole::User => "You",
                    koko_protocol::HistoryRole::Assistant => agent,
                    koko_protocol::HistoryRole::Tool => item.tool.as_deref().unwrap_or("Tool"),
                    koko_protocol::HistoryRole::Notice => "Note",
                };
                out.push_str(&format!("\n**{who}:** {}\n", item.text.trim()));
            }
            if *omitted > 0 {
                out.push_str(&format!("\n_({omitted} earlier entries omitted)_\n"));
            }
            out
        }
        TranscriptEntry::PalConsultation { pal_name, status, text, error, at, .. } => {
            let mut out = format!("\n### {pal_name} (Pal) · {}\n", stamp(*at));
            let body = text.trim();
            if !body.is_empty() {
                out.push('\n');
                out.push_str(body);
                out.push('\n');
            }
            match status {
                koko_protocol::PalConsultationStatus::Failed => {
                    let detail = error.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("Consultation failed.");
                    out.push_str(&format!("\n_Failed: {detail}_\n"));
                }
                koko_protocol::PalConsultationStatus::Stopped => {
                    out.push_str("\n_Stopped._\n");
                }
                koko_protocol::PalConsultationStatus::Running => {
                    out.push_str("\n_Still responding._\n");
                }
                koko_protocol::PalConsultationStatus::Completed => {}
            }
            out
        }
    }
}

fn render_part(part: &ContentPart, by_key: &HashMap<&str, &ManifestEntry>) -> String {
    match part {
        ContentPart::Text { text } => {
            let mut out = text.clone();
            if !out.ends_with('\n') {
                out.push('\n');
            }
            out
        }
        ContentPart::Attachment { asset_id, name, .. } => {
            format!("\n{}\n", attachment_line(by_key.get(format!("asset:{asset_id}").as_str()).copied(), name))
        }
        ContentPart::Media { media } => {
            format!("\n{}\n", attachment_line(by_key.get(format!("media:{}", media.hash).as_str()).copied(), "image"))
        }
        ContentPart::Audio { name, .. } => {
            format!("\n[attached audio: {}]\n", name.as_deref().unwrap_or("recording"))
        }
        ContentPart::Image { data, .. } => {
            let key = match base64::engine::general_purpose::STANDARD.decode(data.trim()) {
                Ok(bytes) => format!("inline:{}", hex_sha256(&bytes)),
                Err(_) => String::new(),
            };
            format!("\n{}\n", attachment_line(by_key.get(key.as_str()).copied(), "image"))
        }
        ContentPart::FileMention { path } => format!("@{path} "),
        ContentPart::Skill { name, .. } => format!("${name} "),
        ContentPart::Mention { name, display_name, .. } => format!("@{} ", display_name.as_deref().unwrap_or(name)),
        ContentPart::ThreadReference { title, .. } => format!("[thread: {title}] "),
        ContentPart::PullRequestReference { owner, repo, number, url, .. } => {
            format!("[{owner}/{repo}#{number}]({url}) ")
        }
        ContentPart::ThreadMessage { from_title, body, .. } => {
            format!("\n> Message from {from_title}:\n>\n> {}\n", body.trim().replace('\n', "\n> "))
        }
        ContentPart::AgentResults { items } => {
            let mut out = String::new();
            for item in items {
                out.push_str(&format!("\n> Agent result — {}: {}\n", item.title, item.status));
            }
            out
        }
        ContentPart::SystemRow { text, .. } => format!("\n> {text}\n"),
    }
}

/// How an attachment reads in the transcript: a link into the archive when
/// included, a named note with the reason when listed only.
fn attachment_line(entry: Option<&ManifestEntry>, fallback_name: &str) -> String {
    match entry {
        Some(entry) => match &entry.path {
            Some(path) => {
                let image = entry.media_type.as_deref().is_some_and(|kind| kind.starts_with("image/"));
                if image { format!("![{}]({path})", entry.name) } else { format!("[{}]({path})", entry.name) }
            }
            None => format!("_(attachment `{}` not included: {})_", entry.name, entry.reason.as_deref().unwrap_or("not included")),
        },
        None => format!("_(attachment `{fallback_name}`)_"),
    }
}

fn fenced(language: &str, body: &str) -> String {
    // A fence longer than any backtick run inside, so the preview cannot
    // break out of its block.
    let longest = body.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat((longest + 1).max(3));
    format!("{fence}{language}\n{}\n{fence}\n", body.trim_end())
}

fn preview_json(value: &Value) -> String {
    preview_text(&serde_json::to_string_pretty(value).unwrap_or_default())
}

fn preview_value(value: &Value) -> String {
    match value {
        Value::String(text) => preview_text(text),
        _ => preview_json(value),
    }
}

fn preview_text(text: &str) -> String {
    if text.len() <= MD_PREVIEW_BYTES {
        return text.to_string();
    }
    let mut cut = MD_PREVIEW_BYTES;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\n… ({} more bytes in thread.json)", &text[..cut], text.len() - cut)
}

/// A streaming ZIP writer: local headers with data descriptors, so entries
/// stream without knowing their size or CRC up front, then the central
/// directory. Text entries deflate; attachments are stored. No ZIP64: the
/// attachment caps keep archives far below 4 GB, and a transcript that
/// large fails plainly instead of writing a corrupt archive.
struct ZipWriter<W: Write> {
    inner: W,
    offset: u64,
    central: Vec<CentralEntry>,
    dos_time: u16,
    dos_date: u16,
}

struct CentralEntry {
    name: String,
    method: u16,
    crc: u32,
    compressed: u64,
    uncompressed: u64,
    local_offset: u64,
}

struct CountingWriter<'a, W: Write> {
    inner: &'a mut W,
    count: u64,
}

impl<W: Write> Write for CountingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.count += written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Counts and CRCs the uncompressed stream on its way to the compressor.
struct CrcWriter<W: Write> {
    inner: W,
    crc: u32,
    count: u64,
}

impl<W: Write> Write for CrcWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.crc = crc32_update(self.crc, &buf[..written]);
        self.count += written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 { 0xEDB8_8320 ^ (crc >> 1) } else { crc >> 1 };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

fn crc32_update(crc: u32, bytes: &[u8]) -> u32 {
    let mut crc = !crc;
    for byte in bytes {
        crc = CRC_TABLE[((crc ^ u32::from(*byte)) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

impl<W: Write> ZipWriter<W> {
    fn new(inner: W, at: DateTime<Utc>) -> Self {
        use chrono::{Datelike, Timelike};
        let dos_time = ((at.hour() as u16) << 11) | ((at.minute() as u16) << 5) | ((at.second() as u16) / 2);
        let dos_date = (((at.year().max(1980) - 1980) as u16) << 9) | ((at.month() as u16) << 5) | at.day() as u16;
        Self { inner, offset: 0, central: Vec::new(), dos_time, dos_date }
    }

    fn write_all(&mut self, bytes: &[u8]) -> Result<()> {
        self.inner.write_all(bytes)?;
        self.offset += bytes.len() as u64;
        Ok(())
    }

    /// Write one entry. `fill` streams the entry's bytes; nothing is
    /// buffered whole.
    fn entry(&mut self, name: &str, deflate: bool, fill: impl FnOnce(&mut dyn Write) -> Result<()>) -> Result<()> {
        let method: u16 = if deflate { 8 } else { 0 };
        let local_offset = self.offset;
        let mut header = Vec::with_capacity(30 + name.len());
        header.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        header.extend_from_slice(&20u16.to_le_bytes()); // version needed
        header.extend_from_slice(&0x0808u16.to_le_bytes()); // UTF-8 names + data descriptor
        header.extend_from_slice(&method.to_le_bytes());
        header.extend_from_slice(&self.dos_time.to_le_bytes());
        header.extend_from_slice(&self.dos_date.to_le_bytes());
        header.extend_from_slice(&0u32.to_le_bytes()); // crc, in the descriptor
        header.extend_from_slice(&0u32.to_le_bytes()); // compressed size
        header.extend_from_slice(&0u32.to_le_bytes()); // uncompressed size
        header.extend_from_slice(&(name.len() as u16).to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes()); // extra length
        header.extend_from_slice(name.as_bytes());
        self.write_all(&header)?;

        let (crc, uncompressed, compressed) = {
            let mut counting = CountingWriter { inner: &mut self.inner, count: 0 };
            let (crc, uncompressed) = if deflate {
                let encoder = flate2::write::DeflateEncoder::new(&mut counting, flate2::Compression::fast());
                let mut crc_writer = CrcWriter { inner: encoder, crc: 0, count: 0 };
                fill(&mut crc_writer)?;
                let CrcWriter { inner: encoder, crc, count } = crc_writer;
                encoder.finish()?;
                (crc, count)
            } else {
                let mut crc_writer = CrcWriter { inner: &mut counting, crc: 0, count: 0 };
                fill(&mut crc_writer)?;
                (crc_writer.crc, crc_writer.count)
            };
            (crc, uncompressed, counting.count)
        };
        self.offset += compressed;
        if uncompressed > u64::from(u32::MAX) || compressed > u64::from(u32::MAX) || local_offset > u64::from(u32::MAX) {
            anyhow::bail!("this thread is too large to export as one ZIP");
        }
        let mut descriptor = Vec::with_capacity(16);
        descriptor.extend_from_slice(&0x0807_4B50u32.to_le_bytes());
        descriptor.extend_from_slice(&crc.to_le_bytes());
        descriptor.extend_from_slice(&(compressed as u32).to_le_bytes());
        descriptor.extend_from_slice(&(uncompressed as u32).to_le_bytes());
        self.write_all(&descriptor)?;
        self.central.push(CentralEntry { name: name.to_string(), method, crc, compressed, uncompressed, local_offset });
        Ok(())
    }

    fn finish(mut self) -> Result<()> {
        let central_start = self.offset;
        let central = std::mem::take(&mut self.central);
        for entry in &central {
            let mut record = Vec::with_capacity(46 + entry.name.len());
            record.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
            record.extend_from_slice(&20u16.to_le_bytes()); // version made by
            record.extend_from_slice(&20u16.to_le_bytes()); // version needed
            record.extend_from_slice(&0x0808u16.to_le_bytes());
            record.extend_from_slice(&entry.method.to_le_bytes());
            record.extend_from_slice(&self.dos_time.to_le_bytes());
            record.extend_from_slice(&self.dos_date.to_le_bytes());
            record.extend_from_slice(&entry.crc.to_le_bytes());
            record.extend_from_slice(&(entry.compressed as u32).to_le_bytes());
            record.extend_from_slice(&(entry.uncompressed as u32).to_le_bytes());
            record.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
            record.extend_from_slice(&0u16.to_le_bytes()); // extra
            record.extend_from_slice(&0u16.to_le_bytes()); // comment
            record.extend_from_slice(&0u16.to_le_bytes()); // disk number
            record.extend_from_slice(&0u16.to_le_bytes()); // internal attributes
            record.extend_from_slice(&0u32.to_le_bytes()); // external attributes
            record.extend_from_slice(&(entry.local_offset as u32).to_le_bytes());
            record.extend_from_slice(entry.name.as_bytes());
            self.write_all(&record)?;
        }
        let central_size = self.offset - central_start;
        let count = central.len() as u16;
        let mut end = Vec::with_capacity(22);
        end.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        end.extend_from_slice(&count.to_le_bytes());
        end.extend_from_slice(&count.to_le_bytes());
        end.extend_from_slice(&(central_size as u32).to_le_bytes());
        end.extend_from_slice(&(central_start as u32).to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        self.write_all(&end)?;
        self.inner.flush()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{
        EventOrigin, EventPayload, MessageId, Project, ProviderInstance, ProviderKind, StopReason, TurnId, Usage, UserMessage,
    };
    use std::io::Read as _;

    #[test]
    fn scrub_replaces_credential_shapes_and_leaves_prose() {
        assert_eq!(scrub_secrets("key sk-abcdefghijklmnop1234 ok"), "key … ok");
        assert_eq!(scrub_secrets("ghp_1234567890abcdefghij"), "…");
        assert_eq!(scrub_secrets("github_pat_1234567890abcdefghij"), "…");
        assert_eq!(scrub_secrets("AKIAIOSFODNN7EXAMPLE"), "…");
        assert_eq!(scrub_secrets(&format!("{}-1234567890-abcd", "xoxb")), "…");
        assert_eq!(scrub_secrets("AIzaSyA1234567890abcdefghij"), "…");
        assert_eq!(
            scrub_secrets(&format!("before\n-----BEGIN {} PRIVATE KEY-----\nabc\n-----END {} PRIVATE KEY-----\nafter", "RSA", "RSA")),
            "before\n…\nafter"
        );
        assert_eq!(scrub_secrets(&format!("-----BEGIN {} KEY-----\nnever closed", "PRIVATE")), "…");
        // Prose about tokens, short lookalikes, and embedded words stay.
        assert_eq!(scrub_secrets("the token count is high"), "the token count is high");
        assert_eq!(scrub_secrets("sk-short"), "sk-short");
        assert_eq!(scrub_secrets("task-force-abcdefghijklmnop"), "task-force-abcdefghijklmnop");
        assert_eq!(scrub_secrets("a sk-abcdefghijklmnop1234- b"), "a …- b");
    }

    /// Parse a ZIP this module wrote: central directory, local headers, data
    /// descriptors, CRCs, and inflated contents.
    fn read_zip(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        let eocd = bytes.windows(4).rposition(|window| window == 0x0605_4B50u32.to_le_bytes()).expect("end of central directory");
        let count = u16::from_le_bytes(bytes[eocd + 10..eocd + 12].try_into().unwrap()) as usize;
        let mut at = u32::from_le_bytes(bytes[eocd + 16..eocd + 20].try_into().unwrap()) as usize;
        let mut files = Vec::new();
        for _ in 0..count {
            assert_eq!(&bytes[at..at + 4], &0x0201_4B50u32.to_le_bytes());
            let method = u16::from_le_bytes(bytes[at + 10..at + 12].try_into().unwrap());
            let crc = u32::from_le_bytes(bytes[at + 16..at + 20].try_into().unwrap());
            let compressed = u32::from_le_bytes(bytes[at + 20..at + 24].try_into().unwrap()) as usize;
            let name_len = u16::from_le_bytes(bytes[at + 28..at + 30].try_into().unwrap()) as usize;
            let local = u32::from_le_bytes(bytes[at + 42..at + 46].try_into().unwrap()) as usize;
            let name = String::from_utf8(bytes[at + 46..at + 46 + name_len].to_vec()).unwrap();
            assert_eq!(&bytes[local..local + 4], &0x0403_4B50u32.to_le_bytes());
            let local_name_len = u16::from_le_bytes(bytes[local + 26..local + 28].try_into().unwrap()) as usize;
            let data_at = local + 30 + local_name_len;
            let data = &bytes[data_at..data_at + compressed];
            assert_eq!(&bytes[data_at + compressed..data_at + compressed + 4], &0x0807_4B50u32.to_le_bytes(), "data descriptor");
            let contents = if method == 8 {
                let mut inflated = Vec::new();
                flate2::read::DeflateDecoder::new(data).read_to_end(&mut inflated).unwrap();
                inflated
            } else {
                data.to_vec()
            };
            assert_eq!(crc32_update(0, &contents), crc, "crc of {name}");
            files.push((name, contents));
            at += 46 + name_len;
        }
        files
    }

    fn scratch_paths(root: PathBuf) -> Paths {
        Paths {
            db: root.join("state.sqlite"),
            token_file: root.join("daemon.token"),
            port_file: root.join("daemon.port"),
            worktrees: root.join("worktrees"),
            assets: root.join("assets"),
            exports: root.join("exports"),
            settings: root.join("settings.json"),
            root,
        }
    }

    fn scratch_thread(store: &Store, title: &str) -> Thread {
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "Export fixture".into(),
            path: "/scratch/export".into(),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(json!({
            "id": Uuid::now_v7(), "project_id": project.id, "title": title,
            "provider": ProviderInstance::default_for(ProviderKind::ClaudeCode), "permission_mode": "supervised",
            "status": "idle", "cwd": project.path, "pinned": false, "created_at": now, "updated_at": now, "last_seq": 0,
        }))
        .unwrap();
        store.thread_upsert(&thread).unwrap();
        thread
    }

    fn turn(store: &Store, thread: &Thread, prompt: UserMessage, answer: &str) {
        let turn_id = TurnId::now_v7();
        store
            .event_append(
                thread.id,
                Some(turn_id),
                EventPayload::TurnStarted { message_id: MessageId::now_v7(), message: prompt, interaction_mode: Default::default() },
            )
            .unwrap();
        store
            .event_append(
                thread.id,
                Some(turn_id),
                EventPayload::AssistantMessageCompleted {
                    message_id: MessageId::now_v7(),
                    origin: EventOrigin::Root,
                    text: answer.into(),
                    thinking: None,
                },
            )
            .unwrap();
        store
            .event_append(
                thread.id,
                Some(turn_id),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 5,
                    terminal_message_id: None,
                    quiet: false,
                },
            )
            .unwrap();
    }

    #[test]
    fn export_builds_a_readable_and_machine_readable_archive() {
        let root = std::env::temp_dir().join(format!("koko-export-{}", Uuid::now_v7()));
        let paths = scratch_paths(root.clone());
        std::fs::create_dir_all(&paths.assets).unwrap();
        let store = Store::open_in_memory().unwrap().with_media_dir(paths.assets.clone());
        let thread = scratch_thread(&store, "Fix the parser");

        // One attachment on disk, one gone, one inline image.
        let present_id = Uuid::now_v7();
        std::fs::write(paths.assets.join(present_id.to_string()), b"notes body").unwrap();
        let missing_id = Uuid::now_v7();
        let prompt = UserMessage {
            parts: vec![
                ContentPart::Text { text: "use sk-abcdefghijklmnop1234 and read these".into() },
                ContentPart::Attachment {
                    asset_id: present_id,
                    name: "notes.txt".into(),
                    media_type: "text/plain".into(),
                    size: 10,
                    duration_ms: None,
                },
                ContentPart::Attachment {
                    asset_id: missing_id,
                    name: "gone.pdf".into(),
                    media_type: "application/pdf".into(),
                    size: 99,
                    duration_ms: None,
                },
                ContentPart::Image { media_type: "image/png".into(), data: base64::engine::general_purpose::STANDARD.encode(b"png-bytes") },
            ],
        };
        turn(&store, &thread, prompt, "Done. The token count is fine.");
        let thread = store.thread_get(thread.id).unwrap().unwrap();

        let result = build_export(&store, &paths, &thread).unwrap();
        assert_eq!(result.file_name, "Fix the parser.zip");
        assert_eq!(result.entries, 3);
        assert_eq!(result.attachments_included, 2);
        assert_eq!(result.attachments_listed, 1);

        let archive = std::fs::read(export_file(&paths, &result.export_id).unwrap()).unwrap();
        assert_eq!(archive.len() as u64, result.size_bytes);
        let files = read_zip(&archive);
        let names: Vec<&str> = files.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names[0], "README.md");
        assert!(names.contains(&"thread.json") && names.contains(&"transcript.md"));
        assert!(names.contains(&"attachments/notes.txt"));
        assert!(names.iter().any(|name| name.starts_with("attachments/image-") && name.ends_with(".png")));

        let get = |name: &str| String::from_utf8(files.iter().find(|(n, _)| n == name).unwrap().1.clone()).unwrap();
        let machine: Value = serde_json::from_str(&get("thread.json")).unwrap();
        assert_eq!(machine["format"], "koko-thread-export");
        assert_eq!(machine["version"], 1);
        assert_eq!(machine["thread"]["title"], "Fix the parser");
        assert_eq!(machine["entries"].as_array().unwrap().len(), 3);
        let manifest = machine["attachments"].as_array().unwrap();
        assert_eq!(manifest.len(), 3);
        let gone = manifest.iter().find(|entry| entry["name"] == "gone.pdf").unwrap();
        assert_eq!(gone["included"], false);
        assert_eq!(gone["reason"], "no longer on this machine");

        let readable = get("transcript.md");
        assert!(readable.contains("# Fix the parser"));
        assert!(readable.contains("## You ·"));
        assert!(readable.contains("## Claude Code ·"));
        assert!(readable.contains("[notes.txt](attachments/notes.txt)"));
        assert!(readable.contains("`gone.pdf` not included: no longer on this machine"));
        // The pasted key is scrubbed from both files; prose about tokens is not.
        assert!(!readable.contains("sk-abcdefghijklmnop1234"));
        assert!(!get("thread.json").contains("sk-abcdefghijklmnop1234"));
        assert!(readable.contains("The token count is fine."));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn export_of_an_empty_thread_and_many_turns() {
        let root = std::env::temp_dir().join(format!("koko-export-{}", Uuid::now_v7()));
        let paths = scratch_paths(root.clone());
        let store = Store::open_in_memory().unwrap();
        let thread = scratch_thread(&store, "");
        let result = build_export(&store, &paths, &thread).unwrap();
        assert_eq!(result.file_name, "Koko thread.zip");
        assert_eq!(result.entries, 0);
        let files = read_zip(&std::fs::read(export_file(&paths, &result.export_id).unwrap()).unwrap());
        let machine: Value = serde_json::from_slice(&files.iter().find(|(name, _)| name == "thread.json").unwrap().1).unwrap();
        assert_eq!(machine["entries"].as_array().unwrap().len(), 0);

        // Many turns exercise the drain path; every row still lands, in order.
        for n in 0..300 {
            turn(&store, &thread, UserMessage::text(format!("question {n}")), &format!("answer {n}"));
        }
        let thread = store.thread_get(thread.id).unwrap().unwrap();
        let result = build_export(&store, &paths, &thread).unwrap();
        assert_eq!(result.entries, 900);
        let files = read_zip(&std::fs::read(export_file(&paths, &result.export_id).unwrap()).unwrap());
        let readable = String::from_utf8(files.iter().find(|(name, _)| name == "transcript.md").unwrap().1.clone()).unwrap();
        assert!(readable.find("question 0").unwrap() < readable.find("question 299").unwrap());
        assert!(readable.contains("answer 299"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn oversized_attachments_are_listed_not_included() {
        let root = std::env::temp_dir().join(format!("koko-export-{}", Uuid::now_v7()));
        let paths = scratch_paths(root.clone());
        std::fs::create_dir_all(&paths.assets).unwrap();
        let store = Store::open_in_memory().unwrap();
        let thread = scratch_thread(&store, "Big file");
        let asset_id = Uuid::now_v7();
        let file = std::fs::File::create(paths.assets.join(asset_id.to_string())).unwrap();
        file.set_len(MAX_ATTACHMENT_BYTES + 1).unwrap();
        drop(file);
        let prompt = UserMessage {
            parts: vec![ContentPart::Attachment {
                asset_id,
                name: "huge.bin".into(),
                media_type: "application/octet-stream".into(),
                size: MAX_ATTACHMENT_BYTES + 1,
                duration_ms: None,
            }],
        };
        turn(&store, &thread, prompt, "ok");
        let thread = store.thread_get(thread.id).unwrap().unwrap();
        let result = build_export(&store, &paths, &thread).unwrap();
        assert_eq!(result.attachments_included, 0);
        assert_eq!(result.attachments_listed, 1);
        let files = read_zip(&std::fs::read(export_file(&paths, &result.export_id).unwrap()).unwrap());
        assert!(!files.iter().any(|(name, _)| name.starts_with("attachments/")));
        let readable = String::from_utf8(files.iter().find(|(name, _)| name == "transcript.md").unwrap().1.clone()).unwrap();
        assert!(readable.contains("larger than the 50 MB per-file export limit"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn export_file_rejects_anything_but_a_built_archive_id() {
        let paths = scratch_paths(std::env::temp_dir().join("koko-export-none"));
        assert!(export_file(&paths, "../state.sqlite").is_none());
        assert!(export_file(&paths, "not-a-uuid").is_none());
        assert!(export_file(&paths, &Uuid::new_v4().to_string()).is_none());
    }
}
