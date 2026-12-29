//! The Pi sessions a thread has left.
//!
//! An extension can start a new session while Pi runs (`ctx.newSession()`), and the
//! thread follows it. The old session is still on disk, so "Import all" would offer
//! it as a second thread, and the rewind points of the turns that ran in it are
//! entries of that session, not of the one the thread is in now. The driver says so
//! in a notice (`koko_drivers::pi::SESSION_SWITCH_KEY`); this keeps what it said:
//! the session ids left behind (a few, newest last) and the turn the switch happened in.

use anyhow::{Result, anyhow};
use koko_drivers::pi::{REWIND_ACROSS_SESSIONS, SESSION_SWITCH_KEY};
use koko_protocol::methods::SavedSession;
use koko_protocol::{Checkpoint, ProviderKind, Thread, ThreadId, TurnId};
use koko_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// More than a thread is likely to leave; the oldest are forgotten first.
const MAX_EARLIER_SESSIONS: usize = 16;

#[derive(Default, Serialize, Deserialize)]
struct Switches {
    earlier: Vec<String>,
    /// The turn that ended in the newest session; its own rewind point is in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn: Option<TurnId>,
    /// A switch noticed outside any turn (a context refresh or handoff): the turns that already
    /// have a checkpoint (this many) are all in sessions the thread left.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checkpointed: Option<usize>,
}

/// Only Pi and omp announce a switch; a notice of another provider that carries the key is not one.
fn is_pi(store: &Store, thread_id: ThreadId) -> bool {
    store.thread_get(thread_id).ok().flatten().is_some_and(|thread| matches!(thread.provider.kind, ProviderKind::Pi | ProviderKind::Omp))
}

fn key(thread_id: ThreadId) -> String {
    format!("pi_sessions:{thread_id}")
}

fn load(store: &Store, thread_id: ThreadId) -> Switches {
    store.meta_get(&key(thread_id)).ok().flatten().and_then(|json| serde_json::from_str(&json).ok()).unwrap_or_default()
}

/// Remember a switch the driver announced in a notice's `data`; other notices pass.
pub(crate) fn note_switch(store: &Store, thread_id: ThreadId, turn_id: Option<TurnId>, data: Option<&Value>) -> Result<()> {
    let Some(from) = data.and_then(|data| data.get(SESSION_SWITCH_KEY)).and_then(|switch| switch.get("from")).and_then(Value::as_str)
    else {
        return Ok(());
    };
    if !is_pi(store, thread_id) {
        return Ok(());
    }
    let mut switches = load(store, thread_id);
    if !switches.earlier.iter().any(|id| id == from) {
        switches.earlier.push(from.to_string());
        let excess = switches.earlier.len().saturating_sub(MAX_EARLIER_SESSIONS);
        switches.earlier.drain(..excess);
    }
    match turn_id {
        Some(turn) => switches.turn = Some(turn),
        // No turn to name: everything checkpointed so far is before the new session. Keep an earlier guard.
        None => switches.checkpointed = Some(store.checkpoints_for_thread(thread_id)?.len()),
    }
    store.meta_set(&key(thread_id), &serde_json::to_string(&switches)?)?;
    Ok(())
}

/// Session ids this thread used before the one it has now.
pub(crate) fn earlier_sessions(store: &Store, thread_id: ThreadId) -> Vec<String> {
    load(store, thread_id).earlier
}

/// Every session id a thread has used, the current one last.
pub(crate) fn session_ids(store: &Store, thread: &Thread) -> Vec<String> {
    let mut ids = earlier_sessions(store, thread.id);
    ids.extend(thread.provider_session_id.clone());
    ids
}

/// A native session, as one account of one provider names it.
pub(crate) type SessionKey = (ProviderKind, String, String);

/// Which thread holds each native session: the one it is in now or one it left.
/// "Import all", the session picker and resuming all ask this, so none offers a session twice.
pub(crate) fn session_owners(store: &Store, threads: &[Thread]) -> HashMap<SessionKey, ThreadId> {
    let mut owners = HashMap::new();
    // Sessions a `/clear` (or a rewind across one) left behind stay this thread's.
    let left = crate::orchestrator::cleared_sessions_by_thread(store);
    for thread in threads {
        for key in left.get(&thread.id).into_iter().flatten() {
            owners.entry(key.clone()).or_insert(thread.id);
        }
        // Stored switches belong to Pi: a thread that left Pi keeps none under its new provider.
        let ids = if matches!(thread.provider.kind, ProviderKind::Pi | ProviderKind::Omp) {
            session_ids(store, thread)
        } else {
            thread.provider_session_id.clone().into_iter().collect()
        };
        for id in ids {
            owners.entry((thread.provider.kind, thread.provider.instance.clone(), id)).or_insert(thread.id);
        }
    }
    owners
}

/// Fill in `thread_id` of the sessions a session list shows: the thread each one belongs to.
pub(crate) fn mark_imported(store: &Store, kind: ProviderKind, instance: &str, sessions: &mut [SavedSession]) -> Result<()> {
    if sessions.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = sessions.iter().map(|session| session.id.as_str()).collect();
    let owners = store.session_thread_owners(kind, instance, &ids)?;
    for session in sessions {
        session.thread_id = owners.get(&session.id).copied();
    }
    Ok(())
}

/// Refuse a rewind to `checkpoints[index]` when its rewind point is in a session the
/// thread left. The turn that switched, and every turn after it, are in the new one.
/// A rewind to the first turn starts a fresh session and has no such point.
pub(crate) fn ensure_rewindable(store: &Store, thread_id: ThreadId, checkpoints: &[Checkpoint], index: usize) -> Result<()> {
    if !is_pi(store, thread_id) {
        return Ok(());
    }
    let switches = load(store, thread_id);
    let named = switches.turn.and_then(|switched| checkpoints.iter().position(|checkpoint| checkpoint.turn_id == switched));
    let Some(switched_at) = named.into_iter().chain(switches.checkpointed).max() else { return Ok(()) };
    if index > 0 && index < switched_at {
        return Err(anyhow!(REWIND_ACROSS_SESSIONS));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{PermissionMode, Project, ProviderInstance, ThreadStatus};
    use serde_json::json;
    use uuid::Uuid;

    fn thread(store: &Store, kind: ProviderKind) -> ThreadId {
        let now = chrono::Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "fixture".into(),
            path: format!("/tmp/koko-pi-sessions-{}", Uuid::now_v7()),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Fixture".into(),
            provider: ProviderInstance::default_for(kind),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: Some("current".into()),
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        store.thread_upsert(&thread).unwrap();
        thread.id
    }

    fn checkpoint(thread_id: ThreadId, turn_id: TurnId) -> Checkpoint {
        Checkpoint {
            thread_id,
            turn_id,
            before: "before".into(),
            after: None,
            provider_turn_id: Some("entry".into()),
            provider_turn_end: None,
            created_at: chrono::Utc::now(),
            repos: vec![],
            incomplete: false,
        }
    }

    fn switch(from: &str, to: &str) -> Value {
        json!({ SESSION_SWITCH_KEY: { "from": from, "to": to } })
    }

    const REFUSED: &str = "This turn is from an earlier Pi session. Start a new thread from here instead.";

    #[test]
    fn a_switch_is_remembered_and_other_notices_are_ignored() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::Pi);
        note_switch(&store, thread, Some(Uuid::now_v7()), None).unwrap();
        note_switch(&store, thread, Some(Uuid::now_v7()), Some(&json!({ "clearedQueue": ["x"] }))).unwrap();
        assert!(earlier_sessions(&store, thread).is_empty());

        note_switch(&store, thread, Some(Uuid::now_v7()), Some(&switch("a", "b"))).unwrap();
        note_switch(&store, thread, Some(Uuid::now_v7()), Some(&switch("b", "c"))).unwrap();
        note_switch(&store, thread, Some(Uuid::now_v7()), Some(&switch("b", "c"))).unwrap();
        assert_eq!(earlier_sessions(&store, thread), ["a", "b"]);
        assert!(earlier_sessions(&store, Uuid::now_v7()).is_empty(), "another thread's sessions are its own");
    }

    #[test]
    fn a_notice_of_another_provider_with_the_key_is_not_a_switch() {
        let store = Store::open_in_memory().unwrap();
        let other = thread(&store, ProviderKind::ClaudeCode);
        note_switch(&store, other, Some(Uuid::now_v7()), Some(&switch("a", "b"))).unwrap();
        assert!(earlier_sessions(&store, other).is_empty());
        let omp = thread(&store, ProviderKind::Omp);
        note_switch(&store, omp, None, Some(&switch("a", "b"))).unwrap();
        assert_eq!(earlier_sessions(&store, omp), ["a"], "omp is Pi's fork and switches the same way");
    }

    #[test]
    fn session_owners_ignore_stored_switches_of_a_thread_that_left_pi() {
        let store = Store::open_in_memory().unwrap();
        let pi = thread(&store, ProviderKind::Pi);
        let moved = thread(&store, ProviderKind::ClaudeCode);
        for id in [pi, moved] {
            store
                .meta_set(
                    &key(id),
                    &serde_json::to_string(&Switches { earlier: vec!["old".into()], turn: None, checkpointed: None }).unwrap(),
                )
                .unwrap();
        }
        let threads = store.threads_list(None, true).unwrap();
        let owners = session_owners(&store, &threads);
        let held = |id: ThreadId| owners.iter().any(|((_, _, session), owner)| session == "old" && *owner == id);
        assert!(held(pi), "a Pi thread still owns the sessions it left");
        assert!(!held(moved), "a thread of another provider keeps no old Pi ids");
    }

    #[test]
    fn picker_owners_include_archives_and_history_with_exact_store_provider_and_account() {
        let store = Store::open_in_memory().unwrap();
        let archived = thread(&store, ProviderKind::Pi);
        let moved = thread(&store, ProviderKind::Codex);
        let other = thread(&store, ProviderKind::Pi);
        note_switch(&store, archived, None, Some(&switch("earlier", "current"))).unwrap();
        note_switch(&store, other, None, Some(&switch("other-earlier", "current"))).unwrap();
        store.meta_set(&key(moved), r#"{"earlier":["moved-pi"]}"#).unwrap();
        let mut archived_row = store.thread_get(archived).unwrap().unwrap();
        archived_row.pinned = true;
        archived_row.status = ThreadStatus::Archived;
        store.thread_upsert(&archived_row).unwrap();
        let mut other_row = store.thread_get(other).unwrap().unwrap();
        other_row.provider.instance = "other".into();
        store.thread_upsert(&other_row).unwrap();
        store
            .meta_set(
                &format!("cleared_sessions:{moved}"),
                &json!([[ProviderInstance::default_for(ProviderKind::Pi), "cleared"], [other_row.provider, "other-cleared"]]).to_string(),
            )
            .unwrap();
        store.meta_set(&format!("cleared_sessions:{archived}"), "not json").unwrap();
        let empty = Store::open_in_memory().unwrap();
        let ids = ["current", "earlier", "cleared", "other-earlier", "other-cleared", "moved-pi", "unknown"];
        let mut sessions: Vec<_> = ids
            .into_iter()
            .map(|id| SavedSession {
                provider: ProviderKind::Pi,
                id: id.into(),
                title: id.into(),
                cwd: archived_row.cwd.clone(),
                updated_at: archived_row.updated_at,
                model: None,
                thread_id: None,
            })
            .collect();
        let expected = session_owners(&store, &store.threads_list(None, true).unwrap());
        for instance in ["default", "other"] {
            mark_imported(&store, ProviderKind::Pi, instance, &mut sessions).unwrap();
            for session in &sessions {
                assert_eq!(session.thread_id, expected.get(&(session.provider, instance.into(), session.id.clone())).copied());
            }
            assert_eq!(sessions[0].thread_id, Some(if instance == "default" { archived } else { other }));
        }
        store.project_delete(archived_row.project_id).unwrap();
        mark_imported(&store, ProviderKind::Pi, "default", &mut sessions).unwrap();
        assert_eq!(sessions.iter().filter_map(|s| s.thread_id).collect::<Vec<_>>(), [moved]);
        mark_imported(&empty, ProviderKind::Pi, "default", &mut sessions).unwrap();
        assert!(sessions.iter().all(|s| s.thread_id.is_none()));
        mark_imported(&store, ProviderKind::Pi, "default", &mut []).unwrap();
    }

    #[test]
    fn a_thread_of_another_provider_is_never_refused_a_rewind() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::ClaudeCode);
        // A stale record under the thread's key (the thread was Pi's once, or a bad notice slipped in).
        let turns: Vec<Checkpoint> = (0..4).map(|_| checkpoint(thread, Uuid::now_v7())).collect();
        store
            .meta_set(
                &key(thread),
                &serde_json::to_string(&Switches { earlier: vec!["a".into()], turn: Some(turns[3].turn_id), checkpointed: None }).unwrap(),
            )
            .unwrap();
        for index in 0..turns.len() {
            ensure_rewindable(&store, thread, &turns, index).unwrap();
        }
    }

    #[test]
    fn the_list_stays_small() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::Pi);
        for n in 0..40 {
            note_switch(&store, thread, None, Some(&switch(&format!("s{n}"), &format!("s{}", n + 1)))).unwrap();
        }
        let earlier = earlier_sessions(&store, thread);
        assert_eq!(earlier.len(), MAX_EARLIER_SESSIONS);
        assert_eq!(earlier.last().unwrap(), "s39");
    }

    #[test]
    fn rewinding_across_a_switch_is_refused_with_what_to_do() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::Pi);
        let turns: Vec<Checkpoint> = (0..5).map(|_| checkpoint(thread, Uuid::now_v7())).collect();
        // Nothing switched: every turn can be rewound to.
        for index in 0..turns.len() {
            ensure_rewindable(&store, thread, &turns, index).unwrap();
        }
        // Turn 3 ended in a new session.
        note_switch(&store, thread, Some(turns[3].turn_id), Some(&switch("old", "new"))).unwrap();
        for index in [1, 2] {
            let error = ensure_rewindable(&store, thread, &turns, index).unwrap_err().to_string();
            assert_eq!(error, REFUSED);
        }
        // The first turn starts over; the switching turn and later ones are in the new session.
        for index in [0, 3, 4] {
            ensure_rewindable(&store, thread, &turns, index).unwrap();
        }
    }

    #[test]
    fn a_switch_outside_any_turn_does_not_lift_an_earlier_guard() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::Pi);
        let turns: Vec<Checkpoint> = (0..5).map(|_| checkpoint(thread, Uuid::now_v7())).collect();
        for turn in &turns[..4] {
            store.checkpoint_upsert(turn).unwrap();
        }
        note_switch(&store, thread, Some(turns[2].turn_id), Some(&switch("old", "mid"))).unwrap();
        // A context refresh moved the thread again with no turn to name.
        note_switch(&store, thread, None, Some(&switch("mid", "new"))).unwrap();
        for index in [1, 2, 3] {
            let error = ensure_rewindable(&store, thread, &turns, index).unwrap_err().to_string();
            assert_eq!(error, REFUSED, "turn {index} is in a session the thread left");
        }
        for index in [0, 4] {
            ensure_rewindable(&store, thread, &turns, index).unwrap();
        }
    }

    #[test]
    fn a_first_switch_outside_any_turn_guards_every_checkpointed_turn() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&store, ProviderKind::Pi);
        let turns: Vec<Checkpoint> = (0..4).map(|_| checkpoint(thread, Uuid::now_v7())).collect();
        for turn in &turns[..3] {
            store.checkpoint_upsert(turn).unwrap();
        }
        note_switch(&store, thread, None, Some(&switch("old", "new"))).unwrap();
        for index in [1, 2] {
            assert_eq!(ensure_rewindable(&store, thread, &turns, index).unwrap_err().to_string(), REFUSED);
        }
        // The first turn starts over, and the turn after the switch is in the new session.
        for index in [0, 3] {
            ensure_rewindable(&store, thread, &turns, index).unwrap();
        }
    }
}
