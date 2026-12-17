//! Capture of ACP frames Koko does not map, into the bounded, redacted
//! diagnostics registry ([`crate::diagnostics`]).
//!
//! Three drop points feed it:
//! - a `session/update` whose `sessionUpdate` kind is in neither generation's
//!   schema: the typed client fails to deserialize it before any handler runs,
//!   so it is caught on the raw line in `pipes`, before translation. The check
//!   is a type-name scan only; recognized traffic is never parsed here, and a
//!   line is parsed only to verify (and sample) a candidate unknown kind.
//! - an extension notification no flavor claims as its completion notice or
//!   recognizes as its own housekeeping.
//! - an extension request no flavor handles (it still gets its method-not-found
//!   answer; the capture only keeps the evidence).
//!
//! Kinds the schema knows but Koko deliberately does not map (V2 terminals,
//! state, plan removal, whole user messages) are recognized-but-ignored, like
//! heartbeats, and are not captured.

use serde_json::Value;

use super::wire::Generation;

/// `sessionUpdate` kinds in the V1 schema the typed client deserializes.
const V1_UPDATES: &[&str] = &[
    "user_message_chunk",
    "agent_message_chunk",
    "agent_thought_chunk",
    "tool_call",
    "tool_call_update",
    "plan",
    "available_commands_update",
    "current_mode_update",
    "config_option_update",
    "session_info_update",
    "usage_update",
];

/// `sessionUpdate` kinds in the V2 schema, including the ones the wire
/// translation drops because V1 has no place for them.
const V2_UPDATES: &[&str] = &[
    "user_message_chunk",
    "user_message",
    "agent_message_chunk",
    "agent_message",
    "agent_thought_chunk",
    "agent_thought",
    "state_update",
    "tool_call_content_chunk",
    "tool_call_update",
    "terminal_update",
    "terminal_output_chunk",
    "plan_update",
    "plan_removed",
    "available_commands_update",
    "config_option_update",
    "session_info_update",
    "usage_update",
];

fn known_update(generation: Option<Generation>, kind: &str) -> bool {
    match generation {
        Some(Generation::V2) => V2_UPDATES.contains(&kind),
        // Before `initialize` answers no update should arrive; V1 is the
        // client's own shape, so it is the safe reading.
        _ => V1_UPDATES.contains(&kind),
    }
}

/// The `sessionUpdate` string values a raw line mentions, in order. A plain
/// scan, not a parse: message text can mention the key too, so callers verify
/// a candidate against the parsed frame before recording anything.
fn mentioned_update_kinds(raw: &str) -> Vec<String> {
    let mut kinds = Vec::new();
    let mut rest = raw;
    while let Some(at) = rest.find("\"sessionUpdate\"") {
        rest = &rest[at + "\"sessionUpdate\"".len()..];
        let Some(after_colon) = rest.trim_start().strip_prefix(':') else { continue };
        let Some(after_quote) = after_colon.trim_start().strip_prefix('"') else { continue };
        let Some(end) = after_quote.find('"') else { break };
        kinds.push(after_quote[..end].to_string());
        rest = &after_quote[end..];
    }
    kinds
}

/// Record a raw agent line when it is a `session/update` of a kind the schema
/// does not know. Recognized kinds cost the scan above and nothing else.
pub(crate) fn capture_raw_line(harness: &str, generation: Option<Generation>, raw: &str) {
    if !raw.contains("\"session/update\"") {
        return;
    }
    let candidates: Vec<String> = mentioned_update_kinds(raw).into_iter().filter(|kind| !known_update(generation, kind)).collect();
    if candidates.is_empty() {
        return;
    }
    // Verify against the parsed frame: the mention may have been message text,
    // and only the frame's own update kind is evidence.
    let Ok(message) = serde_json::from_str::<Value>(raw) else { return };
    if message.get("method").and_then(Value::as_str) != Some("session/update") {
        return;
    }
    let Some(update) = message.pointer("/params/update") else { return };
    let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else { return };
    if known_update(generation, kind) {
        return;
    }
    crate::diagnostics::record_unrecognized(harness, kind, update);
}

/// Record an extension notification or request no flavor claimed. The typed
/// handlers own `session/update` and `session/request_permission` (the raw
/// capture above covers an unknown update kind), and `$/…` is JSON-RPC
/// housekeeping, so none of those are unrecognized here.
pub(crate) fn capture_extension(harness: &str, method: &str, params: &Value) {
    if method.starts_with("$/") || matches!(method, "session/update" | "session/request_permission") {
        return;
    }
    crate::diagnostics::record_unrecognized(harness, method, params);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_kinds_are_recognized_per_generation() {
        for kind in V1_UPDATES {
            assert!(known_update(Some(Generation::V1), kind), "{kind}");
            assert!(known_update(None, kind), "{kind}");
        }
        for kind in V2_UPDATES {
            assert!(known_update(Some(Generation::V2), kind), "{kind}");
        }
        // V2-only kinds are unknown to the V1 client, and the reverse.
        assert!(!known_update(Some(Generation::V1), "terminal_output_chunk"));
        assert!(!known_update(Some(Generation::V2), "tool_call"));
        assert!(!known_update(Some(Generation::V1), "future_kind"));
        assert!(!known_update(Some(Generation::V2), "future_kind"));
    }

    #[test]
    fn the_scan_reads_mentioned_kinds_without_parsing() {
        let raw = r#"{"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"see \"sessionUpdate\": \"future_kind\" here"}}}}"#;
        assert_eq!(mentioned_update_kinds(raw), ["agent_message_chunk"]);
        assert_eq!(mentioned_update_kinds(r#"{"sessionUpdate" : "plan"}"#), ["plan"]);
        assert!(mentioned_update_kinds(r#"{"method":"session/update"}"#).is_empty());
    }

    #[test]
    fn an_unknown_update_kind_is_captured_redacted_and_known_traffic_is_not() {
        let harness = "acp-unrecognized-test";
        let unknown = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"future_kind_capture_test","api_key":"test-secret-value-123","note":"hello"}}}"#;
        capture_raw_line(harness, Some(Generation::V1), unknown);
        let known = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"usage_update","used":1,"size":2}}}"#;
        capture_raw_line(harness, Some(Generation::V1), known);
        // A known frame whose text mentions an unknown kind is not evidence.
        let mention = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"\"sessionUpdate\": \"mentioned_kind_capture_test\""}}}}"#;
        capture_raw_line(harness, Some(Generation::V1), mention);

        let entries = crate::diagnostics::unrecognized_snapshot();
        let mine: Vec<_> = entries.iter().filter(|entry| entry.harness == harness).collect();
        assert_eq!(mine.len(), 1, "{mine:?}");
        assert_eq!(mine[0].native_type, "future_kind_capture_test");
        let sample = mine[0].samples[0].to_string();
        assert!(!sample.contains("test-secret-value"), "{sample}");
        assert!(sample.contains("hello"), "{sample}");
    }

    #[test]
    fn extension_capture_skips_typed_and_housekeeping_methods() {
        let harness = "acp-extension-test";
        capture_extension(harness, "session/update", &serde_json::json!({}));
        capture_extension(harness, "session/request_permission", &serde_json::json!({}));
        capture_extension(harness, "$/cancelRequest", &serde_json::json!({}));
        capture_extension(harness, "future/notice_capture_test", &serde_json::json!({ "note": "hi" }));
        let entries = crate::diagnostics::unrecognized_snapshot();
        let mine: Vec<_> = entries.iter().filter(|entry| entry.harness == harness).collect();
        assert_eq!(mine.len(), 1, "{mine:?}");
        assert_eq!(mine[0].native_type, "future/notice_capture_test");
    }
}
