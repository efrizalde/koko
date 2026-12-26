//! Uniform cross-driver permission matrix tests for K-06:
//! - Default/restricted modes never silently fall back or escalate to FullAccess / yolo.
//! - Unsupported mode combinations fail closed per driver.
//! - Approval-capable drivers refuse mutating auto-approvals in Supervised/Auto and enforce Deny.
//! - Cancelled/closed driver handles fail closed.

use std::path::Path;

use agent_client_protocol::schema::v1::{
    PermissionOption, PermissionOptionId, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use koko_protocol::{ApprovalDecision, PermissionMode, ProviderKind};
use serde_json::json;

use crate::registry::DriverRegistry;

fn chosen_option_id(response: &RequestPermissionResponse) -> Option<String> {
    match &response.outcome {
        RequestPermissionOutcome::Selected(selected) => Some(selected.option_id.to_string()),
        RequestPermissionOutcome::Cancelled => None,
        _ => None,
    }
}

fn acp_request(kind: ToolKind, command_or_path: &str) -> RequestPermissionRequest {
    let options = vec![
        PermissionOption::new(PermissionOptionId::new("allow-once"), "Allow once", PermissionOptionKind::AllowOnce),
        PermissionOption::new(PermissionOptionId::new("allow-always"), "Allow always", PermissionOptionKind::AllowAlways),
        PermissionOption::new(PermissionOptionId::new("reject-once"), "Reject once", PermissionOptionKind::RejectOnce),
        PermissionOption::new(PermissionOptionId::new("reject-always"), "Reject always", PermissionOptionKind::RejectAlways),
    ];
    let fields = ToolCallUpdateFields::new()
        .title(format!("{kind:?} action"))
        .kind(kind)
        .raw_input(json!({ "command": command_or_path, "path": command_or_path }));
    RequestPermissionRequest::new("session-1", ToolCallUpdate::new("call-1", fields), options)
}

#[test]
fn zero_silent_escalation_and_fail_closed_capability_matrix() {
    let registry = DriverRegistry::with_defaults();

    // Every provider in ProviderKind::ALL (plus ProviderKind::Acp) has a registered driver and predictable refusal semantics.
    for kind in ProviderKind::ALL.into_iter().chain([ProviderKind::Acp]) {
        let driver = registry.get(kind).unwrap_or_else(|| panic!("missing driver for {kind:?}"));
        assert_eq!(driver.kind(), kind);
        // FullAccess is always accepted without refusal.
        assert!(driver.accepts_permission_mode(PermissionMode::FullAccess), "{kind:?} must accept FullAccess");
        match kind {
            ProviderKind::Antigravity => {
                // Default ACP check starts Unknown (does not silently coerce Supervised -> FullAccess).
                // When forced to print-only transport, Antigravity refuses all restricted modes.
                for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
                    assert!(crate::antigravity::require_full_access(mode).is_err(), "print-mode Antigravity must refuse {mode:?}");
                }
                assert_eq!(crate::antigravity::acp::session_mode(PermissionMode::Supervised, None), "default");
                assert_eq!(crate::antigravity::acp::session_mode(PermissionMode::Auto, None), "default");
            }
            ProviderKind::Cursor => {
                for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits] {
                    assert!(driver.permission_mode_refusal(mode).is_some(), "Cursor SDK must refuse {mode:?}");
                }
                assert!(driver.accepts_permission_mode(PermissionMode::Auto));
            }
            // No Muse profile asks before an edit, so Ask for approval is refused rather than quietly loosened.
            ProviderKind::Muse => {
                assert!(driver.permission_mode_refusal(PermissionMode::Supervised).is_some());
                for mode in [PermissionMode::AcceptEdits, PermissionMode::Auto] {
                    assert!(driver.accepts_permission_mode(mode), "Muse should accept {mode:?}");
                }
            }
            ProviderKind::Pi | ProviderKind::Omp => {
                for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::FullAccess] {
                    assert!(driver.accepts_permission_mode(mode), "{kind:?} should accept {mode:?}");
                }
                assert!(driver.permission_mode_refusal(PermissionMode::Auto).is_some(), "{kind:?} must reject Auto (no silent yolo)");
            }
            ProviderKind::ClaudeCode | ProviderKind::Codex | ProviderKind::Opencode | ProviderKind::GrokBuild | ProviderKind::Acp => {
                for mode in PermissionMode::ALL {
                    assert!(driver.accepts_permission_mode(mode), "{kind:?} should accept {mode:?}");
                }
            }
        }
    }

    // Legacy Cursor ACP supports Supervised/Auto/FullAccess and refuses AcceptEdits (fail-closed).
    use crate::AgentDriver as _;
    let cursor_acp = crate::cursor::acp::CursorAcpDriver;
    for mode in [PermissionMode::Supervised, PermissionMode::Auto, PermissionMode::FullAccess] {
        assert!(cursor_acp.accepts_permission_mode(mode), "CursorAcpDriver must accept {mode:?}");
    }
    assert!(
        cursor_acp.permission_mode_refusal(PermissionMode::AcceptEdits).is_some(),
        "CursorAcpDriver must refuse AcceptEdits without silently downgrading"
    );

    // Per-driver launch policies under Supervised never map to FullAccess / yolo / bypass / wildcard allow.
    assert_eq!(crate::claude::mode_arg(PermissionMode::Supervised), "default");
    assert_ne!(crate::claude::mode_arg(PermissionMode::Supervised), "bypassPermissions");

    let codex_sup = crate::codex::policy_for(PermissionMode::Supervised);
    assert_eq!(codex_sup.approval, json!("untrusted"));
    assert_eq!(codex_sup.sandbox, "workspace-write");

    let oc1_sup = crate::opencode::ruleset(PermissionMode::Supervised);
    let oc1_rules = oc1_sup.as_array().unwrap();
    assert!(oc1_rules.iter().any(|r| r["permission"] == "*" && r["action"] == "ask"));
    assert!(!oc1_rules.iter().any(|r| r["permission"] == "*" && r["action"] == "allow"));

    let oc2_sup = crate::opencode::v2::ruleset(PermissionMode::Supervised);
    assert!(oc2_sup.iter().any(|r| r["action"] == "*" && r["effect"] == "ask"));
    assert!(!oc2_sup.iter().any(|r| r["action"] == "*" && r["effect"] == "allow"));

    assert_eq!(crate::pi::extension::mode_command(PermissionMode::Supervised).unwrap(), "/koko-permission-mode supervised");
    assert!(crate::pi::extension::mode_command(PermissionMode::Auto).is_err());
    assert_eq!(crate::pi::approval_tier(PermissionMode::Supervised).unwrap(), "always-ask");
    assert_eq!(crate::pi::approval_tier(PermissionMode::AcceptEdits).unwrap(), "write");
    assert_eq!(crate::pi::approval_tier(PermissionMode::FullAccess).unwrap(), "yolo");
    assert!(crate::pi::approval_tier(PermissionMode::Auto).is_err(), "Omp Auto must fail closed instead of mapping to yolo");

    let grok_sup = crate::grok::launch_args(PermissionMode::Supervised);
    assert!(!grok_sup.contains(&"--always-approve"));
    assert!(grok_sup.contains(&"--permission-mode"));
    assert!(grok_sup.contains(&"default"));
}

#[tokio::test]
async fn uniform_driver_denial_and_cancellation_matrix() {
    let cwd = Path::new("/workspace");
    let execute_req = acp_request(ToolKind::Execute, "rm -rf /workspace/tmp");
    let edit_req = acp_request(ToolKind::Edit, "/workspace/src/main.rs");

    // 1. All ACP drivers (Antigravity ACP, Grok, AcpAgent, Cursor ACP):
    //    - Supervised and Auto NEVER auto-approve execute or edit requests.
    //    - Explicit Deny always selects a reject option, never allow.
    for mode in [PermissionMode::Supervised, PermissionMode::Auto] {
        assert!(crate::acp::permission::auto_decision(mode, &execute_req.tool_call.fields, cwd).is_none());
        assert!(crate::acp::permission::auto_decision(mode, &edit_req.tool_call.fields, cwd).is_none());
        assert!(crate::grok::auto_response(mode, &execute_req.tool_call.fields, cwd, &execute_req.options).is_none());
        assert!(crate::acp_agent::policy::auto_response(mode, &execute_req.tool_call.fields, cwd, &execute_req.options).is_none());
        assert!(crate::cursor::acp::auto_permission_for_test(mode, &execute_req, cwd).is_none());
        assert!(crate::cursor::acp::auto_permission_for_test(mode, &edit_req, cwd).is_none());
    }
    assert!(crate::cursor::acp::auto_permission_for_test(PermissionMode::AcceptEdits, &edit_req, cwd).is_none());

    for reason in [None, Some("denied by policy".to_string())] {
        let decision = ApprovalDecision::Deny { reason };
        let (acp_resp, _) = crate::acp::permission_response("ACP", None, &execute_req.options, Some(&decision));
        assert_eq!(chosen_option_id(&acp_resp).as_deref(), Some("reject-once"));
        let (grok_resp, _) = crate::grok::permission_response(&execute_req.options, Some(&decision));
        assert_eq!(chosen_option_id(&grok_resp).as_deref(), Some("reject-once"));
        let (cursor_resp, _) = crate::cursor::acp::permission_answer_for_test(&execute_req.options, Some(&decision));
        assert_eq!(chosen_option_id(&cursor_resp).as_deref(), Some("reject-once"));
    }

    // 2. Stdio, HTTP, and ACP session denial and cancellation behavior across all drivers.
    crate::claude::harness_gap_tests::verify_deny_and_cancel().await;
    crate::codex::matrix_tests::verify_deny_and_cancel().await;
    crate::opencode::compaction_tests::verify_deny_and_cancel().await;
    crate::opencode::v2::tests::verify_deny_and_cancel().await;
    crate::pi::tests::verify_deny_and_cancel(crate::pi::Flavor::Pi).await;
    crate::pi::tests::verify_deny_and_cancel(crate::pi::Flavor::Omp).await;
    crate::muse::tests::verify_deny_and_cancel().await;
    crate::acp::Handle::verify_deny_and_cancel_detached(crate::cursor::acp::Cursor).await;
    // Live legacy Cursor ACP session must also fail closed when switched to unsupported AcceptEdits.
    {
        use crate::AgentSession as _;
        let err =
            crate::acp::Handle::detached(crate::cursor::acp::Cursor).set_permission_mode(PermissionMode::AcceptEdits).await.unwrap_err();
        assert!(matches!(err, crate::DriverError::Unsupported(_)), "{err:?}");
    }
    // Live mode downgrades from FullAccess -> Supervised/Auto must update Cursor's active policy (POLICY_FOLLOWS_MODE).
    {
        use crate::acp::AcpFlavor as _;
        const {
            assert!(crate::cursor::acp::Cursor::POLICY_FOLLOWS_MODE, "Cursor ACP must update live policy on mode switches");
        }
        assert!(crate::cursor::acp::auto_permission_for_test(PermissionMode::FullAccess, &execute_req, cwd).is_some());
        for downgraded in [PermissionMode::Supervised, PermissionMode::Auto] {
            let next_mode =
                if std::hint::black_box(crate::cursor::acp::Cursor::POLICY_FOLLOWS_MODE) { downgraded } else { PermissionMode::FullAccess };
            assert!(
                crate::cursor::acp::auto_permission_for_test(next_mode, &execute_req, cwd).is_none(),
                "downgrade to {downgraded:?} must stop auto-approving"
            );
        }
    }
    crate::acp::Handle::verify_deny_and_cancel_detached(crate::grok::Grok::default()).await;
}
