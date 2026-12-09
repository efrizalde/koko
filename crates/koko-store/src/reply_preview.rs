//! `Thread::latest_reply_preview`: the plain-text start of a thread's latest main-agent reply, for thread lists.
use crate::Store;
use anyhow::Result;
use koko_protocol::Thread;
use rusqlite::OptionalExtension;

/// Characters a preview keeps before it is cut on a word with "…".
const REPLY_PREVIEW_CHARS: usize = 240;

/// How much of a reply's text the query reads: enough to find prose after a leading code block.
const SOURCE_CHARS: usize = 4000;

/// The latest completed main-agent message with text: subagent prose (`origin.kind = 'agent'`) and messages that
/// only carried tool calls are skipped. Old events have no `origin` and are the main agent's. Walks the thread's
/// events newest first on `events_thread`; on a real store that stops within a few hundred rows.
const LATEST_REPLY_SQL: &str = "
    SELECT substr(json_extract(payload, '$.text'), 1, ?2) FROM events
    WHERE thread_id = ?1 AND kind = 'assistant_message_completed'
      AND COALESCE(json_extract(payload, '$.origin.kind'), 'root') = 'root'
      AND trim(json_extract(payload, '$.text')) != ''
    ORDER BY seq DESC LIMIT 1";

impl Store {
    /// Fill `latest_reply_preview` on each thread. Call it for the rows a client receives, after filtering: it
    /// costs one indexed lookup per thread.
    pub fn fill_reply_previews(&self, threads: &mut [Thread]) -> Result<()> {
        self.with(|c| {
            let mut statement = c.prepare_cached(LATEST_REPLY_SQL)?;
            for thread in threads.iter_mut() {
                let text: Option<String> = statement
                    .query_row(rusqlite::params![thread.id.to_string(), SOURCE_CHARS as i64], |row| row.get(0))
                    .optional()?
                    .flatten();
                thread.latest_reply_preview = text.as_deref().and_then(reply_preview);
            }
            Ok(())
        })
    }
}

/// Markdown to a one-paragraph plain-text preview: no heading, list, quote or emphasis marks, no backticks, link
/// labels without their targets, code fences dropped (a reply that is only code reads "Code"), whitespace
/// collapsed, cut to [`REPLY_PREVIEW_CHARS`] on a word with "…". `None` when nothing readable is left.
fn reply_preview(markdown: &str) -> Option<String> {
    let mut lines = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut had_code = false;
    for line in markdown.lines() {
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();
        if let Some((mark, width)) = fence {
            let run = trimmed.chars().take_while(|&ch| ch == mark).count();
            if run >= width && trimmed[run..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if indent <= 3 {
            for mark in ['`', '~'] {
                let run = trimmed.chars().take_while(|&ch| ch == mark).count();
                if run >= 3 {
                    fence = Some((mark, run));
                    had_code = true;
                }
            }
            if fence.is_some() {
                continue;
            }
        }
        if let Some(text) = block_text(trimmed) {
            lines.push(inline_text(text));
        }
    }
    let text = lines.join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return had_code.then(|| "Code".to_string());
    }
    Some(cut(&text, REPLY_PREVIEW_CHARS))
}

/// A line without its block markers (headings, quotes, list bullets, task boxes), or `None` for a line that
/// carries no text: rules, table separators, blank lines.
fn block_text(mut line: &str) -> Option<&str> {
    loop {
        let before = line;
        line = line.trim_start();
        if let Some(rest) = line.strip_prefix('>') {
            line = rest;
        }
        if before == line {
            break;
        }
    }
    let compact: String = line.chars().filter(|ch| !ch.is_whitespace()).collect();
    if compact.is_empty() {
        return None;
    }
    let rule = |mark: char| compact.len() >= 3 && compact.chars().all(|ch| ch == mark);
    if rule('-') || rule('*') || rule('_') || rule('=') {
        return None;
    }
    if compact.contains('-') && compact.chars().all(|ch| matches!(ch, '|' | '-' | ':')) {
        return None;
    }
    let hashes = line.chars().take_while(|&ch| ch == '#').count();
    if (1..=6).contains(&hashes) && (line[hashes..].is_empty() || line[hashes..].starts_with([' ', '\t'])) {
        line = line[hashes..].trim_end_matches(['#', ' ']);
    }
    let line = line.trim_start();
    let bullet = ["- ", "* ", "+ "].iter().find_map(|bullet| line.strip_prefix(bullet));
    let line = match bullet {
        Some(rest) => rest,
        None => {
            let digits = line.chars().take_while(char::is_ascii_digit).count();
            match line[digits..].strip_prefix(". ").or_else(|| line[digits..].strip_prefix(") ")) {
                Some(rest) if (1..=9).contains(&digits) => rest,
                _ => line,
            }
        }
    };
    let line = line.trim_start();
    let line = ["[ ] ", "[x] ", "[X] "].iter().find_map(|task| line.strip_prefix(task)).unwrap_or(line);
    Some(line)
}

/// Inline Markdown to text: code spans keep their content, links and images keep their label, emphasis and
/// strike marks go, table pipes become spaces, backslash escapes keep the escaped character.
fn inline_text(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        match ch {
            '\\' if chars.get(i + 1).is_some_and(|next| next.is_ascii_punctuation()) => {
                out.push(chars[i + 1]);
                i += 2;
            }
            '`' => {
                let run = chars[i..].iter().take_while(|&&c| c == '`').count();
                let close = (i + run..chars.len())
                    .find(|&j| chars[j..].iter().take_while(|&&c| c == '`').count() == run && (j == 0 || chars[j - 1] != '`'));
                match close {
                    Some(end) => {
                        out.extend(&chars[i + run..end]);
                        i = end + run;
                    }
                    None => i += run,
                }
            }
            '!' if chars.get(i + 1) == Some(&'[') => match link(&chars, i + 1) {
                Some((label, end)) => {
                    out.push_str(&inline_text(&label));
                    i = end;
                }
                None => {
                    out.push('!');
                    i += 1;
                }
            },
            '[' => match link(&chars, i) {
                Some((label, end)) => {
                    out.push_str(&inline_text(&label));
                    i = end;
                }
                None => {
                    out.push('[');
                    i += 1;
                }
            },
            '<' => {
                let end = chars[i + 1..].iter().position(|&c| c == '>' || c.is_whitespace()).map(|p| i + 1 + p);
                let inner: String = end.map(|end| chars[i + 1..end].iter().collect()).unwrap_or_default();
                if end.is_some_and(|end| chars[end] == '>') && (inner.contains("://") || inner.starts_with("mailto:")) {
                    out.push_str(inner.trim_start_matches("mailto:"));
                    i = end.unwrap_or(i) + 1;
                } else {
                    out.push('<');
                    i += 1;
                }
            }
            '*' | '~' => i += 1,
            '_' => {
                let run = chars[i..].iter().take_while(|&&c| c == '_').count();
                let before = i.checked_sub(1).map(|j| chars[j]);
                let after = chars.get(i + run).copied();
                if before.is_some_and(char::is_alphanumeric) && after.is_some_and(char::is_alphanumeric) {
                    out.extend(&chars[i..i + run]);
                }
                i += run;
            }
            '|' => {
                out.push(' ');
                i += 1;
            }
            _ => {
                out.push(ch);
                i += 1;
            }
        }
    }
    out
}

/// A `[label](target)`, `[label][ref]` or `[^note]` starting at `open`: the label (empty for a footnote) and the
/// index after it. `None` when the brackets don't form a link, so the text stays as written.
fn link(chars: &[char], open: usize) -> Option<(String, usize)> {
    let close = matching(chars, open, '[', ']')?;
    let label: String = chars[open + 1..close].iter().collect();
    if label.starts_with('^') {
        return Some((String::new(), close + 1));
    }
    match chars.get(close + 1) {
        Some('(') => Some((label, matching(chars, close + 1, '(', ')')? + 1)),
        Some('[') => Some((label, matching(chars, close + 1, '[', ']')? + 1)),
        _ => None,
    }
}

fn matching(chars: &[char], open: usize, left: char, right: char) -> Option<usize> {
    let mut depth = 0usize;
    for (offset, &ch) in chars[open..].iter().enumerate() {
        if ch == left {
            depth += 1;
        } else if ch == right {
            depth -= 1;
            if depth == 0 {
                return Some(open + offset);
            }
        }
    }
    None
}

/// `text` cut to at most `limit` grapheme clusters plus "…", on the last space when one falls in the second half.
fn cut(text: &str, limit: usize) -> String {
    if !crate::text::exceeds_graphemes(text, limit) {
        return text.to_string();
    }
    let head = crate::text::grapheme_prefix(text, limit);
    let head = match head.rfind(' ') {
        Some(space) if crate::text::grapheme_count_up_to(&head[..space], limit) >= limit / 2 => &head[..space],
        _ => head,
    };
    format!("{}…", head.trim_end_matches(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';' | ':' | '-' | '—')))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_reads_as_plain_text() {
        let reply = "# Done\n\nI **fixed** the `login` bug in [auth.rs](src/auth.rs#L4) and ~~removed~~ _old_ code.\n\n\
                     - First item\n2. Second item\n> quoted [^1]\n\n---\n| a | b |\n|---|:-:|\n![shot](x.png) <https://example.com>";
        assert_eq!(
            reply_preview(reply).unwrap(),
            "Done I fixed the login bug in auth.rs and removed old code. First item Second item quoted a b shot https://example.com"
        );
    }

    #[test]
    fn code_fences_are_dropped_and_words_keep_their_marks() {
        let reply = "Run this:\n\n```rust\nfn main() { println!(\"*hi*\") }\n```\n\nThen check snake_case_names, 2 \\* 3 and a < b.";
        assert_eq!(reply_preview(reply).unwrap(), "Run this: Then check snake_case_names, 2 * 3 and a < b.");
        assert_eq!(reply_preview("```\nonly code\n```").unwrap(), "Code");
        assert_eq!(reply_preview("  \n\n---\n"), None);
    }

    #[test]
    fn long_replies_are_cut_on_a_word() {
        let reply = "word ".repeat(100);
        let preview = reply_preview(&reply).unwrap();
        assert!(preview.ends_with("word…"), "{preview}");
        assert!(preview.chars().count() <= REPLY_PREVIEW_CHARS + 1);
        let unbroken = "x".repeat(500);
        assert_eq!(reply_preview(&unbroken).unwrap().chars().count(), REPLY_PREVIEW_CHARS + 1);
        assert_eq!(reply_preview("Short  and\n\nsweet.").unwrap(), "Short and sweet.");
    }

    #[test]
    fn cuts_never_split_a_grapheme_cluster() {
        // A flag straddling the limit stays whole instead of leaving half of it.
        let reply = format!("{}tail", "\u{1F1EF}\u{1F1F5}".repeat(REPLY_PREVIEW_CHARS));
        let preview = reply_preview(&reply).unwrap();
        assert_eq!(preview, format!("{}…", "\u{1F1EF}\u{1F1F5}".repeat(REPLY_PREVIEW_CHARS)));
        // A decomposed accent at the boundary keeps its combining mark.
        let reply = format!("{}e\u{301}tail", "x".repeat(REPLY_PREVIEW_CHARS - 1));
        assert!(reply_preview(&reply).unwrap().ends_with("e\u{301}…"));
    }
}
