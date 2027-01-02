//! Kept copies of the pictures a reply names (`![shot](.screenshots/a.png)`), so the picture still loads after its
//! file or worktree is deleted. When an assistant message completes, the pictures its text names are copied into
//! `kept-images/` in the data folder, off the turn path; the thread picture route serves the live file while it
//! exists and falls back to the kept copy only when the live file is gone. A copy is made through the same checks
//! the route applies (`thread_image::load`: local disk, image by content, size), so a picture the route would
//! refuse is never kept. Copies are bounded per picture, per message, and in total, oldest out first. Nothing here
//! logs a picture's path. Everything blocks; callers run it on the blocking pool.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::thread_image::{Loaded, load};

/// One kept picture is at most this large. The route serves live files up to 50 MB; a kept copy is a fallback for
/// screenshots, so it stays well under that.
pub(crate) const MAX_PICTURE_BYTES: usize = 10 * 1024 * 1024;
/// One message keeps at most this many pictures, and at most this many bytes of them.
pub(crate) const MAX_PICTURES_PER_MESSAGE: usize = 16;
pub(crate) const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
/// The whole kept store is at most this large; the oldest copies go first.
pub(crate) const MAX_STORE_BYTES: u64 = 512 * 1024 * 1024;

/// The bounds one copy pass runs under. Production uses the constants above; tests shrink them.
#[derive(Clone, Copy)]
pub(crate) struct Caps {
    pub picture: usize,
    pub per_message: usize,
    pub message_bytes: usize,
    pub store: u64,
}

pub(crate) const CAPS: Caps =
    Caps { picture: MAX_PICTURE_BYTES, per_message: MAX_PICTURES_PER_MESSAGE, message_bytes: MAX_MESSAGE_BYTES, store: MAX_STORE_BYTES };

/// Where kept copies live inside the data folder.
pub(crate) fn dir(data_root: &Path) -> PathBuf {
    data_root.join("kept-images")
}

/// One kept copy's file name: the thread and the reference as the message wrote it, hashed, so the route finds the
/// copy for exactly the reference it was asked for and one thread's copies never answer for another's.
fn file_name(thread_id: Uuid, reference: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(thread_id.as_bytes());
    hash.update([0]);
    hash.update(reference.trim().as_bytes());
    let digest = hash.finalize();
    let mut name = String::with_capacity(68);
    for byte in digest {
        name.push_str(&format!("{byte:02x}"));
    }
    name.push_str(".img");
    name
}

/// Copy the pictures `text` names into the kept store. `root` is the thread's folder, `home` the user's (`~/`), as
/// the route resolves them. A picture that cannot be copied is passed over; this never fails the caller.
pub(crate) fn keep_message_pictures(data_root: &Path, root: &Path, home: Option<&Path>, thread_id: Uuid, text: &str, caps: Caps) {
    let references = references(text);
    if references.is_empty() {
        return;
    }
    // One copy pass at a time, so two messages finishing together cannot both evict against a stale total.
    static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _gate = GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = dir(data_root);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let mut kept_bytes = 0usize;
    let mut fresh: Vec<PathBuf> = Vec::new();
    for reference in references.into_iter().take(caps.per_message) {
        if kept_bytes >= caps.message_bytes {
            break;
        }
        let limit = caps.picture.min(caps.message_bytes - kept_bytes);
        let Ok(Loaded::Fresh(image)) = load(root, home, &reference, limit, None) else { continue };
        kept_bytes += image.bytes.len();
        let name = file_name(thread_id, &reference);
        if write_copy(&dir, &name, &image.bytes) {
            fresh.push(dir.join(name));
        }
    }
    evict(&dir, caps.store, &fresh);
}

/// The kept copy for a reference the live file no longer answers for, read with the route's checks and version
/// handling. `known` is the version the caller already holds, as in `thread_image::load`.
pub(crate) fn load_kept(data_root: &Path, thread_id: Uuid, reference: &str, limit: usize, known: Option<&str>) -> Option<Loaded> {
    load(&dir(data_root), None, &file_name(thread_id, reference), limit, known).ok()
}

/// Write one copy whole or not at all: a temp file in the same folder, renamed over any older copy of the same
/// reference, so a reader never sees half a picture and a re-shown picture keeps its newest version.
fn write_copy(dir: &Path, name: &str, bytes: &[u8]) -> bool {
    let temp = dir.join(format!(".{name}.{}", Uuid::now_v7().simple()));
    if std::fs::write(&temp, bytes).is_ok() && std::fs::rename(&temp, dir.join(name)).is_ok() {
        return true;
    }
    let _ = std::fs::remove_file(&temp);
    false
}

/// Drop the oldest copies until the store is under `cap`. Only this module's own files count: `<hash>.img`.
/// Copies this pass just wrote go last, in write order: they can share one modified time, and the newest
/// message's pictures are the ones worth keeping.
fn evict(dir: &Path, cap: u64, fresh: &[PathBuf]) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut copies: Vec<(std::time::SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(|name| name.ends_with(".img")))
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            meta.is_file().then(|| (meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH), meta.len(), entry.path()))
        })
        .collect();
    let mut total: u64 = copies.iter().map(|(_, len, _)| len).sum();
    if total <= cap {
        return;
    }
    copies.sort_by_key(|(modified, _, path)| match fresh.iter().position(|kept| kept == path) {
        Some(order) => (1, std::time::SystemTime::UNIX_EPOCH, order),
        None => (0, *modified, 0),
    });
    for (_, len, path) in copies {
        if total <= cap {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// The local picture references a reply's Markdown names, in order, each once: `![alt](dest)` and
/// `![alt](<dest> "title")`, outside fenced code, where an image is an example rather than a picture. Remote,
/// inline, and other-scheme sources are not files on this computer and are left out; `file://` and a Windows drive
/// letter are paths. Reference-style images (`![alt][label]`) are not read here, so they keep loading from the
/// live file only.
fn references(text: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    for line in text.lines() {
        let trimmed = line.trim_start();
        let marker = (*b"`~").into_iter().find(|mark| trimmed.bytes().take_while(|byte| byte == mark).count() >= 3);
        if let Some(mark) = marker {
            let run = trimmed.bytes().take_while(|byte| *byte == mark).count();
            match fence {
                None => fence = Some((mark, run)),
                Some((open, len)) if open == mark && run >= len => fence = None,
                Some(_) => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let mut rest = line;
        while let Some(start) = rest.find("![") {
            rest = &rest[start + 2..];
            let Some(close) = rest.find("](") else { break };
            if rest[..close].contains(['[', ']']) {
                continue;
            }
            rest = &rest[close + 2..];
            let Some((dest, after)) = destination(rest) else { break };
            rest = after;
            let dest = dest.trim();
            if is_local_reference(dest) && !found.iter().any(|seen| seen == dest) {
                found.push(dest.to_owned());
            }
        }
    }
    found
}

/// One Markdown destination at the start of `text`: `<dest>` (spaces and parentheses allowed) or a bare run up to
/// whitespace or the closing paren, with one level of balanced parentheses inside it. Returns the destination and
/// the text after the closing paren.
fn destination(text: &str) -> Option<(&str, &str)> {
    let text = text.trim_start();
    if let Some(inner) = text.strip_prefix('<') {
        let end = inner.find('>')?;
        let after = inner[end + 1..].trim_start();
        let after = title(after);
        return Some((&inner[..end], after.strip_prefix(')')?));
    }
    let mut depth = 0usize;
    for (index, ch) in text.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' if depth == 0 => return Some((&text[..index], &text[index + 1..])),
            ')' => depth -= 1,
            ch if ch.is_whitespace() => {
                let after = title(text[index..].trim_start());
                return Some((&text[..index], after.strip_prefix(')')?));
            }
            _ => {}
        }
    }
    None
}

/// Skip an optional `"title"`, `'title'` or `(title)` after a destination.
fn title(text: &str) -> &str {
    if let Some(inner) = text.strip_prefix('(')
        && let Some(end) = inner.find(')')
    {
        return inner[end + 1..].trim_start();
    }
    for quote in ['"', '\''] {
        if let Some(inner) = text.strip_prefix(quote)
            && let Some(end) = inner.find(quote)
        {
            return inner[end + 1..].trim_start();
        }
    }
    text
}

/// Whether a destination names a file on this computer, as the clients decide it: relative, absolute, `~/`, or
/// `file://`. A Windows drive letter is a path, not a scheme.
fn is_local_reference(dest: &str) -> bool {
    if dest.is_empty() || dest.starts_with("//") {
        return false;
    }
    if dest.get(..7).is_some_and(|head| head.eq_ignore_ascii_case("file://")) {
        return dest.len() > 7;
    }
    let bytes = dest.as_bytes();
    if bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && b"/\\".contains(&bytes[2]) {
        return true;
    }
    match dest.find(':') {
        Some(colon) => {
            !dest[..colon].bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
                || !dest.as_bytes()[0].is_ascii_alphabetic()
        }
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::{Caps, dir, file_name, keep_message_pictures, load_kept, references};
    use crate::thread_image::Loaded;
    use std::path::{Path, PathBuf};
    use uuid::Uuid;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const CAPS: Caps = Caps { picture: 1024, per_message: 16, message_bytes: 4096, store: 1 << 20 };

    fn base(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("koko-kept-{name}-{}", Uuid::now_v7()));
        std::fs::create_dir_all(base.join("thread")).unwrap();
        std::fs::create_dir_all(base.join("data")).unwrap();
        base
    }

    fn keep(base: &Path, thread: Uuid, text: &str, caps: Caps) {
        keep_message_pictures(&base.join("data"), &base.join("thread"), None, thread, text, caps);
    }

    fn kept_bytes(base: &Path, thread: Uuid, reference: &str) -> Option<Vec<u8>> {
        match load_kept(&base.join("data"), thread, reference, 1 << 20, None) {
            Some(Loaded::Fresh(image)) => Some(image.bytes),
            _ => None,
        }
    }

    #[test]
    fn references_are_the_local_pictures_a_reply_names() {
        let text = "Done.\n\n![shot](.screenshots/a.png)\n![wide](<my shots/b (1).png> \"caption\")\n\
                    ![again](.screenshots/a.png) ![web](https://example.com/x.png) ![inline](data:image/png;base64,AAAA)\n\
                    ![home](~/Pictures/c.png) ![url](file:///tmp/d.png) ![drive](D:\\cache\\e.png)\n\
                    ```\n![example](fenced.png)\n```\n![title](titled.png 'hi')\n";
        assert_eq!(
            references(text),
            [".screenshots/a.png", "my shots/b (1).png", "~/Pictures/c.png", "file:///tmp/d.png", "D:\\cache\\e.png", "titled.png"]
        );
        assert!(references("no pictures here").is_empty());
        // A parenthesized title is a title too, and must not hide the rest of the line.
        assert_eq!(references("![a](a.png (caption)) ![b](<b.png> (caption))"), ["a.png", "b.png"]);
    }

    // The point of the store: the file, then the whole folder it lived in, can go and the picture still loads.
    // While the file exists its newest version is the one copied, and another thread gets nothing.
    #[test]
    fn a_kept_picture_loads_after_its_file_and_folder_are_deleted() {
        let base = base("deleted");
        let thread = Uuid::now_v7();
        std::fs::create_dir_all(base.join("thread/shots")).unwrap();
        std::fs::write(base.join("thread/shots/a.png"), PNG).unwrap();
        keep(&base, thread, "![shot](shots/a.png)", CAPS);
        std::fs::remove_dir_all(base.join("thread")).unwrap();
        assert_eq!(kept_bytes(&base, thread, "shots/a.png").as_deref(), Some(PNG));
        assert_eq!(kept_bytes(&base, Uuid::now_v7(), "shots/a.png"), None, "another thread's reference finds no copy");

        // Saved again and shown again: the kept copy is the new version.
        std::fs::create_dir_all(base.join("thread/shots")).unwrap();
        let newer = [PNG, b"newer"].concat();
        std::fs::write(base.join("thread/shots/a.png"), &newer).unwrap();
        keep(&base, thread, "![shot](shots/a.png)", CAPS);
        std::fs::remove_dir_all(base.join("thread")).unwrap();
        assert_eq!(kept_bytes(&base, thread, "shots/a.png").as_deref(), Some(newer.as_slice()));
        std::fs::remove_dir_all(base).unwrap();
    }

    // A picture the route would refuse is never kept: not an image by content, over the per-picture cap, missing.
    #[test]
    fn refused_pictures_are_never_kept() {
        let base = base("refused");
        let thread = Uuid::now_v7();
        std::fs::write(base.join("thread/notes.png"), b"plain text, not a picture").unwrap();
        std::fs::write(base.join("thread/big.png"), [PNG, &[0; 2048]].concat()).unwrap();
        keep(&base, thread, "![a](notes.png) ![b](big.png) ![c](missing.png)", CAPS);
        for reference in ["notes.png", "big.png", "missing.png"] {
            assert_eq!(kept_bytes(&base, thread, reference), None, "{reference}");
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    // Bounds: one message keeps a capped count and byte total, and the store evicts its oldest copies first.
    #[test]
    fn bounds_hold_per_message_and_in_total() {
        let base = base("bounds");
        let thread = Uuid::now_v7();
        for index in 0..6 {
            std::fs::write(base.join(format!("thread/{index}.png")), [PNG, &[index; 100]].concat()).unwrap();
        }
        let text = (0..6).map(|index| format!("![{index}]({index}.png)")).collect::<Vec<_>>().join(" ");
        keep(&base, thread, &text, Caps { per_message: 3, ..CAPS });
        let kept: Vec<_> = (0..6).filter(|index| kept_bytes(&base, thread, &format!("{index}.png")).is_some()).collect();
        assert_eq!(kept, [0, 1, 2], "the per-message count cap holds");

        // Each picture is 116 bytes; a 300 byte store keeps the newest two and drops the oldest.
        keep(&base, thread, &text, Caps { store: 300, ..CAPS });
        let kept: Vec<_> = (0..6).filter(|index| kept_bytes(&base, thread, &format!("{index}.png")).is_some()).collect();
        assert_eq!(kept, [4, 5], "oldest copies out first");
        let total: u64 = std::fs::read_dir(dir(&base.join("data"))).unwrap().flatten().map(|entry| entry.metadata().unwrap().len()).sum();
        assert!(total <= 300, "store total {total} over its cap");
        assert_eq!(file_name(thread, " 4.png "), file_name(thread, "4.png"), "the reference is trimmed the same way");
        std::fs::remove_dir_all(base).unwrap();
    }
}
