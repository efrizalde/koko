//! A model the organization restricts: the agent runs a substitute and says
//! so in a notice. Adopt the substitute as the thread model, so the
//! composer, the thread header, and the next session name what answers.
//! The notice itself still lands in the transcript; adoption is not silent.

use super::*;
use serde_json::Value;

/// The substitute model a restriction notice names, if it names one clearly.
///
/// Narrow on purpose: the notice must say a model is restricted by the
/// organization and name the model in use instead, quoted or as one plain
/// model id. Anything else, including "using its default model", names no
/// model and changes nothing. A safeguard reroute notice is not this: its
/// fallback is temporary and the selected model is restored after the turn.
pub(super) fn restricted_substitute(text: &str, data: Option<&Value>) -> Option<String> {
    if data.and_then(|data| data.get("kind")).and_then(Value::as_str) == Some("provider_model_fallback") {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if !(lower.contains("organization") || lower.contains("organisation")) {
        return None;
    }
    // One sentence ties the restriction to the model or the organization.
    let model_restricted = lower.split(['.', ';', '\n']).any(|sentence| {
        sentence.contains("restrict")
            && (sentence.contains("model") || sentence.contains("organization") || sentence.contains("organisation"))
    });
    if !model_restricted {
        return None;
    }
    for marker in ["using ", "switched to ", "falling back to ", "running on "] {
        // An earlier mention can name a model for something else; keep
        // looking at later mentions of the same marker.
        let mut search = 0;
        while let Some(offset) = lower[search..].find(marker) {
            let at = search + offset;
            let rest = &text[at + marker.len()..];
            if let Some(model) = named_model(rest) {
                return Some(model);
            }
            search = at + marker.len();
        }
    }
    None
}

/// The model named at the start of `rest`: a quoted name or one plain id
/// token, either followed by "instead" or the end of the sentence.
fn named_model(rest: &str) -> Option<String> {
    let rest = rest.trim_start();
    let (token, after, quoted) = match rest.chars().next().filter(|c| matches!(c, '`' | '"' | '\'')) {
        Some(quote) => {
            let quoted = &rest[quote.len_utf8()..];
            let end = quoted.find(quote)?;
            (&quoted[..end], &quoted[end + quote.len_utf8()..], true)
        }
        None => {
            let token_end = rest.find(|c: char| c.is_whitespace() || c == ',' || c == ';').unwrap_or(rest.len());
            (rest[..token_end].trim_end_matches('.'), &rest[token_end..], false)
        }
    };
    let after = after.trim_start().to_ascii_lowercase();
    // "instead" must close the sentence: "instead for summaries" names a
    // model for something else, not the thread substitute. Quoting the
    // model does not change that.
    let instead_closes = after.strip_prefix("instead").is_some_and(|tail| {
        let tail = tail.trim_start();
        tail.is_empty() || tail.starts_with('.')
    });
    if !(instead_closes || after.is_empty() || after.starts_with('.')) {
        return None;
    }
    // A plain word is prose, not a model id: ids carry a separator or digit.
    if !quoted && !token.chars().any(|c| c.is_ascii_digit() || matches!(c, '-' | '/' | '.' | '_')) {
        return None;
    }
    valid_model(token)
}

fn valid_model(model: &str) -> Option<String> {
    let model = model.trim();
    let plain = !model.is_empty()
        && model.len() <= 120
        && model.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '[' | ']'));
    plain.then(|| model.to_string())
}

impl Orchestrator {
    /// Adopt the substitute a restriction notice names, the way a session
    /// binding adopts the model it reports: the thread row, a stored target
    /// still asking for the restricted model, and the live identity all move
    /// together, so the next session requests the substitute. A later pick
    /// overwrites all of it through the normal target flow.
    pub(super) fn adopt_restricted_substitute(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
        text: &str,
        data: Option<&Value>,
    ) -> Result<()> {
        let Some(substitute) = restricted_substitute(text, data) else { return Ok(()) };
        let Some(mut thread) = self.inner.store.thread_get(thread_id)? else { return Ok(()) };
        if thread.model.as_deref() == Some(substitute.as_str()) {
            return Ok(());
        }
        let restricted = thread.model.replace(substitute.clone());
        if let Some(mut selected) = self.stored_target(&thread)?
            && selected.provider == thread.provider
            && (selected.model.is_none() || selected.model == restricted)
        {
            selected.model = Some(substitute.clone());
            self.inner.store.meta_set(&format!("target:{thread_id}"), &serde_json::to_string(&selected)?)?;
            self.record_admitted(&thread, &selected)?;
        }
        self.inner.store.meta_set(&format!("live_identity:{thread_id}"), &self.session_identity(&thread)?)?;
        self.record_live_target(&thread)?;
        self.note_bound_model(&thread, turn_id, &substitute)?;
        self.update_thread(thread)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restriction_notice_names_its_substitute() {
        for text in [
            "The model claude-opus-5-5 is restricted by your organization. Using claude-sonnet-4-5 instead.",
            "Your organization restricts this model, so it is using `gpt-5.6-sol` instead.",
            "This model is restricted by your organisation. Switched to \"claude-haiku-4-5\".",
        ] {
            let model = restricted_substitute(text, None).expect(text);
            assert!(model.contains('-'), "{text}: {model}");
        }
        assert_eq!(
            restricted_substitute("Restricted by your organization. Using claude-sonnet-4-5 instead.", None).as_deref(),
            Some("claude-sonnet-4-5")
        );
        // An earlier mention naming a model for something else does not
        // hide the substitute a later mention names.
        assert_eq!(
            restricted_substitute(
                "This model is restricted by your organization. It was using claude-opus-4-5 for summaries. Using claude-sonnet-4-5 instead.",
                None,
            )
            .as_deref(),
            Some("claude-sonnet-4-5")
        );
    }

    #[test]
    fn a_notice_that_names_no_model_changes_nothing() {
        for text in [
            "This model is restricted by your organization. Using its default model instead.",
            "This model is restricted by your organization.",
            "Using claude-sonnet-4-5 instead.",
            "Your organization restricts file uploads. Using claude-sonnet-4-5 instead for summaries.",
            "Your organization restricts file uploads. Using `claude-sonnet-4-5` for summaries.",
            "This model is restricted by your organization. Using \"claude-sonnet-4-5\" instead for summaries.",
            "This model is restricted by your organization. Using the default instead.",
        ] {
            assert_eq!(restricted_substitute(text, None), None, "{text}");
        }
        // A safeguard reroute restores the selected model; never adopt it.
        let data = serde_json::json!({ "kind": "provider_model_fallback", "fallback_model": "claude-opus-4-8" });
        assert_eq!(restricted_substitute("Restricted by your organization. Using claude-opus-4-8 instead.", Some(&data)), None);
    }
}
