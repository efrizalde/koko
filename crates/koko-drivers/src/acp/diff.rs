//! The unified diff a finished tool call's content shows in the diff view (T3 Code's
//! `acpToolCallDiffPatch`): a V2 patch the wire marked [`wire::DIFF`], or a V1 diff's old and new text
//! as the patch T3 Code builds with jsdiff's `structuredPatch` and `formatPatch(…, FILE_HEADERS_ONLY)`.
//! A call with any patch no view can draw ([`wire::UNPREVIEWABLE`]) previews none of its diffs, unless
//! its one diff is a `snippet` with old and new text ([`wire::SNIPPET_EDIT`]): that is an edit.

use agent_client_protocol::schema::v1::{ContentBlock, ToolCallContent};
use similar::{Algorithm, DiffOp, TextDiff};

use super::wire;

/// Lines of context around each change (T3 Code's `context: 3`).
const CONTEXT: usize = 3;
/// The most lines a V1 diff with text on both sides may change and still be drawn (T3 Code's
/// `ACP_V1_DIFF_MAX_EDITS`); a diff with an empty side has no bound.
const MAX_EDITS: usize = 1_000;
/// How long the line diff may search before settling for a longer answer.
const DEADLINE: std::time::Duration = std::time::Duration::from_millis(500);

/// The patch the content's diffs make, `None` when there is none to draw or one of them is a `snippet`
/// or `omitted` patch (T3 Code's `acpToolCallDiffUnpreviewable`). A call whose one diff is a `snippet`
/// with old and new text shows them as an edit instead ([`snippet_edit`]).
pub(crate) fn content_diff(content: Option<&Vec<ToolCallContent>>) -> Option<String> {
    let content = content?;
    let marked = |item: &ToolCallContent, key: &str| matches!(item, ToolCallContent::Content(c) if c.meta.as_ref().is_some_and(|meta| meta.get(key).is_some()));
    let diffs: Vec<&ToolCallContent> = content
        .iter()
        .filter(|item| matches!(item, ToolCallContent::Diff(_)) || marked(item, wire::DIFF) || marked(item, wire::UNPREVIEWABLE))
        .collect();
    if let [ToolCallContent::Content(only)] = diffs[..]
        && let Some(edit) = only.meta.as_ref().and_then(|meta| meta.get(wire::SNIPPET_EDIT))
    {
        let text = |key: &str| edit.get(key).and_then(serde_json::Value::as_str).unwrap_or_default();
        return Some(snippet_edit(text("oldText"), text("newText")));
    }
    if content.iter().any(|item| marked(item, wire::UNPREVIEWABLE)) {
        return None;
    }
    let mut patches: Vec<(String, Option<String>)> = Vec::new();
    for item in content {
        match item {
            ToolCallContent::Content(c) if c.meta.as_ref().is_some_and(|meta| meta.get(wire::DIFF).is_some()) => {
                if let ContentBlock::Text(text) = &c.content {
                    patches.push((text.text.clone(), None));
                }
            }
            ToolCallContent::Diff(d) => {
                let path = d.path.to_string_lossy().into_owned();
                let old = d.old_text.as_deref().unwrap_or("");
                let old_name = if d.old_text.is_some() { path.as_str() } else { "/dev/null" };
                let bounded = !old.is_empty() && !d.new_text.is_empty();
                if let Some(patch) = text_patch(old_name, &path, old, &d.new_text, bounded) {
                    patches.push((patch, Some(path)));
                }
            }
            _ => {}
        }
    }
    if patches.is_empty() {
        return None;
    }
    // Diff parsers split at Git headers once one exists, so every section then needs its own.
    let git = patches.iter().any(|(text, _)| text.lines().any(|line| line.starts_with("diff --git ")));
    let quoted = |path: String| serde_json::to_string(&path).unwrap_or(path);
    let sections: Vec<String> = patches
        .into_iter()
        .map(|(text, path)| match path {
            Some(path) if git => format!("diff --git {} {}\n{text}", quoted(format!("a/{path}")), quoted(format!("b/{path}"))),
            _ => text,
        })
        .collect();
    Some(sections.join("\n"))
}

/// A snippet's old and new text as an edit (T3 Code's `acpToolCallSnippetEdit`): every old line removed,
/// every new line added, with no hunk header, since a snippet has no known line. The same lines the
/// clients draw for an edit's `old_string` and `new_string`.
fn snippet_edit(old: &str, new: &str) -> String {
    let lines = |text: &str, sign: char| -> Vec<String> {
        if text.is_empty() {
            vec![]
        } else {
            text.strip_suffix('\n').unwrap_or(text).split('\n').map(|line| format!("{sign}{line}")).collect()
        }
    };
    [lines(old, '-'), lines(new, '+')].concat().join("\n")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Run {
    Same,
    Removed,
    Added,
}

#[derive(Clone, Debug)]
pub(crate) struct Hunk {
    pub(crate) old_start: usize,
    pub(crate) old_lines: usize,
    pub(crate) new_start: usize,
    pub(crate) new_lines: usize,
    pub(crate) lines: Vec<String>,
}

/// `old` to `new` as a unified diff with file headers only, as jsdiff 8 writes it; `None` when nothing
/// changed or, `bounded`, more than [`MAX_EDITS`] lines did.
pub(crate) fn text_patch(old_name: &str, new_name: &str, old: &str, new: &str, bounded: bool) -> Option<String> {
    let hunks = structured_patch(old, new, CONTEXT, bounded.then_some(MAX_EDITS))?;
    if hunks.is_empty() {
        return None;
    }
    Some(format_patch(old_name, new_name, &hunks))
}

/// jsdiff 8's `structuredPatch` hunks of `old` to `new` with `context` lines around each change, their
/// lines without line breaks (with jsdiff's "\\ No newline at end of file" lines); `None` when more lines
/// than `max_edits` changed (jsdiff's `maxEditLength`).
pub(crate) fn structured_patch(old: &str, new: &str, context: usize, max_edits: Option<usize>) -> Option<Vec<Hunk>> {
    let diff = TextDiff::configure().algorithm(Algorithm::Myers).timeout(DEADLINE).diff_lines(old, new);
    let (olds, news) = (diff.old_slices(), diff.new_slices());
    let mut runs: Vec<(Run, &[&str])> = Vec::new();
    let mut edits = 0;
    for op in diff.ops() {
        match *op {
            DiffOp::Equal { old_index, len, .. } => runs.push((Run::Same, &olds[old_index..old_index + len])),
            DiffOp::Delete { old_index, old_len, .. } => {
                edits += old_len;
                runs.push((Run::Removed, &olds[old_index..old_index + old_len]));
            }
            DiffOp::Insert { new_index, new_len, .. } => {
                edits += new_len;
                runs.push((Run::Added, &news[new_index..new_index + new_len]));
            }
            DiffOp::Replace { old_index, old_len, new_index, new_len } => {
                edits += old_len + new_len;
                runs.push((Run::Removed, &olds[old_index..old_index + old_len]));
                runs.push((Run::Added, &news[new_index..new_index + new_len]));
            }
        }
    }
    if max_edits.is_some_and(|max| edits > max) {
        return None;
    }
    let mut hunks = hunks(runs, context);
    for hunk in &mut hunks {
        hunk.lines = std::mem::take(&mut hunk.lines)
            .into_iter()
            .flat_map(|line| match line.strip_suffix('\n') {
                Some(line) => vec![line.to_owned()],
                None => vec![line, "\\ No newline at end of file".to_owned()],
            })
            .collect();
    }
    Some(hunks)
}

/// Hunks as jsdiff 8's `formatPatch(…, FILE_HEADERS_ONLY)` writes them.
pub(crate) fn format_patch(old_name: &str, new_name: &str, hunks: &[Hunk]) -> String {
    let mut out = vec![format!("--- {old_name}"), format!("+++ {new_name}")];
    for hunk in hunks {
        // An empty side's start is one lower than its first line (the unified diff convention).
        let old_start = if hunk.old_lines == 0 { hunk.old_start - 1 } else { hunk.old_start };
        let new_start = if hunk.new_lines == 0 { hunk.new_start - 1 } else { hunk.new_start };
        out.push(format!("@@ -{old_start},{} +{new_start},{} @@", hunk.old_lines, hunk.new_lines));
        out.extend(hunk.lines.iter().cloned());
    }
    out.join("\n") + "\n"
}

/// jsdiff's `structuredPatch` hunks over the runs of a line diff: changes with up to `context` lines
/// around them, joined where the lines between them are no more than twice that.
fn hunks(mut runs: Vec<(Run, &[&str])>, context_size: usize) -> Vec<Hunk> {
    runs.push((Run::Same, &[]));
    let context = |lines: &[&str]| lines.iter().map(|line| format!(" {line}")).collect::<Vec<_>>();
    let mut hunks = Vec::new();
    let (mut old_start, mut new_start, mut old_line, mut new_line) = (0, 0, 1, 1);
    let mut current: Vec<String> = Vec::new();
    for (i, &(run, lines)) in runs.iter().enumerate() {
        if run == Run::Same {
            if old_start != 0 {
                if lines.len() <= context_size * 2 && i + 2 < runs.len() {
                    current.extend(context(lines));
                } else {
                    let size = lines.len().min(context_size);
                    current.extend(context(&lines[..size]));
                    hunks.push(Hunk {
                        old_start,
                        old_lines: old_line - old_start + size,
                        new_start,
                        new_lines: new_line - new_start + size,
                        lines: std::mem::take(&mut current),
                    });
                    (old_start, new_start) = (0, 0);
                }
            }
            old_line += lines.len();
            new_line += lines.len();
            continue;
        }
        if old_start == 0 {
            (old_start, new_start) = (old_line, new_line);
            if let Some(&(_, previous)) = i.checked_sub(1).and_then(|i| runs.get(i)) {
                current = context(&previous[previous.len().saturating_sub(context_size)..]);
                old_start -= current.len();
                new_start -= current.len();
            }
        }
        let sign = if run == Run::Added { '+' } else { '-' };
        current.extend(lines.iter().map(|line| format!("{sign}{line}")));
        if run == Run::Added {
            new_line += lines.len();
        } else {
            old_line += lines.len();
        }
    }
    hunks
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v1(content: serde_json::Value) -> Vec<ToolCallContent> {
        serde_json::from_value(content).unwrap()
    }

    // Each expected patch is what T3 Code's jsdiff 8.0.3 writes for the same input.
    #[test]
    fn a_v1_edit_is_the_patch_t3_code_builds() {
        let old = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n";
        let new = "one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven";
        let content = v1(json!([{ "type": "diff", "path": "/w/a.txt", "oldText": old, "newText": new }]));
        assert_eq!(
            content_diff(Some(&content)).unwrap(),
            "--- /w/a.txt\n+++ /w/a.txt\n@@ -1,5 +1,5 @@\n one\n-two\n+TWO\n three\n four\n five\n\
             @@ -8,3 +8,4 @@\n eight\n nine\n ten\n+eleven\n\\ No newline at end of file\n"
        );
    }

    #[test]
    fn a_new_file_is_added_from_dev_null_and_an_unchanged_one_draws_nothing() {
        let content = v1(json!([{ "type": "diff", "path": "/w/new.txt", "newText": "a\nb\n" }]));
        assert_eq!(content_diff(Some(&content)).unwrap(), "--- /dev/null\n+++ /w/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n");
        let same = v1(json!([{ "type": "diff", "path": "/w/a.txt", "oldText": "a\n", "newText": "a\n" }]));
        assert_eq!(content_diff(Some(&same)), None);
    }

    #[test]
    fn a_v1_rewrite_past_the_edit_bound_draws_nothing_but_a_new_file_has_none() {
        let old: String = (0..600).map(|i| format!("old {i}\n")).collect();
        let new: String = (0..600).map(|i| format!("new {i}\n")).collect();
        let content = v1(json!([{ "type": "diff", "path": "/w/a.txt", "oldText": old, "newText": new }]));
        assert_eq!(content_diff(Some(&content)), None);
        let created = v1(json!([{ "type": "diff", "path": "/w/a.txt", "newText": new }]));
        assert!(content_diff(Some(&created)).unwrap().starts_with("--- /dev/null\n+++ /w/a.txt\n@@ -0,0 +1,600 @@\n"));
    }

    #[test]
    fn one_snippet_or_omitted_patch_leaves_the_whole_call_unpreviewed() {
        let drawn = json!({ "type": "content", "content": { "type": "text", "text": "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n" },
          "_meta": { wire::DIFF: true } });
        let unpreviewable =
            json!({ "type": "content", "content": { "type": "text", "text": "-a\n+b" }, "_meta": { wire::UNPREVIEWABLE: true } });
        assert!(content_diff(Some(&v1(json!([drawn.clone()])))).is_some());
        assert_eq!(content_diff(Some(&v1(json!([drawn, unpreviewable.clone()])))), None);
        let v1_diff = json!({ "type": "diff", "path": "/w/a", "oldText": "a\n", "newText": "b\n" });
        assert_eq!(content_diff(Some(&v1(json!([unpreviewable, v1_diff])))), None);
    }

    #[test]
    fn beside_a_git_patch_each_v1_section_gets_its_own_git_header() {
        let content = v1(json!([
            { "type": "content", "content": { "type": "text", "text": "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n" },
              "_meta": { wire::DIFF: true } },
            { "type": "diff", "path": "/w/a", "oldText": "a\n", "newText": "b\n" },
        ]));
        assert_eq!(
            content_diff(Some(&content)).unwrap(),
            "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n\n\
             diff --git \"a//w/a\" \"b//w/a\"\n--- /w/a\n+++ /w/a\n@@ -1,1 +1,1 @@\n-a\n+b\n"
        );
    }
}
