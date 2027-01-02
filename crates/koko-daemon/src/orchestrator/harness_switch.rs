//! Armed harness switches on ordinary threads (#218).
//!
//! Picking another harness in the composer stores the thread's next-message
//! target (the armed switch) and changes nothing else. The send that follows
//! executes the switch: before admission, the current harness writes a
//! handoff summary in a Koko-internal turn when it can, and Koko derives one
//! from the transcript when it cannot (signed out, unavailable, or the turn
//! failed). The summary and the facts Koko carries are stored under a
//! generation (both harnesses and the sequence they cover); `admit_target`
//! consumes them only when the switch it executes is that generation, so a
//! superseded switch never reports another switch's summary. The record in
//! the transcript (`SessionTransitioned`) carries the same summary the
//! receiving harness reads in front of the portable history: visible, never
//! hidden prompt text. Coordinator threads keep their rotation handoff.

use std::collections::HashSet;

use anyhow::Result;
use koko_protocol::*;
use serde::{Deserialize, Serialize};

use super::{Orchestrator, rotation};

/// What the old session is asked to write before an ordinary thread switches.
const SWITCH_HANDOFF_PROMPT: &str = "[Koko] This thread is switching to another harness with the user's next message. \
Write a handoff summary for the receiving harness. Do not call tools. Use exactly these headings, in this order, \
and write \"None\" under a heading with nothing to say.\n\n\
## Goal\n## Progress so far\n## Decisions and why\n## Files and commands that matter\n## Open questions\n## Next steps\n\n\
Name files as `path` and commits as `abc1234`. Do not restate facts Koko tracks: files changed, open tasks, \
pull requests and the permission mode are carried separately. Keep it under 800 words.";

/// Longest summary kept, whichever way it was written.
const SUMMARY_MAX_BYTES: usize = 16 * 1024;
/// Budget for a transcript-derived summary: recent progress first.
const DERIVED_MAX_BYTES: usize = 6 * 1024;
/// One activity outcome in the portable history is capped here; the full
/// output stays in the transcript the receiving harness can read.
const ACTIVITY_MAX_BYTES: usize = 1024;
/// Most changed files named in the carried facts.
const FACT_FILES: usize = 20;

/// A prepared switch handoff, stored between the send that prepared it and
/// the admission that executes the switch.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct SwitchHandoff {
    /// The harness the thread was on when the summary was written.
    pub from: ProviderInstance,
    /// The armed target the summary was written for.
    pub to: SessionTarget,
    /// The last sequence the summary covers.
    pub through: EventSeq,
    pub summary: String,
    pub source: HandoffSource,
    /// Why the previous harness did not write it, when Koko derived it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    pub facts: String,
}

fn prepared_key(thread_id: ThreadId) -> String {
    format!("switch_handoff:{thread_id}")
}

/// The summary and facts the receiving session reads, cleared once its first
/// message is delivered (like the portable range beside it).
fn context_key(thread_id: ThreadId) -> String {
    format!("switch_context:{thread_id}")
}

impl Orchestrator {
    /// Whether `thread` has a conversation to hand off. An empty thread
    /// switches in place with no record (`set_thread_target`).
    pub(super) fn thread_has_conversation(&self, thread_id: ThreadId) -> Result<bool> {
        Ok(self.inner.store.events_for_thread(thread_id)?.iter().any(|event| {
            matches!(
                event.payload,
                EventPayload::TurnStarted { .. } | EventPayload::SessionImported { .. } | EventPayload::HistoryImported { .. }
            )
        }))
    }

    /// The send executing an armed harness switch first collects its handoff.
    /// Called under the thread's admission gate, before the command gate, so
    /// the armed target cannot change underneath it; the stored generation is
    /// re-checked when admission consumes it. A target that no longer
    /// validates refuses the send here, before anything switches, with the
    /// plain error. Anything else that goes wrong degrades to a
    /// transcript-derived summary: the switch still proceeds.
    pub(super) async fn prepare_harness_switch(&self, thread: &Thread, target: &SessionTarget, mode: Option<PermissionMode>) -> Result<()> {
        if thread.coordinator_project_id.is_some()
            || !super::accounts::different_harness(&target.provider, &thread.provider)
            || !matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed)
            || self.is_rotating(thread.id)
            || !self.thread_has_conversation(thread.id)?
        {
            return Ok(());
        }
        // Permission mode, model and effort for the new harness are validated
        // before the switch executes, not discovered by its first turn.
        self.validate_provider_selection(thread.project_id, &target.provider, target.model.as_deref(), target.effort.as_deref()).await?;
        self.ensure_account_signed_in(&target.provider)?;
        let mode = mode.or(self.pending_permission_for(thread, &target.provider)?).unwrap_or(thread.permission_mode);
        let mut receiving = thread.clone();
        receiving.provider = target.provider.clone();
        receiving.provider_session_id = self.compatible_native_session(thread, &target.provider)?;
        self.validate_permission_recorded(thread, &receiving, mode)?;

        // A Pal's old model may be one the person never chose: it does not run again just to hand over.
        let written = if self.pal_target(thread.id).is_some() {
            Err("Koko did not run the old model again.".to_owned())
        } else {
            self.write_switch_handoff(thread).await
        };
        let (summary, source, why) = match written {
            Ok(summary) => (summary, HandoffSource::PreviousHarness, None),
            Err(why) => (self.transcript_summary(thread)?, HandoffSource::Transcript, Some(why)),
        };
        let facts = self.switch_facts(thread, target, mode)?;
        let prepared =
            SwitchHandoff { from: thread.provider.clone(), to: target.clone(), through: thread.last_seq, summary, source, why, facts };
        self.inner.store.meta_set(&prepared_key(thread.id), &serde_json::to_string(&prepared)?)?;
        Ok(())
    }

    /// The current harness's own summary, or why it could not write one.
    async fn write_switch_handoff(&self, thread: &Thread) -> std::result::Result<String, String> {
        if let Err(error) = self.ensure_account_signed_in(&thread.provider) {
            return Err(format!("The previous harness is signed out ({error})."));
        }
        let live = match self.inner.sessions.lock().await.get(&thread.id).cloned().filter(|live| !live.is_released()) {
            Some(live) => live,
            None => {
                if thread.provider_session_id.is_none() {
                    return Err("The previous session had no conversation to hand off.".into());
                }
                match self.ensure_session(thread).await {
                    Ok((live, _)) => live,
                    Err(error) => return Err(format!("The previous session could not be resumed: {error}")),
                }
            }
        };
        if live.turn.lock().await.is_some() {
            return Err("The previous session was busy.".into());
        }
        let text = Box::pin(self.internal_turn(&live, thread.provider.kind, SWITCH_HANDOFF_PROMPT)).await?;
        let mut summary = text.trim().to_owned();
        if summary.is_empty() {
            return Err("The previous harness wrote an empty handoff.".into());
        }
        if summary.len() > SUMMARY_MAX_BYTES {
            super::truncate_utf8(&mut summary, SUMMARY_MAX_BYTES);
            summary.push('…');
        }
        Ok(summary)
    }

    /// A summary Koko derives from the transcript when the previous harness
    /// cannot write one. Recent progress first, repeated instructions (a
    /// schedule's same words every run) said once, activity outcomes included.
    fn transcript_summary(&self, thread: &Thread) -> Result<String> {
        let events = self.inner.store.events_for_thread(thread.id)?;
        let entries = koko_store::project_transcript(&super::antigravity_rules::events_without_reverted(&events, thread.last_seq));
        Ok(derived_summary(&entries))
    }

    /// The facts Koko carries with the summary: where the thread lands, the
    /// files its tool calls touched, its open tasks and pull requests.
    fn switch_facts(&self, thread: &Thread, target: &SessionTarget, mode: PermissionMode) -> Result<String> {
        let events = self.inner.store.events_for_thread(thread.id)?;
        let entries = koko_store::project_transcript(&events);
        let mut carried = RotationCarried::default();
        let mut facts = format!(
            "- Harness: {} → {}{}\n- Permission mode: {}\n",
            self.session_provider_name(&thread.provider).unwrap_or_else(|| thread.provider.kind.display_name().to_owned()),
            self.session_provider_name(&target.provider).unwrap_or_else(|| target.provider.kind.display_name().to_owned()),
            target.model.as_deref().map(|model| format!(" ({model})")).unwrap_or_default(),
            permission_name(mode),
        );
        let files = changed_files(&entries);
        if files.is_empty() {
            facts.push_str("- Files changed: none Koko can see in this thread's tool calls.\n");
        } else {
            facts.push_str("- Files changed (most recent first):\n");
            for file in files.iter().take(FACT_FILES) {
                facts.push_str(&format!("  - `{file}`\n"));
            }
            if files.len() > FACT_FILES {
                facts.push_str(&format!("  - …and {} more in the transcript.\n", files.len() - FACT_FILES));
            }
        }
        facts.push_str(&self.task_facts(thread, &mut carried)?);
        facts.push_str(&rotation::pull_request_facts(&events, &mut carried));
        Ok(facts)
    }

    /// The prepared handoff for the switch admission is executing, when it is
    /// that switch's generation. Consuming it also arms the context the
    /// receiving session reads; a superseded preparation is dropped, never
    /// reported as this switch's summary.
    pub(super) fn take_switch_handoff(&self, thread: &Thread, target: &SessionTarget) -> Result<Option<SwitchHandoff>> {
        let Some(saved) = self.inner.store.meta_get(&prepared_key(thread.id))?.filter(|saved| !saved.is_empty()) else {
            return Ok(None);
        };
        self.inner.store.meta_set(&prepared_key(thread.id), "")?;
        let prepared: SwitchHandoff = serde_json::from_str(&saved)?;
        if prepared.from != thread.provider || prepared.to != *target || prepared.through > thread.last_seq {
            tracing::info!(thread_id = %thread.id, "dropping a superseded harness-switch handoff");
            return Ok(None);
        }
        self.inner.store.meta_set(&context_key(thread.id), &serde_json::to_string(&prepared)?)?;
        Ok(Some(prepared))
    }

    /// The switch summary and facts in front of the receiving session's first
    /// message, when a switch just executed. The portable history follows it:
    /// the summary is an addition, never a replacement.
    pub(super) fn switch_context(&self, thread_id: ThreadId) -> Result<Option<String>> {
        let Some(saved) = self.inner.store.meta_get(&context_key(thread_id))?.filter(|saved| !saved.is_empty()) else {
            return Ok(None);
        };
        let prepared: SwitchHandoff = serde_json::from_str(&saved)?;
        let from_name = self.session_provider_name(&prepared.from).unwrap_or_else(|| prepared.from.kind.display_name().to_owned());
        let to_name =
            self.session_provider_name(&prepared.to.provider).unwrap_or_else(|| prepared.to.provider.kind.display_name().to_owned());
        let source = match prepared.source {
            HandoffSource::PreviousHarness => format!("written by {from_name}"),
            HandoffSource::Transcript => {
                format!("derived by Koko from the transcript{}", prepared.why.as_deref().map(|why| format!(" ({why})")).unwrap_or_default())
            }
        };
        Ok(Some(format!(
            "[Koko] This thread switched harness from {from_name} to {to_name}. Handoff summary ({source}):\n\n{}\n\n## Facts (from Koko, not summarized)\n{}",
            prepared.summary, prepared.facts,
        )))
    }

    /// The receiving session read the switch context: clear it with the
    /// portable range it rode in front of.
    pub(super) fn switch_context_delivered(&self, thread_id: ThreadId) -> Result<()> {
        self.inner.store.meta_set(&context_key(thread_id), "")
    }
}

/// The permission mode in the words the pickers use.
fn permission_name(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Supervised => "Ask before acting",
        PermissionMode::AcceptEdits => "Allow edits",
        PermissionMode::Auto => "Automatic",
        PermissionMode::FullAccess => "Full access",
    }
}

/// Files the thread's tool calls named as their target, most recent first.
fn changed_files(entries: &[TranscriptEntry]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    for entry in entries.iter().rev() {
        let TranscriptEntry::ToolCall { call, origin: EventOrigin::Root, .. } = entry else { continue };
        if !is_edit_tool(&call.name) {
            continue;
        }
        for path in input_paths(&call.input) {
            if seen.insert(path.clone()) {
                files.push(path);
            }
        }
    }
    files
}

/// Whether a tool call writes files, by the names harnesses give their editors.
fn is_edit_tool(name: &str) -> bool {
    let name = name.rsplit(['.', ':']).next().unwrap_or(name).to_ascii_lowercase();
    ["edit", "write", "patch", "create_file", "apply_patch", "str_replace", "notebookedit"]
        .iter()
        .any(|editor| name == *editor || name.ends_with(&format!("_{editor}")) || name.ends_with(&format!("-{editor}")))
}

/// Path-like values in a tool input, under the keys editors use.
fn input_paths(input: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    collect_paths(input, &mut paths, 0);
    paths
}

fn collect_paths(value: &serde_json::Value, paths: &mut Vec<String>, depth: usize) {
    if depth > 4 {
        return;
    }
    match value {
        serde_json::Value::Object(object) => {
            for (key, value) in object {
                if matches!(key.as_str(), "path" | "file_path" | "filePath" | "filename" | "file")
                    && let Some(path) = value.as_str().filter(|path| !path.is_empty() && path.len() <= 512)
                {
                    paths.push(path.to_owned());
                } else {
                    collect_paths(value, paths, depth + 1);
                }
            }
        }
        serde_json::Value::Array(items) => items.iter().for_each(|item| collect_paths(item, paths, depth + 1)),
        _ => {}
    }
}

/// One settled tool call as portable history: what ran, whether it failed,
/// and the head of what it said. `None` for a call with nothing to carry.
pub(super) fn activity_outcome(entry: &TranscriptEntry) -> Option<(EventSeq, TurnId, String)> {
    let TranscriptEntry::ToolCall { turn_id, seq, origin: EventOrigin::Root, call, output, is_error, complete, .. } = entry else {
        return None;
    };
    if !complete {
        return None;
    }
    let detail = tool_detail(call);
    let mut text = format!("{} {}{}", call.name, detail, if *is_error { " (failed)" } else { "" });
    if let Some(output) = output.as_ref().and_then(output_text).filter(|output| !output.trim().is_empty()) {
        let mut output = output.trim().to_owned();
        if output.len() > ACTIVITY_MAX_BYTES {
            super::truncate_utf8(&mut output, ACTIVITY_MAX_BYTES);
            output.push('…');
        }
        text.push_str(&format!("\n{output}"));
    }
    Some((*seq, *turn_id, text))
}

/// The one thing about a call worth naming beside it: its command or its file.
fn tool_detail(call: &ToolCall) -> String {
    let input = &call.input;
    for key in ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url"] {
        if let Some(value) = input.get(key).and_then(serde_json::Value::as_str).filter(|value| !value.trim().is_empty()) {
            let mut value = value.trim().replace('\n', " ");
            if value.len() > 200 {
                super::truncate_utf8(&mut value, 200);
                value.push('…');
            }
            return format!("`{value}`");
        }
    }
    String::new()
}

/// A tool result as text, whichever way the harness wrapped it.
fn output_text(output: &serde_json::Value) -> Option<String> {
    match output {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(items) => {
            let parts: Vec<String> = items.iter().filter_map(output_text).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        serde_json::Value::Object(object) => {
            for key in ["output", "text", "content", "stdout", "result", "message"] {
                if let Some(text) = object.get(key).and_then(output_text).filter(|text| !text.trim().is_empty()) {
                    return Some(text);
                }
            }
            None
        }
        _ => None,
    }
}

/// The transcript-derived summary: the goal as first asked, then recent
/// progress (asks, conclusions, activity outcomes) inside one budget.
/// Repeated instructions are said once; older progress gives way first.
fn derived_summary(entries: &[TranscriptEntry]) -> String {
    let mut items: Vec<(EventSeq, &'static str, String)> = Vec::new();
    let mut seen_asks = HashSet::new();
    for entry in entries {
        match entry {
            TranscriptEntry::User { seq, message, .. } => {
                let text = message.plain_text();
                let text = text.trim();
                // A schedule's same words every run are one instruction.
                if !text.is_empty() && seen_asks.insert(text.to_owned()) {
                    items.push((*seq, "Asked", text.to_owned()));
                }
            }
            TranscriptEntry::Assistant { seq, origin: EventOrigin::Root, text, .. } if !text.trim().is_empty() => {
                items.push((*seq, "Assistant", text.trim().to_owned()));
            }
            _ => {
                if let Some((seq, _, text)) = activity_outcome(entry) {
                    items.push((seq, "Activity", text));
                }
            }
        }
    }
    if items.is_empty() {
        return "No conversation to summarize yet.".into();
    }
    // The first ask is the goal and stays; the rest fills from the end.
    let mut selected = vec![false; items.len()];
    let mut budget = DERIVED_MAX_BYTES;
    let first = format!("[{}] {}\n", items[0].1, items[0].2);
    if first.len() <= budget {
        selected[0] = true;
        budget -= first.len();
    }
    for index in (0..items.len()).rev() {
        if selected[index] {
            continue;
        }
        let cost = items[index].1.len() + items[index].2.len() + 4;
        if cost <= budget {
            selected[index] = true;
            budget -= cost;
        }
    }
    let mut summary = String::from(
        "Derived from the transcript by Koko (recent progress first in the budget; the full transcript follows separately).\n\n",
    );
    let mut omitted = false;
    for (index, (_, role, text)) in items.iter().enumerate() {
        if selected[index] {
            summary.push_str(&format!("[{role}] {text}\n\n"));
        } else {
            omitted = true;
        }
    }
    if omitted {
        summary.push_str("Older progress was omitted for the summary budget; it is in the portable history and the transcript.\n");
    }
    summary.trim_end().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn user(seq: EventSeq, text: &str) -> TranscriptEntry {
        TranscriptEntry::User {
            id: Uuid::now_v7(),
            turn_id: Uuid::now_v7(),
            seq,
            message: UserMessage::text(text),
            at: chrono::Utc::now(),
            interaction_mode: Default::default(),
            pal_mentions: Vec::new(),
        }
    }

    fn tool(seq: EventSeq, name: &str, input: serde_json::Value, output: Option<serde_json::Value>, is_error: bool) -> TranscriptEntry {
        TranscriptEntry::ToolCall {
            turn_id: Uuid::now_v7(),
            seq,
            origin: EventOrigin::Root,
            call: ToolCall { id: format!("call-{seq}"), name: name.into(), input, parent_id: None },
            output,
            output_omitted: false,
            stream_omitted: false,
            is_error,
            result_unknown: false,
            complete: true,
            at: chrono::Utc::now(),
            mcp_app: None,
        }
    }

    #[test]
    fn a_derived_summary_dedupes_repeated_instructions_and_keeps_activity() {
        let entries = vec![
            user(1, "Run the nightly check"),
            tool(2, "Bash", serde_json::json!({"command": "cargo test"}), Some(serde_json::json!("3 passed")), false),
            user(3, "Run the nightly check"),
            user(4, "Run the nightly check"),
            tool(5, "Edit", serde_json::json!({"file_path": "src/main.rs"}), None, true),
        ];
        let summary = derived_summary(&entries);
        assert_eq!(summary.matches("Run the nightly check").count(), 1, "{summary}");
        assert!(summary.contains("cargo test") && summary.contains("3 passed"), "{summary}");
        assert!(summary.contains("src/main.rs") && summary.contains("(failed)"), "{summary}");
    }

    #[test]
    fn a_derived_summary_spends_its_budget_on_recent_progress() {
        let mut entries = vec![user(1, "the goal")];
        for seq in 2..40 {
            entries.push(user(seq, &format!("old step {seq} {}", "x".repeat(400))));
        }
        entries.push(user(100, "the latest step"));
        let summary = derived_summary(&entries);
        assert!(summary.contains("the goal"), "{summary}");
        assert!(summary.contains("the latest step"), "{summary}");
        assert!(summary.contains("omitted for the summary budget"), "{summary}");
        assert!(summary.len() <= DERIVED_MAX_BYTES + 512, "{}", summary.len());
    }

    #[test]
    fn changed_files_are_recent_first_and_deduped() {
        let entries = vec![
            tool(1, "Edit", serde_json::json!({"file_path": "a.rs"}), None, false),
            tool(2, "Read", serde_json::json!({"file_path": "read-only.rs"}), None, false),
            tool(3, "Write", serde_json::json!({"path": "b.rs"}), None, false),
            tool(4, "Edit", serde_json::json!({"file_path": "a.rs"}), None, false),
        ];
        assert_eq!(changed_files(&entries), vec!["a.rs".to_owned(), "b.rs".to_owned()]);
    }

    #[test]
    fn an_activity_outcome_caps_its_output() {
        let entry = tool(1, "Bash", serde_json::json!({"command": "yes"}), Some(serde_json::json!("y".repeat(5000))), false);
        let (_, _, text) = activity_outcome(&entry).unwrap();
        assert!(text.len() <= ACTIVITY_MAX_BYTES + 64, "{}", text.len());
        assert!(text.starts_with("Bash `yes`"), "{text}");
    }
}
