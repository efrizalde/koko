//! GLM (`glm-acp-agent`): a prompt's answer reports that prompt's own token usage, the one agent a
//! live probe verified (T3 Code, `provider-acp-registry/src/server/adapter.ts`).

use super::Quirks;

pub(super) const REGISTRY_ID: &str = "glm-acp-agent";
/// The local commands T3 Code matches (`glm`, `glm-acp-agent`, with `.exe` or `.cmd` on Windows).
pub(super) const PROGRAMS: [&str; 2] = ["glm", "glm-acp-agent"];

pub(super) struct Glm;

impl Quirks for Glm {
    fn reports_turn_usage(&self) -> bool {
        true
    }
}
