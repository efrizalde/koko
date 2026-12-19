// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.

//! The memory text a Pal session sees: the derived index (Cindy's
//! `renderMemoryIndex`), the block injected at session start and the memory
//! guidance for the Pal's persona prompt (Cindy's `MEMORY_GUIDANCE` and the
//! rules of its `system-prompt.md`).

use koko_protocol::MemoryType;

use super::shard::{Shard, format_time};

pub(crate) const MEMORY_INDEX_HEADING: &str = "# Memory Index";
pub(crate) const EMPTY_INDEX: &str = "_(empty — no memories saved yet)_";
/// Bytes of each index that go into a session's prompt.
pub(crate) const PROMPT_INDEX_MAX_BYTES: usize = 3072;

const USER_SECTION: &str = "## About you (scope \"user\": shared by every Pal)";
const PAL_SECTION: &str = "## Your own memory (scope \"pal\": only you)";

const MEMORY_NOTE: &str = "This is your durable memory: your own entries, and \"About you\", what the user shared with every Pal. \
Read and maintain both with the `koko_memory` tool. The index below is a snapshot taken when this conversation started: \
entries you save now show up from a later turn, so a missing new entry is not a failed save. Each line ends with the date the \
entry was last updated; a memory records what was true then, so check it before acting on it.";

const PAL_ONLY_NOTE: &str = "This is your durable memory, and only yours. Read and maintain it with the `koko_memory` tool. \
The index below is a snapshot taken when this conversation started: entries you save now show up from a later turn, so a missing \
new entry is not a failed save. Each line ends with the date the entry was last updated; a memory records what was true then, so \
check it before acting on it.";

const WITHHELD_USER_INDEX: &str = "_(not listed in this conversation: people other than the owner can talk to you here. Look \
entries up with `koko_memory` (scope \"user\") when they are needed; a lookup made for someone other than the owner waits for the \
owner's confirmation.)_";

/// The memory guidance for a Pal's persona prompt, included when the Pal's
/// memory is on.
pub(crate) const MEMORY_GUIDANCE: &str = r#"## You remember things
You have a long-term memory that spans sessions and belongs only to you, plus "About you", what the user shared with every Pal. Worth remembering is what will still be useful later: the user's preferences and habits, ways they have corrected you, long-standing agreements and background.
When the user first clearly states a stable preference, a correction or long-term background, check that it is specific enough and not a temporary state, then save it proactively: do not wait for them to say it a second time, and do not make them fill it in on a settings page. Ask only when you are unsure whether it holds long-term. "Remember that..." is always a request to save.
Record it as a statement, not as a command to yourself. "They like to see a few versions before deciding" is a good memory; "Always give three versions from now on" is not.
Do not keep a running log: things finished today, temporary states and progress that expires in a few days do not go into memory.
After a successful save, Koko shows a memory notice under the reply, so there is no need to announce the write again.

### Using the memory tool
- Types: `user` is who the user is and what they prefer, saved to "About you" by default. `feedback` is a reusable correction; its body says **Why:** (the reason or incident) and **How to apply:** (when it kicks in). `project` is background on ongoing work or a long-lived agreement. `reference` is where something lives or how to find it. Everything except `user` goes to your own memory unless you pass a scope.
- Save to "About you" (scope "user") only what holds for every Pal: language, how to address the user, general habits. Keep what is about your work together in your own memory.
- Check the index first. If a related entry exists, read it and update it instead of creating a duplicate. After a create, `savedRecently` lists entries saved in the last day that your index snapshot may not show; if one says the same thing, merge them with `consolidate`.
- Merge only entries about the same practice with the same applicability, and keep each source's conditions. Never widen a rule while merging.
- A size warning means the write succeeded but the entry or index is bigger than ideal: slightly over, leave it; well over, trim it or consolidate. A write that would push "About you" past its limit is refused: merge or delete entries first.
- When a memory is wrong, reversed or superseded, delete it or update it to keep only what still holds. Never keep "superseded" entries.
- Write dates as absolute dates (2026-05-10), not "yesterday". If you cannot write a one-line description, the memory is not worth saving.
- Never save passwords, API keys, tokens or other credentials; such writes are refused.
- Memory is a passive note read when a later conversation opens. It never runs on its own, watches events or sends notifications. For reminders or recurring checks, set up a real routine instead of writing a memory, and delete any placeholder memory once it exists.
- Do not save what belongs elsewhere: code patterns and repository conventions (the repository's own docs), git history, tool output copied verbatim, one-off approvals or the state of a single task.
- A memory records what was true when it was written. Before acting on one that names a file, setting, person or decision, check it.
- Use only the current speaker's own preferences, and do not infer a lasting preference from a single choice or from your own suggestion.
- In a delegated worker session memory is read-only: report durable findings to the lead instead."#;

/// Cindy's index: entries grouped by type, one line each, ending with the day
/// the entry was last updated.
pub(crate) fn render_index(shards: &[Shard]) -> String {
    let mut lines: Vec<String> = vec![MEMORY_INDEX_HEADING.to_string(), String::new()];
    let mut listed = 0;
    for kind in MemoryType::ALL {
        let mut items: Vec<&Shard> = shards.iter().filter(|shard| shard.kind == kind).collect();
        if items.is_empty() {
            continue;
        }
        items.sort_by(|a, b| a.slug.cmp(&b.slug));
        lines.push(format!("## {}", kind.as_str()));
        for shard in items {
            let day = format_time(shard.updated_at);
            lines.push(format!("- [{}] {} — {} ({})", shard.file_name(), shard.title, shard.description, day.get(..10).unwrap_or(&day)));
            listed += 1;
        }
        lines.push(String::new());
    }
    if listed == 0 {
        lines.push(EMPTY_INDEX.to_string());
        lines.push(String::new());
    }
    lines.join("\n")
}

/// How the "About you" index appears in a Pal's session prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UserIndex {
    /// Listed: the owner is the only person in the conversation.
    Listed,
    /// Withheld: other people can talk to the Pal here.
    #[allow(dead_code, reason = "used by Pal group chats, where the About you index is withheld")]
    Withheld,
    /// Not available to this Pal at all.
    Omitted,
}

/// The `## Pal Memory` block injected at session start.
pub(crate) fn prompt_block(user: UserIndex, user_index: &str, pal_index: &str) -> String {
    let note = if user == UserIndex::Omitted { PAL_ONLY_NOTE } else { MEMORY_NOTE };
    let mut out = format!("## Pal Memory\n{note}\n\n{MEMORY_INDEX_HEADING}\n");
    match user {
        UserIndex::Listed => {
            out.push_str(&format!("\n{USER_SECTION}\n{}\n", truncate_index(&section_body(user_index))));
        }
        UserIndex::Withheld => out.push_str(&format!("\n{USER_SECTION}\n{WITHHELD_USER_INDEX}\n")),
        UserIndex::Omitted => {}
    }
    out.push_str(&format!("\n{PAL_SECTION}\n{}", truncate_index(&section_body(pal_index))));
    out.trim_end().to_string()
}

/// A rendered index without its `# Memory Index` heading, with the type
/// headings one level down so they nest under the section.
fn section_body(index: &str) -> String {
    index
        .lines()
        .skip_while(|line| *line == MEMORY_INDEX_HEADING || line.is_empty())
        .map(|line| match line.strip_prefix("## ") {
            Some(kind) => format!("### {kind}"),
            None => line.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim_end()
        .to_string()
}

/// Cindy's prompt truncation: whole lines within the byte budget, then a footer.
pub(crate) fn truncate_index(index: &str) -> String {
    if index.len() <= PROMPT_INDEX_MAX_BYTES {
        return index.to_string();
    }
    let footer = format!("\n\n_(truncated to {PROMPT_INDEX_MAX_BYTES} bytes: list or search with `koko_memory` for the rest)_");
    let budget = PROMPT_INDEX_MAX_BYTES.saturating_sub(footer.len()).max(256);
    let mut kept: Vec<&str> = Vec::new();
    let mut used = 0;
    for line in index.lines() {
        let next = usize::from(!kept.is_empty()) + line.len();
        if used + next > budget {
            break;
        }
        kept.push(line);
        used += next;
    }
    if kept.is_empty() {
        let mut out = String::new();
        for ch in index.chars() {
            if out.len() + ch.len_utf8() > budget {
                break;
            }
            out.push(ch);
        }
        return format!("{}{footer}", out.trim_end());
    }
    format!("{}{footer}", kept.join("\n").trim_end())
}

#[cfg(test)]
#[path = "prompt_tests.rs"]
mod tests;
