//! The mutating-request ledger: one row per client-minted command id, so a
//! resent request replays its original outcome instead of running twice.
//!
//! A row is written as `running` before the handler starts and finished
//! with the outcome after it. Only a hash of the request is kept, never the
//! params, so a credential-bearing request leaves no payload behind. The
//! outcome is kept verbatim (the daemon redacts secret-shaped fields first)
//! until retention evicts it: eviction drops the outcome but keeps a
//! tombstone row, so a later resend is refused as outcome-unknown instead
//! of running again. Tombstones are bounded too; past that bound an id is
//! forgotten entirely. Create-style outcomes are evicted last, so a resent
//! create keeps returning the entity it made.

use anyhow::Result;
use chrono::{Duration, Utc};
use rusqlite::{OptionalExtension, params};

use crate::Store;

/// Finished outcomes kept before the oldest non-create ones are evicted.
pub const COMMAND_LEDGER_OUTCOME_CAP: usize = 20_000;
/// Tombstones (evicted and unknown rows) kept before the oldest are
/// forgotten. Finished rows are bounded by the outcome cap instead.
pub const COMMAND_LEDGER_ROW_CAP: usize = 100_000;
/// A finished non-create outcome older than this is evicted on the next
/// claim. Create outcomes get three times as long.
pub const COMMAND_LEDGER_RETENTION_DAYS: i64 = 30;

/// What claiming a command id found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandClaim {
    /// No row existed. The caller owns the run and must finish or abandon it.
    Claimed,
    /// The request already finished. Replay this outcome JSON as-is.
    Replay(String),
    /// The id was already used for a different request.
    Conflict,
    /// The request may have run (still recorded running with nobody running
    /// it, died mid-flight, or its outcome was evicted). Never run it again.
    OutcomeUnknown,
    /// The ticket this answers was already settled by another caller.
    AlreadyResolved,
}

impl Store {
    /// Claim `command_id` for `principal`, or report what a resend should
    /// get. `fingerprint` hashes the method and params; `subject` names an
    /// approval or question ticket for answer methods, so a second answerer
    /// is told already-resolved and the same answerer replays the first ok.
    pub fn command_claim(
        &self,
        principal: &str,
        command_id: &str,
        method: &str,
        fingerprint: &str,
        subject: Option<&str>,
        create_style: bool,
    ) -> Result<CommandClaim> {
        self.with(|c| {
            let now = Utc::now();
            // Age eviction first, so a resend past retention is refused
            // rather than replayed or rerun.
            c.execute(
                "UPDATE command_ledger SET state = 'evicted', outcome = NULL
                 WHERE state = 'done' AND finished_at IS NOT NULL AND finished_at < ?1
                   AND (create_style = 0 OR finished_at < ?2)",
                params![
                    (now - Duration::days(COMMAND_LEDGER_RETENTION_DAYS)).to_rfc3339(),
                    (now - Duration::days(COMMAND_LEDGER_RETENTION_DAYS * 3)).to_rfc3339()
                ],
            )?;
            let existing: Option<(String, String, Option<String>)> = c
                .query_row(
                    "SELECT fingerprint, state, outcome FROM command_ledger WHERE principal = ?1 AND command_id = ?2",
                    params![principal, command_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((seen_fingerprint, state, outcome)) = existing {
                if seen_fingerprint != fingerprint {
                    return Ok(CommandClaim::Conflict);
                }
                return Ok(match (state.as_str(), outcome) {
                    ("done", Some(outcome)) => CommandClaim::Replay(outcome),
                    // Running with no live runner (the daemon checks its
                    // in-flight map first), unknown, or evicted.
                    _ => CommandClaim::OutcomeUnknown,
                });
            }
            if let Some(subject) = subject {
                // An evicted outcome is still a settled ticket: its
                // tombstone keeps the subject, so a second answerer is
                // refused and the first answerer hears outcome-unknown
                // instead of answering again.
                let settled: Option<(String, Option<String>)> = c
                    .query_row(
                        "SELECT principal, outcome FROM command_ledger
                         WHERE subject = ?1 AND state IN ('done', 'evicted') ORDER BY finished_at LIMIT 1",
                        params![subject],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((answerer, outcome)) = settled {
                    if answerer != principal {
                        return Ok(CommandClaim::AlreadyResolved);
                    }
                    return Ok(match outcome {
                        Some(outcome) => CommandClaim::Replay(outcome),
                        None => CommandClaim::OutcomeUnknown,
                    });
                }
            }
            c.execute(
                "INSERT INTO command_ledger(principal, command_id, method, fingerprint, subject, create_style, state, outcome, created_at, finished_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', NULL, ?7, NULL)",
                params![principal, command_id, method, fingerprint, subject, i64::from(create_style), now.to_rfc3339()],
            )?;
            Ok(CommandClaim::Claimed)
        })
    }

    /// Record the finished outcome and evict past the retention caps.
    /// `outcome` is `None` when it is too large to keep: the row becomes a
    /// tombstone at once, so a resend is refused instead of rerun.
    pub fn command_finish(&self, principal: &str, command_id: &str, outcome: Option<&str>) -> Result<()> {
        self.command_finish_with_caps(principal, command_id, outcome, COMMAND_LEDGER_OUTCOME_CAP, COMMAND_LEDGER_ROW_CAP)
    }

    pub(crate) fn command_finish_with_caps(
        &self,
        principal: &str,
        command_id: &str,
        outcome: Option<&str>,
        outcome_cap: usize,
        row_cap: usize,
    ) -> Result<()> {
        self.with(|c| {
            let now = Utc::now().to_rfc3339();
            match outcome {
                Some(outcome) => c.execute(
                    "UPDATE command_ledger SET state = 'done', outcome = ?3, finished_at = ?4
                     WHERE principal = ?1 AND command_id = ?2 AND state = 'running'",
                    params![principal, command_id, outcome, now],
                )?,
                None => c.execute(
                    "UPDATE command_ledger SET state = 'evicted', outcome = NULL, finished_at = ?3
                     WHERE principal = ?1 AND command_id = ?2 AND state = 'running'",
                    params![principal, command_id, now],
                )?,
            };
            // Evict oldest finished outcomes past the cap, non-create first.
            // The row stays as a tombstone: fingerprint and subject remain,
            // so a resend is refused and a second answerer still hears
            // already-resolved.
            c.execute(
                "UPDATE command_ledger SET state = 'evicted', outcome = NULL
                 WHERE state = 'done' AND rowid NOT IN (
                     SELECT rowid FROM command_ledger WHERE state = 'done'
                     ORDER BY create_style DESC, finished_at DESC LIMIT ?1
                 )",
                params![outcome_cap as i64],
            )?;
            // Forget the oldest tombstones past the row cap. Running and
            // finished rows are never forgotten here.
            c.execute(
                "DELETE FROM command_ledger WHERE state IN ('evicted', 'unknown') AND rowid NOT IN (
                     SELECT rowid FROM command_ledger WHERE state IN ('evicted', 'unknown')
                     ORDER BY created_at DESC LIMIT ?1
                 )",
                params![row_cap as i64],
            )?;
            Ok(())
        })
    }

    /// The handler died or was cancelled mid-flight: whether its effect
    /// landed is unknown, so the id must never run again.
    pub fn command_abandon(&self, principal: &str, command_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE command_ledger SET state = 'unknown', finished_at = ?3
                 WHERE principal = ?1 AND command_id = ?2 AND state = 'running'",
                params![principal, command_id, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// Whether a row exists for this id. Tests use it to prove a refused
    /// malformed id left no record.
    pub fn command_recorded(&self, principal: &str, command_id: &str) -> Result<bool> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM command_ledger WHERE principal = ?1 AND command_id = ?2",
                params![principal, command_id],
                |r| r.get::<_, i64>(0),
            )? > 0)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(store: &Store, principal: &str, id: &str, fingerprint: &str) -> CommandClaim {
        store.command_claim(principal, id, "threads.create", fingerprint, None, true).unwrap()
    }

    #[test]
    fn a_resend_replays_and_a_different_request_conflicts() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(claim(&store, "alice", "cmd-1", "fp-a"), CommandClaim::Claimed);
        // Still running with nobody running it: never rerun.
        assert_eq!(claim(&store, "alice", "cmd-1", "fp-a"), CommandClaim::OutcomeUnknown);
        store.command_finish("alice", "cmd-1", Some(r#"{"result":{"id":"t1"}}"#)).unwrap();
        assert_eq!(claim(&store, "alice", "cmd-1", "fp-a"), CommandClaim::Replay(r#"{"result":{"id":"t1"}}"#.into()));
        assert_eq!(claim(&store, "alice", "cmd-1", "fp-b"), CommandClaim::Conflict);
        // Another caller has its own namespace for the same id.
        assert_eq!(claim(&store, "bob", "cmd-1", "fp-a"), CommandClaim::Claimed);
    }

    #[test]
    fn an_abandoned_or_evicted_id_never_runs_again() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(claim(&store, "alice", "cmd-1", "fp"), CommandClaim::Claimed);
        store.command_abandon("alice", "cmd-1").unwrap();
        assert_eq!(claim(&store, "alice", "cmd-1", "fp"), CommandClaim::OutcomeUnknown);

        // Eviction past a tiny outcome cap tombstones the oldest first.
        for id in ["cmd-2", "cmd-3"] {
            assert_eq!(claim(&store, "alice", id, "fp"), CommandClaim::Claimed);
            store.command_finish_with_caps("alice", id, Some("{}"), 1, 100).unwrap();
        }
        assert_eq!(claim(&store, "alice", "cmd-2", "fp"), CommandClaim::OutcomeUnknown, "evicted");
        assert_eq!(claim(&store, "alice", "cmd-3", "fp"), CommandClaim::Replay("{}".into()));
        assert_eq!(claim(&store, "alice", "cmd-2", "other"), CommandClaim::Conflict, "tombstone keeps the fingerprint");
    }

    #[test]
    fn create_outcomes_are_evicted_last() {
        let store = Store::open_in_memory().unwrap();
        store.command_claim("alice", "create-1", "threads.create", "fp", None, true).unwrap();
        store.command_finish_with_caps("alice", "create-1", Some(r#"{"result":{"id":"t1"}}"#), 10, 100).unwrap();
        store.command_claim("alice", "update-1", "threads.update", "fp", None, false).unwrap();
        // Cap of one finished outcome: the newer update is evicted, the
        // older create keeps its entity.
        store.command_finish_with_caps("alice", "update-1", Some("{}"), 1, 100).unwrap();
        assert_eq!(claim(&store, "alice", "create-1", "fp"), CommandClaim::Replay(r#"{"result":{"id":"t1"}}"#.into()));
        assert_eq!(store.command_claim("alice", "update-1", "threads.update", "fp", None, false).unwrap(), CommandClaim::OutcomeUnknown);
    }

    #[test]
    fn a_finished_create_replays_after_a_restart() {
        let dir = std::env::temp_dir().join(format!("koko-ledger-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.sqlite");
        {
            let store = Store::open(&path).unwrap();
            assert_eq!(claim(&store, "alice", "cmd-1", "fp"), CommandClaim::Claimed);
            store.command_finish("alice", "cmd-1", Some(r#"{"result":{"id":"t1"}}"#)).unwrap();
            // A second command was still running when the daemon stopped.
            assert_eq!(claim(&store, "alice", "cmd-2", "fp"), CommandClaim::Claimed);
        }
        let store = Store::open(&path).unwrap();
        assert_eq!(
            claim(&store, "alice", "cmd-1", "fp"),
            CommandClaim::Replay(r#"{"result":{"id":"t1"}}"#.into()),
            "the created entity comes back after a restart, nothing new is created"
        );
        assert_eq!(claim(&store, "alice", "cmd-2", "fp"), CommandClaim::OutcomeUnknown, "interrupted mid-flight");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_evicted_answer_still_blocks_a_second_answerer() {
        let store = Store::open_in_memory().unwrap();
        let subject = Some("approvals.respond:ticket-2");
        store.command_claim("alice", "cmd-1", "approvals.respond", "fp-a", subject, false).unwrap();
        // An outcome too large to keep tombstones the row at once.
        store.command_finish("alice", "cmd-1", None).unwrap();
        assert_eq!(
            store.command_claim("bob", "cmd-2", "approvals.respond", "fp-b", subject, false).unwrap(),
            CommandClaim::AlreadyResolved,
            "the evicted tombstone still names the settled ticket"
        );
        assert_eq!(
            store.command_claim("alice", "cmd-3", "approvals.respond", "fp-a", subject, false).unwrap(),
            CommandClaim::OutcomeUnknown,
            "the first answerer must not answer again once the outcome is gone"
        );
    }

    #[test]
    fn a_second_answerer_is_already_resolved_and_the_first_replays() {
        let store = Store::open_in_memory().unwrap();
        let subject = Some("approvals.respond:ticket-1");
        store.command_claim("alice", "cmd-1", "approvals.respond", "fp-a", subject, false).unwrap();
        store.command_finish("alice", "cmd-1", Some(r#"{"result":{}}"#)).unwrap();
        assert_eq!(
            store.command_claim("bob", "cmd-2", "approvals.respond", "fp-b", subject, false).unwrap(),
            CommandClaim::AlreadyResolved
        );
        assert_eq!(
            store.command_claim("alice", "cmd-3", "approvals.respond", "fp-a", subject, false).unwrap(),
            CommandClaim::Replay(r#"{"result":{}}"#.into()),
            "the same answerer replaying gets the original ok"
        );
    }
}
