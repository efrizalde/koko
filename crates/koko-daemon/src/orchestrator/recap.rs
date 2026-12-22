//! Thread recaps: a generated summary of a thread's settled history, cached
//! with the thread so returning to a long thread is cheap.
//!
//! A recap covers history through the last settled turn at generation time.
//! It is regenerated only when the user asks; newer history marks it stale
//! but never regenerates it. Generation runs in the background on the
//! thread's machine through the same model path as title generation
//! (`one_shot_title_path`), so account and borrowed-login rules match. A
//! failed generation keeps the previous recap and records a plain error.
//! The cache lives in store meta, so it survives daemon restarts.

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::methods::{HelperTextFeature, ThreadRecap, ThreadRecapState};
use koko_protocol::{EventSeq, NoticeLevel, StopReason, Thread, ThreadId, TranscriptEntry, TurnId};
use serde::{Deserialize, Serialize};

use super::Orchestrator;

const RECAP_META_PREFIX: &str = "thread_recap:";
/// Transcript characters per summarization call. Long threads summarize in
/// chunks, then the chunk notes are combined (hierarchically if needed).
const RECAP_CHUNK_CHARS: usize = 24_000;
/// One transcript entry's contribution is capped so a single huge message
/// cannot crowd out the rest of the thread.
const RECAP_ENTRY_CHARS: usize = 4_000;
/// The stored recap itself is capped; the prompt asks for concise output.
const RECAP_MAX_CHARS: usize = 24_000;
/// Event kinds that change what a recap describes. Bookkeeping events
/// (usage, provider commands, session binding) never mark a recap stale.
const RECAP_HISTORY_KINDS: &[&str] = &[
    "turn_started",
    "turn_resumed",
    "message_steered",
    "visual_answered",
    "async_questions_answered",
    "workspace_reverted",
    "history_imported",
];

/// The coverage point a generation works from: the last settled turn.
#[derive(Debug, Clone, Copy)]
struct RecapSnapshot {
    through_turn_id: TurnId,
    through_seq: EventSeq,
    turn_count: u32,
}

/// What the store meta cache holds for one thread.
#[derive(Debug, Default, Serialize, Deserialize)]
struct StoredRecap {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recap: Option<StoredRecapBody>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_attempt_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredRecapBody {
    text: String,
    generated_at: DateTime<Utc>,
    through_turn_id: TurnId,
    through_seq: EventSeq,
    turn_count: u32,
}

impl Orchestrator {
    /// The thread's recap state: the cached recap with its staleness computed
    /// against the current history, whether a generation is running, and the
    /// last generation failure.
    pub fn thread_recap_state(&self, thread_id: ThreadId) -> Result<ThreadRecapState> {
        let stored = self.load_stored_recap(thread_id)?;
        let generating = self.inner.recap_generating.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(&thread_id);
        let recap = match stored.recap {
            Some(body) => {
                let stale = self.inner.store.thread_has_event_kind_after(thread_id, body.through_seq, RECAP_HISTORY_KINDS)?;
                Some(ThreadRecap {
                    text: body.text,
                    generated_at: body.generated_at,
                    through_turn_id: body.through_turn_id,
                    through_seq: body.through_seq,
                    turn_count: body.turn_count,
                    stale,
                })
            }
            None => None,
        };
        Ok(ThreadRecapState { recap, generating, error: stored.error })
    }

    /// Start a recap generation for the thread, or report the one already
    /// running. The coverage point is fixed now (the last settled turn), so a
    /// turn that runs during generation marks the result stale instead of
    /// being half-included. Returns the state immediately; clients poll
    /// `thread_recap_state` while `generating` is true.
    pub fn start_thread_recap(&self, thread_id: ThreadId) -> Result<ThreadRecapState> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        {
            let mut generating = self.inner.recap_generating.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if generating.contains(&thread_id) {
                drop(generating);
                return self.thread_recap_state(thread_id);
            }
            generating.insert(thread_id);
        }
        let snapshot = match self.inner.store.latest_settled_turn(thread_id) {
            Ok(Some((through_turn_id, through_seq, turn_count))) => RecapSnapshot { through_turn_id, through_seq, turn_count },
            Ok(None) => {
                self.finish_recap_generation(thread_id, Err(anyhow!("Finish a turn first, then generate a recap.")));
                return self.thread_recap_state(thread_id);
            }
            Err(error) => {
                self.finish_recap_generation(thread_id, Err(error));
                return self.thread_recap_state(thread_id);
            }
        };
        let this = self.clone();
        tokio::spawn(async move {
            let result = this.generate_thread_recap(&thread, snapshot).await;
            this.finish_recap_generation(
                thread_id,
                result.map(|text| StoredRecapBody {
                    text,
                    generated_at: Utc::now(),
                    through_turn_id: snapshot.through_turn_id,
                    through_seq: snapshot.through_seq,
                    turn_count: snapshot.turn_count,
                }),
            );
        });
        self.thread_recap_state(thread_id)
    }

    /// Build the recap text for `snapshot`: project the transcript through the
    /// coverage point, then summarize it through the title model path.
    async fn generate_thread_recap(&self, thread: &Thread, snapshot: RecapSnapshot) -> Result<String> {
        let store = self.inner.store.clone();
        let thread_id = thread.id;
        let through_seq = snapshot.through_seq;
        let entries = tokio::task::spawn_blocking(move || store.project_transcript_through(thread_id, through_seq))
            .await
            .map_err(|error| anyhow!("recap projection stopped: {error}"))??;
        let blocks: Vec<String> = entries.iter().filter_map(recap_block).collect();
        if blocks.is_empty() {
            return Err(anyhow!("This thread has no settled conversation to recap yet."));
        }
        let mut chunks = chunk_blocks(&blocks, RECAP_CHUNK_CHARS);
        // One chunk goes straight to the final recap. Several chunks are
        // noted first, then combined; notes that still overflow are combined
        // again, so a very long thread stays bounded at every level.
        for _ in 0..3 {
            if chunks.len() == 1 {
                break;
            }
            let mut notes = Vec::with_capacity(chunks.len());
            for chunk in &chunks {
                notes.push(
                    self.one_shot_title_path(thread, HelperTextFeature::ThreadRecaps, &recap_notes_prompt(chunk), None, clean_recap_text)
                        .await?,
                );
            }
            chunks = chunk_blocks(&notes, RECAP_CHUNK_CHARS);
        }
        let source = chunks.join("\n\n");
        let text =
            self.one_shot_title_path(thread, HelperTextFeature::ThreadRecaps, &recap_final_prompt(&source), None, clean_recap_text).await?;
        Ok(text.chars().take(RECAP_MAX_CHARS).collect())
    }

    /// Persist a generation's outcome and clear the generating mark. A
    /// failure keeps the previous recap; only the error changes.
    fn finish_recap_generation(&self, thread_id: ThreadId, outcome: Result<StoredRecapBody>) {
        let mut stored = self.load_stored_recap(thread_id).unwrap_or_default();
        stored.last_attempt_at = Some(Utc::now());
        match outcome {
            Ok(body) => {
                stored.recap = Some(body);
                stored.error = None;
            }
            Err(error) => {
                stored.error = Some(recap_error_text(&error));
            }
        }
        if let Err(error) = self.save_stored_recap(thread_id, &stored) {
            tracing::warn!(%thread_id, %error, "could not store the thread recap");
        }
        self.inner.recap_generating.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&thread_id);
    }

    fn load_stored_recap(&self, thread_id: ThreadId) -> Result<StoredRecap> {
        match self.inner.store.meta_get(&format!("{RECAP_META_PREFIX}{thread_id}"))? {
            Some(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()),
            None => Ok(StoredRecap::default()),
        }
    }

    fn save_stored_recap(&self, thread_id: ThreadId, stored: &StoredRecap) -> Result<()> {
        let raw = serde_json::to_string(stored)?;
        self.inner.store.meta_set(&format!("{RECAP_META_PREFIX}{thread_id}"), &raw)
    }
}

/// One transcript entry as recap source text, or `None` for entries a recap
/// does not describe (approvals, browser opens, task rows). Only the
/// transcript is read: tool output bodies and reasoning never enter a recap.
pub(super) fn recap_block(entry: &TranscriptEntry) -> Option<String> {
    match entry {
        TranscriptEntry::User { message, .. } => {
            let text = message.plain_text();
            let text = text.trim();
            (!text.is_empty()).then(|| format!("User: {}", cap_chars(text, RECAP_ENTRY_CHARS)))
        }
        TranscriptEntry::Assistant { text, complete, .. } => {
            let text = text.trim();
            (*complete && !text.is_empty()).then(|| format!("Assistant: {}", cap_chars(text, RECAP_ENTRY_CHARS)))
        }
        TranscriptEntry::ToolCall { call, is_error, complete, .. } => {
            let status = if *is_error {
                "failed"
            } else if *complete {
                "done"
            } else {
                "unfinished"
            };
            Some(format!("Tool ({status}): {}", cap_chars(&koko_drivers::summarize_tool_call(&call.name, &call.input), 200)))
        }
        TranscriptEntry::TurnSummary { stop_reason, error, .. } => Some(match error {
            Some(error) => format!("Turn failed: {}", cap_chars(error.trim(), 400)),
            None => match stop_reason {
                StopReason::Completed => "Turn completed.".to_string(),
                StopReason::Interrupted => "Turn interrupted.".to_string(),
                StopReason::MaxTurns => "Turn stopped at its turn limit.".to_string(),
                StopReason::Error => "Turn ended with an error.".to_string(),
            },
        }),
        TranscriptEntry::Notice { level, text, .. } => {
            let text = text.trim();
            (matches!(level, NoticeLevel::Warning | NoticeLevel::Error) && !text.is_empty())
                .then(|| format!("Notice: {}", cap_chars(text, 400)))
        }
        TranscriptEntry::Reverted { commit, files_restored, .. } => {
            Some(format!("Workspace reverted to {} (files {}).", cap_chars(commit, 64), if *files_restored { "restored" } else { "kept" }))
        }
        TranscriptEntry::Visual { visual, answer, .. } => {
            let mut block = format!("Visual shown: {}", cap_chars(visual.title.trim(), 200));
            if let Some(label) = answer.as_ref().and_then(|answer| answer.label.as_ref()) {
                block.push_str(&format!(" Answered: {}", cap_chars(label.trim(), 200)));
            }
            Some(block)
        }
        _ => None,
    }
}

/// Group blocks into chunks of at most `max_chars` characters. A block larger
/// than the budget is split at character boundaries (blocks are pre-capped,
/// so this only guards the notes-combining levels).
pub(super) fn chunk_blocks(blocks: &[String], max_chars: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    for block in blocks {
        for piece in split_chars(block, max_chars) {
            if !current.is_empty() && current.chars().count() + 2 + piece.chars().count() > max_chars {
                chunks.push(std::mem::take(&mut current));
            }
            if !current.is_empty() {
                current.push_str("\n\n");
            }
            current.push_str(&piece);
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn split_chars(text: &str, max_chars: usize) -> Vec<String> {
    if text.chars().count() <= max_chars {
        return vec![text.to_string()];
    }
    let mut pieces = Vec::new();
    let mut rest = text;
    while rest.chars().count() > max_chars {
        let cut = rest.char_indices().nth(max_chars).map(|(index, _)| index).unwrap_or(rest.len());
        pieces.push(rest[..cut].to_string());
        rest = &rest[cut..];
    }
    if !rest.is_empty() {
        pieces.push(rest.to_string());
    }
    pieces
}

pub(super) fn cap_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut capped: String = text.chars().take(max_chars).collect();
        capped.push('…');
        capped
    }
}

fn clean_recap_text(text: &str) -> Option<String> {
    let text = text.trim().trim_matches('`').trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn recap_notes_prompt(excerpt: &str) -> String {
    format!(
        "Extract the facts needed for a recap of a coding session from the transcript excerpt below. \
List only facts stated here: the objective, decisions made, the current state of the work, and open items or blockers. \
Be compact, and keep file names, commands, and outcomes. Do not invent anything.\n\nExcerpt:\n{excerpt}"
    )
}

fn recap_final_prompt(source: &str) -> String {
    format!(
        "Write a recap of the coding session below so someone returning to the thread can re-orient quickly.\n\n\
Rules:\n\
- Use only facts stated in the source. Never invent files, decisions, results, or plans.\n\
- If a section has nothing to report, write \"Nothing recorded yet.\"\n\
- Be concise and specific. Name files, commands, and outcomes when the source states them.\n\
- Reply with Markdown only, using exactly these sections:\n\n\
## Objective\n\
## Decisions\n\
## Current state\n\
## Open items\n\n\
Source:\n{source}"
    )
}

/// The plain-language form of a generation failure, shown in the recap panel.
fn recap_error_text(error: &anyhow::Error) -> String {
    let message = error.to_string();
    if message.contains("no provider can generate text") {
        return "No provider could generate a recap right now. Check that an agent provider is signed in, then try again.".to_string();
    }
    if message.starts_with("Finish a turn first") || message.starts_with("This thread has no settled") {
        return message;
    }
    let first_line = message.lines().next().unwrap_or("").trim();
    format!("Recap generation failed: {}", cap_chars(first_line, 240))
}
