//! Shared, provider-agnostic model-id → display-name formatting.
//!
//! The contract for every driver: a model's display name comes from the agent's
//! own metadata (a CLI `displayName`, an `id - Label` line, an API field)
//! whenever the agent gives one. Only when the agent gives nothing — Claude Code
//! exposes bare family aliases with no name — do we synthesize a label, and we
//! do it mechanically here rather than with a hand-maintained per-model table
//! that dates the moment a new model ships.
//!
//! Never add a `match id { "some-model" => "Marketing Name" }` arm to a driver.
//! If a real model formats wrong, teach [`prettify_model_id`] the general rule.

/// Format a concrete model id into a human label without any per-model lookup.
///
/// `claude-opus-5-5` → `Claude Opus 5.5`, `claude-3-5-sonnet-20241022`
/// → `Claude 3.5 Sonnet`, `gpt-6-sol` → `GPT 6 Sol`, `opus` → `Opus`. Trailing
/// `YYYYMMDD` date stamps are dropped and adjacent numeric segments join into a
/// dotted version, so a model koko has never heard of still formats correctly.
pub fn prettify_model_id(id: &str) -> String {
    // Drop any `[context]` suffix; callers that care re-attach it themselves.
    let base = id.split('[').next().unwrap_or(id);
    let mut words: Vec<String> = Vec::new();
    for token in base.split(['-', '_', '/', '.']).filter(|t| !t.is_empty()) {
        let numeric = token.bytes().all(|b| b.is_ascii_digit());
        // A bare 8-digit run is a release date stamp, not a version.
        if numeric && token.len() >= 8 {
            continue;
        }
        if numeric {
            if let Some(last) = words.last_mut()
                && last.bytes().next().is_some_and(|b| b.is_ascii_digit())
                && last.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            {
                last.push('.');
                last.push_str(token);
                continue;
            }
            words.push(token.to_string());
        } else {
            words.push(prettify_word(token));
        }
    }
    words.join(" ")
}

/// Title-case a single word, upper-casing known initialisms.
fn prettify_word(word: &str) -> String {
    match word.to_ascii_lowercase().as_str() {
        "gpt" => return "GPT".into(),
        "ai" => return "AI".into(),
        "api" => return "API".into(),
        "omp" => return "OMP".into(),
        "pi" => return "Pi".into(),
        _ => {}
    }
    let mut chars = word.chars();
    match chars.next() {
        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
        None => String::new(),
    }
}

/// Whether a harness's model record says the model accepts one input
/// modality (`"image"`, `"audio"`). Harnesses spell it differently
/// (`input: ["text", "image"]`, `inputModalities`, `modalities.input`,
/// `capabilities.input.image`); a record that says nothing is `None`, and
/// unknown never blocks a send.
pub fn modality_input_from(model: &serde_json::Value, modality: &str) -> Option<bool> {
    let listed = |value: Option<&serde_json::Value>| -> Option<bool> {
        let items = value?.as_array()?;
        Some(items.iter().any(|item| item.as_str() == Some(modality)))
    };
    let (camel, snake) = match modality {
        "image" => ("supportsImageInput", "supports_image_input"),
        "audio" => ("supportsAudioInput", "supports_audio_input"),
        _ => ("", ""),
    };
    listed(model.get("input"))
        .or_else(|| listed(model.get("inputModalities")))
        .or_else(|| listed(model.get("input_modalities")))
        .or_else(|| listed(model.get("modalities").and_then(|m| m.get("input"))))
        .or_else(|| {
            model
                .get("capabilities")
                .and_then(|c| c.get("input"))
                .and_then(|input| input.get(modality))
                .and_then(serde_json::Value::as_bool)
        })
        .or_else(|| model.get(camel).and_then(serde_json::Value::as_bool))
        .or_else(|| model.get(snake).and_then(serde_json::Value::as_bool))
}

/// Whether a harness's model record says the model accepts image input.
pub fn image_input_from(model: &serde_json::Value) -> Option<bool> {
    modality_input_from(model, "image")
}

/// Whether a harness's model record says the model accepts audio input.
pub fn audio_input_from(model: &serde_json::Value) -> Option<bool> {
    modality_input_from(model, "audio")
}

#[cfg(test)]
mod tests {
    use super::{audio_input_from, image_input_from, prettify_model_id};

    #[test]
    fn image_input_reads_each_harness_spelling_and_stays_unknown_otherwise() {
        use serde_json::json;
        assert_eq!(image_input_from(&json!({ "input": ["text", "image"] })), Some(true));
        assert_eq!(image_input_from(&json!({ "input": ["text"] })), Some(false));
        assert_eq!(image_input_from(&json!({ "inputModalities": ["text"] })), Some(false));
        assert_eq!(image_input_from(&json!({ "modalities": { "input": ["text", "image"], "output": ["text"] } })), Some(true));
        assert_eq!(image_input_from(&json!({ "capabilities": { "input": { "text": true, "image": false } } })), Some(false));
        assert_eq!(image_input_from(&json!({ "id": "m" })), None);
        assert_eq!(image_input_from(&json!({ "input": "image" })), None);
    }

    #[test]
    fn audio_input_reads_the_same_spellings_and_stays_unknown_otherwise() {
        use serde_json::json;
        assert_eq!(audio_input_from(&json!({ "input": ["text", "audio"] })), Some(true));
        assert_eq!(audio_input_from(&json!({ "input": ["text", "image"] })), Some(false));
        assert_eq!(audio_input_from(&json!({ "inputModalities": ["text", "audio"] })), Some(true));
        assert_eq!(audio_input_from(&json!({ "modalities": { "input": ["text"], "output": ["audio"] } })), Some(false));
        assert_eq!(audio_input_from(&json!({ "capabilities": { "input": { "audio": true } } })), Some(true));
        assert_eq!(audio_input_from(&json!({ "supportsAudioInput": true })), Some(true));
        assert_eq!(audio_input_from(&json!({ "id": "m" })), None);
    }

    #[test]
    fn joins_version_segments_and_drops_date_stamps() {
        // A new model formats itself with no code change — the whole point.
        assert_eq!(prettify_model_id("claude-opus-5-5"), "Claude Opus 5.5");
        assert_eq!(prettify_model_id("claude-opus-4-1-20250805"), "Claude Opus 4.1");
        assert_eq!(prettify_model_id("claude-3-5-sonnet-20241022"), "Claude 3.5 Sonnet");
        assert_eq!(prettify_model_id("claude-opus-5"), "Claude Opus 5");
    }

    #[test]
    fn capitalizes_words_and_initialisms() {
        assert_eq!(prettify_model_id("gpt-6-sol"), "GPT 6 Sol");
        assert_eq!(prettify_model_id("gpt-5.6-luna"), "GPT 5.6 Luna");
        assert_eq!(prettify_model_id("o3"), "O3");
    }

    #[test]
    fn bare_aliases_stay_version_free() {
        // The alias always means "latest"; inventing a version would go stale.
        assert_eq!(prettify_model_id("opus"), "Opus");
        assert_eq!(prettify_model_id("sonnet"), "Sonnet");
        assert_eq!(prettify_model_id("fable"), "Fable");
    }

    #[test]
    fn ignores_context_suffix() {
        assert_eq!(prettify_model_id("opus[1m]"), "Opus");
        assert_eq!(prettify_model_id("claude-opus-5-5[1m]"), "Claude Opus 5.5");
    }
}
