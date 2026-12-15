//! What one ACP agent needs beyond plain ACP, each in its own small module. The generic driver asks
//! [`for_agent`] for the agent's [`Quirks`] and never names an agent itself.
//!
//! An agent is matched by its registry id, or for a local command by the program's file name.

mod glm;
mod mistral_vibe;

use koko_protocol::ProviderKind;
use tokio::process::Command;

use crate::DriverEvent;

/// One agent's departures from plain ACP. Every method has the plain-ACP default.
pub trait Quirks: Send + Sync + 'static {
    /// Adjust the agent's process (an environment variable it needs).
    fn command(&self, _cmd: &mut Command) {}
    /// The turn's end for a failed `session/prompt` with this JSON-RPC `code`, when it means more than its text.
    fn prompt_failure(&self, _code: i32, _text: &str) -> Option<DriverEvent> {
        None
    }
    /// Whether the usage a prompt's answer reports counts that prompt alone, so it is the turn's
    /// (T3 Code's `reportsPerTurnPromptUsage`, set only for agents a live probe verified).
    fn reports_turn_usage(&self) -> bool {
        false
    }
}

/// Plain ACP.
struct Plain;
impl Quirks for Plain {}

/// The quirks of the agent with this registry id, or (a local command) this program.
pub fn for_agent(registry_id: Option<&str>, program: &str) -> &'static dyn Quirks {
    let file = std::path::Path::new(program).file_stem().and_then(|name| name.to_str()).unwrap_or_default();
    let matches = |id: &str, program: &str| registry_id == Some(id) || file == program;
    if matches(mistral_vibe::REGISTRY_ID, mistral_vibe::PROGRAM) {
        return &mistral_vibe::MistralVibe;
    }
    if glm::PROGRAMS.iter().any(|program| matches(glm::REGISTRY_ID, program)) {
        return &glm::Glm;
    }
    &Plain
}

/// A usage limit, worded and classified like every harness's (the reset time from the text when it gives one).
pub(super) fn usage_limit(text: &str) -> DriverEvent {
    DriverEvent::TurnFailed {
        error: text.to_owned(),
        problem: Some(crate::failure::rate_limited_problem(ProviderKind::Acp, text)),
        accounting: None,
    }
}
