//! How an ACP agent's permission requests are answered, and which permission modes it is offered.
//!
//! ACP leaves enforcement to the agent: it asks the client (`session/request_permission`) before an
//! action its own rules gate, and Koko answers by the thread's mode (T3 Code, `clientPolicy.ts`):
//!
//! | Mode | Answer |
//! | --- | --- |
//! | Supervised | every request is shown |
//! | Accept edits | edits, deletes and moves inside the workspace are allowed, the rest shown |
//! | Full access | allowed |
//! | Auto | shown: the agent's own classifier asked, so the user decides |
//!
//! Reads (`read`, `search`, `think`) never wait, in any mode.
//!
//! Auto is a classifier only the agent can run, so it is offered only to an agent that advertises a
//! session mode for it: Koko never fakes it by answering requests. The other three are answers to the
//! agent's own requests, which is how ACP is meant to work, and are always offered. When the agent has a
//! session mode for the thread's mode (`acceptEdits`, `yolo`) it is set too, so the agent enforces it as well.

use std::path::Path;

use agent_client_protocol::schema::v1::{PermissionOption, RequestPermissionResponse, ToolCallUpdateFields, ToolKind};
use koko_protocol::{ApprovalDecision, PermissionMode};

use crate::acp;

/// The agent's session mode ids for each permission mode, in the spellings agents use.
const SUPERVISED: &[&str] = &["default", "ask", "manual", "supervised"];
const ACCEPT_EDITS: &[&str] = &["acceptEdits", "accept_edits", "accept-edits", "autoEdit", "auto_edit", "auto-edit"];
const AUTO: &[&str] = &["auto"];
const FULL_ACCESS: &[&str] = &["bypassPermissions", "yolo", "full-access", "full_access", "fullAccess", "dontAsk", "bypass"];

/// The agent's session mode for `mode`, among the ones it advertised.
pub fn session_mode(mode: PermissionMode, advertised: &[String]) -> Option<&'static str> {
    let candidates = match mode {
        PermissionMode::Supervised => SUPERVISED,
        PermissionMode::AcceptEdits => ACCEPT_EDITS,
        PermissionMode::Auto => AUTO,
        PermissionMode::FullAccess => FULL_ACCESS,
    };
    candidates.iter().copied().find(|candidate| advertised.iter().any(|id| id == candidate))
}

/// The permission modes an agent with these session modes is offered (Auto only when it has its own).
pub fn offered_modes(advertised: &[String]) -> Vec<PermissionMode> {
    PermissionMode::ALL.into_iter().filter(|mode| *mode != PermissionMode::Auto || session_mode(*mode, advertised).is_some()).collect()
}

/// A request that only reads: it never waits for an answer.
fn is_read(fields: &ToolCallUpdateFields) -> bool {
    matches!(fields.kind, Some(ToolKind::Read | ToolKind::Search | ToolKind::Think))
}

/// The answer Koko sends without a card, if any.
pub(crate) fn auto_response(
    mode: PermissionMode,
    fields: &ToolCallUpdateFields,
    cwd: &Path,
    options: &[PermissionOption],
) -> Option<RequestPermissionResponse> {
    // A read-shaped request carrying a catastrophic recursive delete (#746) still asks, and an
    // ambiguous one reaches the daemon, which refuses it.
    if acp::delete_verdict(fields, cwd).is_some() {
        return None;
    }
    if is_read(fields) {
        let option = acp::permission::permission_option(options, &ApprovalDecision::AllowOnce, None)
            .or_else(|| acp::permission::permission_option(options, &ApprovalDecision::AllowAlways, None))?;
        return Some(acp::selected(option));
    }
    acp::auto_response(mode, fields, cwd, options, None)
}
