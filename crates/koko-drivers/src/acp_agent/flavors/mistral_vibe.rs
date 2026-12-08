//! Mistral Vibe (`vibe`): a usage limit is JSON-RPC error `-31001`, whatever its text (T3 Code,
//! `provider-acp/src/server/adapter.ts`).

use super::{Quirks, usage_limit};
use crate::DriverEvent;

pub(super) const REGISTRY_ID: &str = "mistral-vibe";
pub(super) const PROGRAM: &str = "vibe";
const USAGE_LIMIT: i32 = -31001;

pub(super) struct MistralVibe;

impl Quirks for MistralVibe {
    fn prompt_failure(&self, code: i32, text: &str) -> Option<DriverEvent> {
        (code == USAGE_LIMIT).then(|| usage_limit(text))
    }
}
