//! Standard ACP form elicitation (`elicitation/create`): an agent asks the
//! user structured questions through the client. Koko advertises form mode
//! only (see `wire::negotiating_initialize`), so a form request becomes the
//! shared question card and its answer goes back as
//! `{action: "accept", content: {...}}`. A request Koko cannot ask whole
//! (URL mode, or a field the card cannot ask) is declined at once instead of
//! hanging the turn or being captured as unrecognized.

use koko_protocol::{ACP_ELICITATION_TOOL, ApprovalDecision, elicitation_form_supported};
use serde_json::{Value, json};

use super::{Ask, Extension, ExtensionAsk};
use crate::DriverEvent;

/// The extension handling for one agent request, when it is an elicitation.
pub(crate) fn parse(method: &str, params: &Value) -> Option<Extension> {
    if method != "elicitation/create" {
        return None;
    }
    if !elicitation_form_supported(params) {
        return Some(Extension::Reply(json!({ "action": "decline" })));
    }
    Some(Extension::Ask(Box::new(FormElicitation { params: params.clone() })))
}

struct FormElicitation {
    params: Value,
}

impl ExtensionAsk for FormElicitation {
    fn kind(&self) -> Ask {
        Ask::Question
    }

    fn card(&self, request_id: String) -> DriverEvent {
        let summary = self
            .params
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .unwrap_or("Answer the agent's questions")
            .to_owned();
        DriverEvent::PermissionRequest {
            request_id,
            tool_call_id: self.params.get("toolCallId").and_then(Value::as_str).map(str::to_owned),
            tool_name: ACP_ELICITATION_TOOL.into(),
            input: self.params.clone(),
            summary,
            suggestions: vec![],
        }
    }

    fn response(&self, decision: Option<ApprovalDecision>) -> Value {
        match decision {
            // The daemon already turned the card's answers into the form
            // response; pass an accept through exactly as encoded.
            Some(ApprovalDecision::Submit { response }) if response.get("action").and_then(Value::as_str) == Some("accept") => response,
            Some(ApprovalDecision::Deny { .. }) => json!({ "action": "decline" }),
            // The turn ended with the card still open.
            None => json!({ "action": "cancel" }),
            _ => json!({ "action": "decline" }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form_params() -> Value {
        json!({
            "mode": "form",
            "sessionId": "s1",
            "toolCallId": "call-1",
            "message": "Which package manager?",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "pm": { "type": "string", "oneOf": [{ "const": "bun", "title": "Bun" }] },
                    "pm_custom": { "type": "string" }
                },
                "required": ["pm"]
            }
        })
    }

    #[test]
    fn a_form_elicitation_becomes_a_question_card() {
        let Some(Extension::Ask(ask)) = parse("elicitation/create", &form_params()) else {
            panic!("a supported form is asked");
        };
        assert!(matches!(ask.kind(), Ask::Question));
        let DriverEvent::PermissionRequest { tool_name, tool_call_id, summary, .. } = ask.card("r1".into()) else {
            panic!("the card is a permission request event");
        };
        assert_eq!(tool_name, ACP_ELICITATION_TOOL);
        assert_eq!(tool_call_id.as_deref(), Some("call-1"));
        assert_eq!(summary, "Which package manager?");
    }

    #[test]
    fn answers_settle_as_accept_decline_or_cancel() {
        let Some(Extension::Ask(ask)) = parse("elicitation/create", &form_params()) else {
            panic!("a supported form is asked");
        };
        let accept = json!({ "action": "accept", "content": { "pm": "bun" } });
        assert_eq!(ask.response(Some(ApprovalDecision::Submit { response: accept.clone() })), accept);
        assert_eq!(ask.response(Some(ApprovalDecision::Deny { reason: None })), json!({ "action": "decline" }));
        assert_eq!(ask.response(None), json!({ "action": "cancel" }));
    }

    #[test]
    fn an_unaskable_elicitation_declines_instead_of_hanging() {
        for params in [
            json!({ "mode": "url", "message": "Sign in", "url": "https://example.com", "elicitationId": "e1" }),
            json!({ "mode": "form", "message": "Nested", "requestedSchema": { "type": "object", "properties": {
                "nested": { "type": "object", "properties": {} }
            } } }),
            json!({ "message": "No mode" }),
        ] {
            let Some(Extension::Reply(reply)) = parse("elicitation/create", &params) else {
                panic!("an unaskable elicitation declines: {params}");
            };
            assert_eq!(reply, json!({ "action": "decline" }));
        }
        assert!(parse("cursor/ask_question", &form_params()).is_none());
    }
}
