//! Side questions (`/btw`, `threads.aside`): a question about a thread that a
//! helper model answers from the thread's transcript while the agent keeps
//! working.
//!
//! The answer reads everything the thread has recorded so far, including the
//! running turn's partial reply and its tool calls, so "what is it doing right
//! now?" has an answer mid-turn. It never reaches the agent: nothing is written
//! to the thread's log, transcript or provider session, and the agent's turn
//! is neither interrupted nor steered. Generation goes through the same model
//! path as titles and recaps (`one_shot_title_path`), which runs one turn with
//! no tools, so a side question cannot change files or run commands.

use std::time::Duration;

use anyhow::{Result, anyhow};
use koko_protocol::methods::{HelperTextFeature, ThreadAsideAnswer};
use koko_protocol::{EventOrigin, ThreadId, ThreadStatus, TranscriptEntry};

use super::Orchestrator;
use super::recap::{cap_chars, recap_block};

/// Transcript characters a side question reads. The newest history wins:
/// older blocks are dropped first, except the thread's opening request.
const ASIDE_CONTEXT_CHARS: usize = 24_000;
/// The question itself is capped so a pasted log cannot crowd out the context.
const ASIDE_QUESTION_CHARS: usize = 4_000;
/// The whole helper chain shares this budget; the client waits on the answer.
const ASIDE_BUDGET: Duration = Duration::from_secs(90);
/// What stands in for the blocks that did not fit.
const OMITTED: &str = "[Earlier conversation omitted.]";

impl Orchestrator {
    /// Answer `question` about the thread from its transcript as it stands now.
    pub async fn thread_aside(&self, thread_id: ThreadId, question: &str) -> Result<ThreadAsideAnswer> {
        let question = question.trim();
        if question.is_empty() {
            return Err(anyhow!("Type a question after /btw."));
        }
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let running = matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
        let through_seq = thread.last_seq;
        let store = self.inner.store.clone();
        let entries = tokio::task::spawn_blocking(move || store.project_transcript_through(thread_id, through_seq))
            .await
            .map_err(|error| anyhow!("side question projection stopped: {error}"))??;
        let blocks: Vec<String> = entries.iter().filter_map(aside_block).collect();
        if blocks.is_empty() {
            return Err(anyhow!("This thread has nothing to answer from yet. Send a message first."));
        }
        let prompt = aside_prompt(&aside_context(&blocks, ASIDE_CONTEXT_CHARS), question, running);
        let answer = self
            .one_shot_title_path(&thread, HelperTextFeature::ThreadAsides, &prompt, Some(ASIDE_BUDGET), clean_aside_text)
            .await
            .map_err(|error| anyhow!(aside_error_text(&error)))?;
        Ok(ThreadAsideAnswer { answer, through_seq, running })
    }
}

/// One transcript entry as side-question context. The agent's own reply
/// counts while it is still being written (a recap only reads finished
/// replies); a helper agent's text stays in that helper's thread.
fn aside_block(entry: &TranscriptEntry) -> Option<String> {
    match entry {
        TranscriptEntry::Assistant { origin, .. } if *origin != EventOrigin::Root => None,
        TranscriptEntry::Assistant { text, complete: false, .. } => {
            let text = text.trim();
            (!text.is_empty()).then(|| format!("Assistant (still writing): {}", cap_chars(text, 4_000)))
        }
        other => recap_block(other),
    }
}

/// The context a side question reads: the newest blocks that fit in
/// `max_chars`, oldest first. When older blocks are dropped, the opening
/// request stays (it says what the session is for) and a marker shows the gap.
fn aside_context(blocks: &[String], max_chars: usize) -> String {
    let separator = 2;
    let mut used = 0;
    let mut start = blocks.len();
    while start > 0 {
        let size = blocks[start - 1].chars().count() + separator;
        if used + size > max_chars && start < blocks.len() {
            break;
        }
        used += size;
        start -= 1;
    }
    if start == 0 {
        return blocks.join("\n\n");
    }
    let mut kept: Vec<&str> = Vec::with_capacity(blocks.len() - start + 2);
    let opening = blocks.iter().position(|block| block.starts_with("User: "));
    if let Some(opening) = opening.filter(|&index| index < start) {
        let budget = ASIDE_CONTEXT_CHARS / 8;
        if blocks[opening].chars().count() <= budget {
            kept.push(&blocks[opening]);
        }
    }
    kept.push(OMITTED);
    kept.extend(blocks[start..].iter().map(String::as_str));
    kept.join("\n\n")
}

fn aside_prompt(context: &str, question: &str, running: bool) -> String {
    let state = if running {
        "The agent is still working on its current turn. Its latest output is at the end of the transcript and may be unfinished."
    } else {
        "The agent is idle: its last turn has ended."
    };
    format!(
        "You are answering a quick side question about a coding session between a person and a coding agent. {state}\n\n\
Rules:\n\
- Answer only from the transcript below. You cannot run tools, read files, or message the agent.\n\
- If the transcript does not show the answer, say so plainly and suggest asking the agent directly.\n\
- Never invent files, commands, results, or plans.\n\
- Be brief: a few sentences or a short list. Reply with Markdown only, with no preface.\n\n\
Transcript (oldest first):\n{context}\n\n\
Side question:\n{}",
        cap_chars(question, ASIDE_QUESTION_CHARS)
    )
}

fn clean_aside_text(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// The plain-language form of a failure, shown on the side question's card.
fn aside_error_text(error: &anyhow::Error) -> String {
    let message = error.to_string();
    if message.contains("no provider can generate text") || message.contains("could not be generated") {
        return "No helper model could answer right now. Check that an agent provider is signed in, then ask again.".to_string();
    }
    let first_line = message.lines().next().unwrap_or("").trim();
    format!("The side question failed: {}", cap_chars(first_line, 240))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blocks(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn short_history_is_read_whole_in_order() {
        let history = blocks(&["User: fix the login", "Tool (done): Read src/login.rs", "Assistant (still writing): Found it"]);
        assert_eq!(aside_context(&history, 1_000), history.join("\n\n"));
    }

    #[test]
    fn long_history_keeps_the_opening_request_and_the_newest_blocks() {
        let filler = "x".repeat(400);
        let mut history = vec!["User: migrate the store".to_string()];
        history.extend((0..20).map(|index| format!("Tool (done): step {index} {filler}")));
        history.push("Assistant (still writing): Now on step 20".to_string());
        let context = aside_context(&history, 2_000);
        assert!(context.starts_with("User: migrate the store\n\n[Earlier conversation omitted.]"), "{context}");
        assert!(context.ends_with("Assistant (still writing): Now on step 20"));
        assert!(!context.contains("step 0 "), "the oldest steps are dropped first");
    }

    #[test]
    fn a_single_oversized_block_is_still_read() {
        let history = blocks(&["User: hi", &"y".repeat(5_000)]);
        let context = aside_context(&history, 1_000);
        assert!(context.ends_with(&"y".repeat(5_000)));
    }

    #[test]
    fn the_prompt_says_whether_the_agent_is_still_working() {
        let running = aside_prompt("User: hi", "what is it doing?", true);
        assert!(running.contains("still working"));
        assert!(running.ends_with("Side question:\nwhat is it doing?"));
        assert!(aside_prompt("User: hi", "done?", false).contains("idle"));
    }

    #[test]
    fn helper_chain_failures_read_as_a_sign_in_hint() {
        let error = anyhow!("side questions could not be generated: Claude Code is disabled in Settings");
        assert!(aside_error_text(&error).starts_with("No helper model could answer right now."));
        assert_eq!(aside_error_text(&anyhow!("boom\ntrace")), "The side question failed: boom");
    }
}
