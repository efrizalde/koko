//! Agent-proposed schedules (#106): the content a person approves.
//!
//! An agent can only propose a schedule. It runs once a person approves its content hash, and any change to what it runs
//! or when (an agent's revision or a person's edit) makes a new hash, so a changed schedule waits for approval again. The
//! name and whether it is paused are left out: renaming or pausing it changes nothing a person reviewed.

use koko_protocol::ScheduleDraft;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// SHA-256 (hex) over what `draft` runs and when.
pub fn content_hash(draft: &ScheduleDraft) -> String {
    let mut value = serde_json::to_value(draft).expect("a draft always serializes");
    if let Value::Object(fields) = &mut value {
        fields.remove("name");
        fields.remove("enabled");
    }
    let mut hasher = Sha256::new();
    hasher.update(b"koko.schedule-proposal.v1\0");
    hasher.update(serde_json::to_vec(&value).expect("a value always serializes"));
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::*;

    fn draft() -> ScheduleDraft {
        ScheduleDraft {
            name: "Nightly triage".into(),
            prompt: "Triage new issues".into(),
            pre_run_check: None,
            script: None,
            project_id: uuid::Uuid::now_v7(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: Some(PermissionMode::Supervised),
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "09:00".into() },
            time_zone: "Asia/Jakarta".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: ScheduleDelivery::Queue,
            missed: ScheduleMissed::default(),
            enabled: false,
        }
    }

    #[test]
    fn the_name_and_pause_state_leave_the_hash_alone() {
        let base = draft();
        let renamed = ScheduleDraft { name: "Other".into(), enabled: true, ..base.clone() };
        assert_eq!(content_hash(&base), content_hash(&renamed));
        assert_eq!(content_hash(&base).len(), 64);
    }

    #[test]
    fn what_it_runs_and_when_change_the_hash() {
        let base = draft();
        let hash = content_hash(&base);
        let changed = [
            ScheduleDraft { prompt: "Triage and label new issues".into(), ..base.clone() },
            ScheduleDraft { timing: ScheduleTiming::Daily { time: "10:00".into() }, ..base.clone() },
            ScheduleDraft { permission_mode: Some(PermissionMode::FullAccess), ..base.clone() },
            ScheduleDraft { machine: ScheduleMachine::Any, ..base.clone() },
            ScheduleDraft { model: Some("opus".into()), ..base.clone() },
        ];
        for draft in changed {
            assert_ne!(content_hash(&draft), hash);
        }
    }
}
