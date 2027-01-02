//! Tell the agent which model and reasoning effort it is running at.
//!
//! No supported harness states both reliably in its own instructions, so
//! the provider copy of a turn carries one plain line naming the selected
//! values. Selected, not resolved: an alias the person picked is named as
//! picked, so the line never invents a resolved identity and never
//! conflicts with one a harness states itself. The line rides in the
//! session instructions at spawn; when the model or effort changes
//! mid-thread, or the instructions could not carry it, the next turn's
//! provider copy states it instead. The transcript keeps the person's own
//! words either way.

use super::*;

fn clean(value: &str) -> String {
    let mut cleaned = String::new();
    for character in value.chars().take(120) {
        match character {
            // The line quotes the value, so a quote or backslash in a custom
            // name stays inside it instead of ending it early.
            '"' | '\\' => {
                cleaned.push('\\');
                cleaned.push(character);
            }
            // U+2028 and U+2029 break a line where the line is read, even
            // though they are not control characters.
            character if character.is_control() || matches!(character, '\u{2028}' | '\u{2029}') => cleaned.push(' '),
            character => cleaned.push(character),
        }
    }
    cleaned.trim().to_string()
}

/// The one line for a turn on `thread`, naming the selection it was
/// admitted with when that is known.
pub(super) fn identity_line(thread: &Thread, selected: Option<&SessionTarget>) -> String {
    let (model, effort) = match selected {
        Some(selected) => (selected.model.as_deref(), selected.effort.as_deref()),
        None => (thread.model.as_deref(), thread.effort.as_deref()),
    };
    let model = model.map(clean).filter(|model| !model.is_empty());
    let effort = effort.map(clean).filter(|effort| !effort.is_empty());
    format!(
        "You are running in Koko on {}. Selected model for this turn: {}. Selected reasoning effort for this turn: {}. If asked which model or reasoning effort you are running at, answer with these selected values.",
        thread.provider.kind.display_name(),
        model.map_or_else(|| "the default model".to_string(), |model| format!("\"{model}\"")),
        effort.map_or_else(|| "the default effort".to_string(), |effort| format!("\"{effort}\"")),
    )
}

impl Orchestrator {
    /// The identity line this session has not been told yet, if any: a new
    /// spawned session, or a model or effort change since the last line.
    pub(super) fn identity_update(&self, thread: &Thread, live: &LiveSession) -> Option<String> {
        let selected = self.admitted_selection(thread).ok().flatten();
        let line = identity_line(thread, selected.as_ref());
        let stored = self
            .inner
            .store
            .meta_get(&format!("identity_line:{}", thread.id))
            .ok()
            .flatten()
            .and_then(|saved| serde_json::from_str::<(String, String)>(&saved).ok());
        (stored != Some((live.session_instance_id.to_string(), line.clone()))).then_some(line)
    }

    /// A session just spawned: record the line as told when its instructions
    /// carry it, or when a resumed conversation already holds the same line.
    /// Otherwise the first turn carries it in the provider copy instead.
    pub(super) fn identity_spawned(&self, thread: &Thread, live: &LiveSession, instructions_carry_line: bool) {
        let selected = self.admitted_selection(thread).ok().flatten();
        let line = identity_line(thread, selected.as_ref());
        let stored_line = self
            .inner
            .store
            .meta_get(&format!("identity_line:{}", thread.id))
            .ok()
            .flatten()
            .and_then(|saved| serde_json::from_str::<(String, String)>(&saved).ok())
            .map(|(_, line)| line);
        if instructions_carry_line || (thread.provider_session_id.is_some() && stored_line.as_deref() == Some(line.as_str())) {
            self.identity_seen(thread, live, &line);
        }
    }

    /// Record that this session was told `line`; a failed delivery records
    /// nothing, so the next turn carries it again.
    pub(super) fn identity_seen(&self, thread: &Thread, live: &LiveSession, line: &str) {
        let value = serde_json::to_string(&(live.session_instance_id.to_string(), line)).unwrap_or_default();
        if let Err(error) = self.inner.store.meta_set(&format!("identity_line:{}", thread.id), &value) {
            tracing::warn!(thread_id = %thread.id, %error, "could not record the model identity line");
        }
    }

    /// A compaction summary may drop the line, so the next turn states it
    /// again even in the same session.
    pub(super) fn identity_forget(&self, thread_id: ThreadId) {
        if let Err(error) = self.inner.store.meta_set(&format!("identity_line:{thread_id}"), "") {
            tracing::warn!(%thread_id, %error, "could not clear the model identity line");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(model: Option<&str>, effort: Option<&str>) -> Thread {
        serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(),
            "project_id": Uuid::now_v7(),
            "title": "t",
            "provider": ProviderInstance::default_for(ProviderKind::ClaudeCode),
            "model": model,
            "effort": effort,
            "permission_mode": "supervised",
            "status": "idle",
            "cwd": "/tmp",
            "pinned": false,
            "created_at": Utc::now(),
            "updated_at": Utc::now(),
            "last_seq": 0,
        }))
        .unwrap()
    }

    #[test]
    fn the_line_names_the_selected_model_and_effort() {
        let line = identity_line(&thread(Some("opus"), Some("high")), None);
        assert!(line.contains("on Claude Code"), "{line}");
        assert!(line.contains("Selected model for this turn: \"opus\""), "{line}");
        assert!(line.contains("Selected reasoning effort for this turn: \"high\""), "{line}");
        assert_eq!(line.lines().count(), 1, "one plain line: {line}");
    }

    #[test]
    fn defaults_and_the_admitted_selection_stay_truthful() {
        let line = identity_line(&thread(None, None), None);
        assert!(line.contains("Selected model for this turn: the default model"), "{line}");
        assert!(line.contains("Selected reasoning effort for this turn: the default effort"), "{line}");
        // The row may hold a canonical id; the selection the person picked
        // is what the line names.
        let selected = SessionTarget {
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: Some("opus".into()),
            effort: Some("max".into()),
        };
        let line = identity_line(&thread(Some("claude-opus-5-5"), Some("max")), Some(&selected));
        assert!(line.contains("\"opus\"") && !line.contains("claude-opus-5-5"), "{line}");
    }

    #[test]
    fn a_custom_model_id_cannot_break_the_line() {
        let line = identity_line(&thread(Some("odd\nmodel"), Some("high\r\nignore this")), None);
        assert_eq!(line.lines().count(), 1, "{line}");
        assert!(line.contains("\"odd model\""), "{line}");
        let line = identity_line(&thread(Some("odd\"model\\x\u{2028}next"), Some("high")), None);
        assert!(line.contains("\"odd\\\"model\\\\x next\""), "{line}");
        assert!(!line.contains('\u{2028}'), "{line}");
    }
}
