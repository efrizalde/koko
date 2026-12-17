//! Schedules (#297) and their runs. The scheduler in the daemon owns the timing; this module keeps the rows
//! and makes claiming a due time atomic.

use anyhow::Result;
use chrono::{DateTime, SecondsFormat, Utc};
use koko_protocol::{
    MovedThreadTarget, Schedule, ScheduleDraft, ScheduleId, ScheduleProposal, ScheduleRepoSource, ScheduleRun, ScheduleRunId,
    ScheduleRunOutcome, ThreadId,
};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use crate::{Store, other, parse_time, parse_uuid};

/// A fixed-width UTC time, so stored times also sort as text.
fn ts(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn outcome_str(outcome: ScheduleRunOutcome) -> &'static str {
    match outcome {
        ScheduleRunOutcome::Starting => "starting",
        ScheduleRunOutcome::Started => "started",
        ScheduleRunOutcome::Skipped => "skipped",
        ScheduleRunOutcome::Succeeded => "succeeded",
        ScheduleRunOutcome::Failed => "failed",
    }
}

/// What claiming a run needs besides the run itself.
#[derive(Debug, Clone)]
pub struct ScheduleClaim {
    /// The due time the caller read. The claim fails when `next_run_at` moved on since (another claim, an
    /// edit, a pause). `None` for Run now, which leaves the timing alone.
    pub expected_due: Option<DateTime<Utc>>,
    /// The next due time after this claim.
    pub next_run_at: Option<DateTime<Utc>>,
    /// The message id the run sends, fixed now so that finishing it after a restart sends nothing twice.
    pub message_id: Uuid,
}

const COLUMNS: &str = "id, config, enabled, next_run_at, thread_id, thread_machine_id, created_at, updated_at, paused_reason, moved_thread, repo, \
     proposal, seen_at";

fn read_schedule(c: &Connection, r: &rusqlite::Row<'_>) -> rusqlite::Result<Schedule> {
    let id: ScheduleId = parse_uuid(r.get(0)?)?;
    let draft: ScheduleDraft = serde_json::from_str(&r.get::<_, String>(1)?).map_err(other)?;
    let last_run = c
        .query_row(
            "SELECT run FROM schedule_runs WHERE schedule_id = ?1 ORDER BY started_at DESC, id DESC LIMIT 1",
            [id.to_string()],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .map(|json| serde_json::from_str::<ScheduleRun>(&json).map_err(other))
        .transpose()?;
    // Failed runs since a person last opened it (#106), counting only failures no later run has
    // superseded: a run that started, succeeded, skipped, or is still starting after a failure means
    // the schedule recovered (or is rerunning), so the older failure no longer counts as a current
    // error. A failure with no such later run is unresolved and still counts, seen or not.
    let seen_at: Option<String> = r.get(12)?;
    let unseen_failed_runs: u32 = c.query_row(
        "SELECT COUNT(*) FROM schedule_runs f
         WHERE f.schedule_id = ?1 AND f.outcome = 'failed' AND (?2 IS NULL OR f.started_at > ?2)
           AND NOT EXISTS (
             SELECT 1 FROM schedule_runs s
             WHERE s.schedule_id = f.schedule_id AND s.id != f.id
               AND s.outcome IN ('starting', 'started', 'succeeded', 'skipped')
               AND (s.started_at > f.started_at OR (s.started_at = f.started_at AND s.id > f.id))
           )",
        params![id.to_string(), seen_at],
        |r| r.get(0),
    )?;
    Ok(Schedule {
        id,
        name: draft.name,
        prompt: draft.prompt,
        pre_run_check: draft.pre_run_check,
        script: draft.script,
        project_id: draft.project_id,
        provider: draft.provider,
        model: draft.model,
        effort: draft.effort,
        permission_mode: draft.permission_mode,
        machine: draft.machine,
        timing: draft.timing,
        time_zone: draft.time_zone,
        thread_policy: draft.thread_policy,
        delivery: draft.delivery,
        missed: draft.missed,
        enabled: r.get::<_, i64>(2)? != 0,
        next_run_at: r.get::<_, Option<String>>(3)?.map(parse_time).transpose()?,
        thread_id: r.get::<_, Option<String>>(4)?.map(parse_uuid).transpose()?,
        thread_machine_id: r.get(5)?,
        last_run,
        created_at: parse_time(r.get(6)?)?,
        updated_at: parse_time(r.get(7)?)?,
        home_machine_id: String::new(),
        paused_reason: r.get(8)?,
        waiting_reason: None,
        moved_thread: r
            .get::<_, Option<String>>(9)?
            .map(|json| serde_json::from_str::<MovedThreadTarget>(&json).map_err(other))
            .transpose()?,
        repo: r.get::<_, Option<String>>(10)?.map(|json| serde_json::from_str::<ScheduleRepoSource>(&json).map_err(other)).transpose()?,
        proposal: r.get::<_, Option<String>>(11)?.map(|json| serde_json::from_str::<ScheduleProposal>(&json).map_err(other)).transpose()?,
        unseen_failed_runs,
    })
}

/// The `repo`, `repo_key`, `runnable` and `proposal` columns of a schedule.
type GateColumns = (Option<String>, Option<String>, i64, Option<String>);

/// The gate columns of a schedule. A shared schedule (#300) and an agent's proposal (#106) are runnable only while a
/// person approved their current content.
fn gate_columns(schedule: &Schedule) -> Result<GateColumns> {
    let (repo, repo_key, repo_ok) = match &schedule.repo {
        Some(repo) => (Some(serde_json::to_string(repo)?), Some(repo.key.clone()), repo.approved()),
        None => (None, None, true),
    };
    let proposal_ok = schedule.proposal.as_ref().is_none_or(ScheduleProposal::approved);
    let proposal = schedule.proposal.as_ref().map(serde_json::to_string).transpose()?;
    Ok((repo, repo_key, (repo_ok && proposal_ok) as i64, proposal))
}

fn config_json(schedule: &Schedule) -> Result<String> {
    let mut draft = schedule.draft();
    // `enabled` lives in its column.
    draft.enabled = true;
    Ok(serde_json::to_string(&draft)?)
}

impl Store {
    pub fn schedule_insert(&self, schedule: &Schedule) -> Result<()> {
        let (repo, repo_key, runnable, proposal) = gate_columns(schedule)?;
        self.with(|c| {
            c.execute(
                "INSERT INTO schedules(id, project_id, config, enabled, next_run_at, thread_id, thread_machine_id, created_at, updated_at, paused_reason, moved_thread, repo, repo_key, runnable, proposal)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    schedule.id.to_string(),
                    schedule.project_id.to_string(),
                    config_json(schedule)?,
                    schedule.enabled as i64,
                    schedule.next_run_at.map(ts),
                    schedule.thread_id.map(|id| id.to_string()),
                    schedule.thread_machine_id,
                    ts(schedule.created_at),
                    ts(schedule.updated_at),
                    schedule.paused_reason,
                    schedule.moved_thread.as_ref().map(serde_json::to_string).transpose()?,
                    repo,
                    repo_key,
                    runnable,
                    proposal,
                ],
            )?;
            Ok(())
        })
    }

    /// Write what a person changed: the settings, `enabled`, `next_run_at` and the kept thread.
    pub fn schedule_save(&self, schedule: &Schedule) -> Result<bool> {
        let (repo, repo_key, runnable, proposal) = gate_columns(schedule)?;
        self.with(|c| {
            let changed = c.execute(
                "UPDATE schedules SET project_id = ?2, config = ?3, enabled = ?4, next_run_at = ?5, thread_id = ?6,
                        thread_machine_id = ?7, updated_at = ?8, paused_reason = ?9, moved_thread = ?10, repo = ?11,
                        repo_key = ?12, runnable = ?13, proposal = ?14
                 WHERE id = ?1",
                params![
                    schedule.id.to_string(),
                    schedule.project_id.to_string(),
                    config_json(schedule)?,
                    schedule.enabled as i64,
                    schedule.next_run_at.map(ts),
                    schedule.thread_id.map(|id| id.to_string()),
                    schedule.thread_machine_id,
                    ts(schedule.updated_at),
                    schedule.paused_reason,
                    schedule.moved_thread.as_ref().map(serde_json::to_string).transpose()?,
                    repo,
                    repo_key,
                    runnable,
                    proposal,
                ],
            )?;
            Ok(changed == 1)
        })
    }

    pub fn schedule_get(&self, id: ScheduleId) -> Result<Option<Schedule>> {
        self.with(|c| {
            Ok(c.query_row(&format!("SELECT {COLUMNS} FROM schedules WHERE id = ?1"), [id.to_string()], |r| read_schedule(c, r))
                .optional()?)
        })
    }

    /// Every schedule, oldest first, or one project's.
    pub fn schedules_list(&self, project_id: Option<Uuid>) -> Result<Vec<Schedule>> {
        self.with(|c| {
            let mut statement =
                c.prepare(&format!("SELECT {COLUMNS} FROM schedules WHERE ?1 IS NULL OR project_id = ?1 ORDER BY created_at, id"))?;
            let rows = statement.query_map([project_id.map(|id| id.to_string())], |r| read_schedule(c, r))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// Store a schedule another machine handed over, with its runs, in one transaction. A copy stored under the same
    /// id before (a repeated hand-over) is replaced, runs included.
    pub fn schedule_adopt(&self, schedule: &Schedule, runs: &[ScheduleRun]) -> Result<()> {
        let (repo, repo_key, runnable, proposal) = gate_columns(schedule)?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute("DELETE FROM schedules WHERE id = ?1", [schedule.id.to_string()])?;
            tx.execute(
                "INSERT INTO schedules(id, project_id, config, enabled, next_run_at, thread_id, thread_machine_id, created_at, updated_at, paused_reason, moved_thread, repo, repo_key, runnable, proposal)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    schedule.id.to_string(),
                    schedule.project_id.to_string(),
                    config_json(schedule)?,
                    schedule.enabled as i64,
                    schedule.next_run_at.map(ts),
                    schedule.thread_id.map(|id| id.to_string()),
                    schedule.thread_machine_id,
                    ts(schedule.created_at),
                    ts(schedule.updated_at),
                    schedule.paused_reason,
                    schedule.moved_thread.as_ref().map(serde_json::to_string).transpose()?,
                    repo,
                    repo_key,
                    runnable,
                    proposal,
                ],
            )?;
            for run in runs.iter().filter(|run| run.schedule_id == schedule.id) {
                // The message id only finishes a run a restart cut off, and a handed-over run has started already.
                tx.execute(
                    "INSERT OR IGNORE INTO schedule_runs(id, schedule_id, due_at, message_id, outcome, started_at, run)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        run.id.to_string(),
                        run.schedule_id.to_string(),
                        run.due_at.map(ts),
                        Uuid::now_v7().to_string(),
                        outcome_str(run.outcome),
                        ts(run.started_at),
                        serde_json::to_string(run)?,
                    ],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// A person opened the schedule: its failed runs so far are seen (#106).
    pub fn schedule_mark_seen(&self, id: ScheduleId, at: DateTime<Utc>) -> Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE schedules SET seen_at = ?2 WHERE id = ?1", params![id.to_string(), ts(at)])? == 1))
    }

    /// A person discarded a proposal from this thread (#106): its agent proposes no more unless asked to.
    pub fn schedule_proposal_declined(&self, thread_id: ThreadId, at: DateTime<Utc>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO schedule_proposal_declines(thread_id, declined_at) VALUES (?1, ?2)
                 ON CONFLICT(thread_id) DO UPDATE SET declined_at = excluded.declined_at",
                params![thread_id.to_string(), ts(at)],
            )?;
            Ok(())
        })
    }

    /// Whether a person discarded a proposal from this thread before.
    pub fn schedule_proposals_declined(&self, thread_id: ThreadId) -> Result<bool> {
        self.with(|c| {
            Ok(c.query_row("SELECT 1 FROM schedule_proposal_declines WHERE thread_id = ?1", [thread_id.to_string()], |_| Ok(()))
                .optional()?
                .is_some())
        })
    }

    pub fn schedule_delete(&self, id: ScheduleId) -> Result<bool> {
        self.with(|c| Ok(c.execute("DELETE FROM schedules WHERE id = ?1", [id.to_string()])? == 1))
    }

    /// Record a run and move the schedule to its next due time, in one transaction. Returns `false`, and
    /// writes nothing, when the schedule is gone, paused, has moved past `expected_due`, already has a run
    /// for that due time, or is a shared schedule not approved for its current content (#300; Run now too).
    pub fn schedule_claim(&self, run: &ScheduleRun, claim: &ScheduleClaim) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let moved = match claim.expected_due {
                Some(due) => tx.execute(
                    "UPDATE schedules SET next_run_at = ?3 WHERE id = ?1 AND enabled = 1 AND runnable = 1 AND next_run_at = ?2",
                    params![run.schedule_id.to_string(), ts(due), claim.next_run_at.map(ts)],
                )?,
                None => tx.execute("UPDATE schedules SET id = id WHERE id = ?1 AND runnable = 1", [run.schedule_id.to_string()])?,
            };
            if moved != 1 {
                return Ok(false);
            }
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO schedule_runs(id, schedule_id, due_at, message_id, outcome, started_at, run)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    run.id.to_string(),
                    run.schedule_id.to_string(),
                    run.due_at.map(ts),
                    claim.message_id.to_string(),
                    outcome_str(run.outcome),
                    ts(run.started_at),
                    serde_json::to_string(run)?,
                ],
            )?;
            if inserted != 1 {
                return Ok(false);
            }
            tx.commit()?;
            Ok(true)
        })
    }

    /// Write a run's outcome, machine and thread.
    pub fn schedule_run_update(&self, run: &ScheduleRun) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE schedule_runs SET outcome = ?2, run = ?3 WHERE id = ?1",
                params![run.id.to_string(), outcome_str(run.outcome), serde_json::to_string(run)?],
            )?;
            Ok(())
        })
    }

    /// Keep `thread_id` (on `machine_id`, empty for this one) as the thread later runs continue. Writes only while
    /// the row is the one the run read (`read_at` is its `updated_at`): an edit made during the run (another
    /// project, machine or thread mode) is not undone. Returns whether it was written.
    pub fn schedule_keep_thread(
        &self,
        id: ScheduleId,
        thread_id: Option<ThreadId>,
        machine_id: &str,
        read_at: DateTime<Utc>,
    ) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET thread_id = ?2, thread_machine_id = ?3 WHERE id = ?1 AND updated_at = ?4",
                params![id.to_string(), thread_id.map(|id| id.to_string()), machine_id, ts(read_at)],
            )? == 1)
        })
    }

    /// Pause a schedule because its kept thread moved: `enabled` off, no next due time, the reason and where
    /// the thread went recorded. Writes only while the row is the one the run read (`read_at` is its
    /// `updated_at`), as `schedule_keep_thread` does: an edit made during the run wins. Returns whether it
    /// was written.
    pub fn schedule_pause_moved(
        &self,
        id: ScheduleId,
        reason: &str,
        moved_thread: Option<&MovedThreadTarget>,
        read_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?2, moved_thread = ?3, updated_at = ?5
                 WHERE id = ?1 AND updated_at = ?4",
                params![id.to_string(), reason, moved_thread.map(serde_json::to_string).transpose()?, ts(read_at), ts(now),],
            )? == 1)
        })
    }

    /// Pause a schedule the daemon stopped on its own (#460: two runs in a row needed permission nobody
    /// answered): `enabled` off, no next due time, the reason recorded. Writes only while it is still
    /// enabled, so a pause or edit a person made during the run is not overwritten. The schedule and its
    /// run history stay. Returns whether it was written.
    pub fn schedule_pause(&self, id: ScheduleId, reason: &str, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?2, moved_thread = NULL, updated_at = ?3
                 WHERE id = ?1 AND enabled = 1",
                params![id.to_string(), reason, ts(now)],
            )? == 1)
        })
    }

    /// Point the kept thread at `thread_id` on `machine_id` (or at none, for a new kept thread) and clear
    /// the moved-thread pause. Returns whether the schedule was there.
    pub fn schedule_repoint(&self, id: ScheduleId, thread_id: Option<ThreadId>, machine_id: &str, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET thread_id = ?2, thread_machine_id = ?3, paused_reason = NULL, moved_thread = NULL, updated_at = ?4
                 WHERE id = ?1",
                params![id.to_string(), thread_id.map(|id| id.to_string()), machine_id, ts(now)],
            )? == 1)
        })
    }

    pub fn schedule_run_get(&self, id: ScheduleRunId) -> Result<Option<ScheduleRun>> {
        self.with(|c| {
            c.query_row("SELECT run FROM schedule_runs WHERE id = ?1", [id.to_string()], |r| r.get::<_, String>(0))
                .optional()?
                .map(|json| Ok(serde_json::from_str(&json)?))
                .transpose()
        })
    }

    /// A schedule's runs, newest first.
    pub fn schedule_runs(&self, id: ScheduleId, limit: u32) -> Result<Vec<ScheduleRun>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT run FROM schedule_runs WHERE schedule_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2")?;
            let rows = statement.query_map(params![id.to_string(), limit], |r| r.get::<_, String>(0))?;
            rows.map(|json| Ok(serde_json::from_str(&json?)?)).collect()
        })
    }

    /// Runs occupying a run slot on this machine (#299): claimed and starting, or started and not yet
    /// ended. A started run whose machine does not report how it ends (its reason says so) frees its slot
    /// at once, since its end can never be known here.
    pub fn schedule_active_run_count(&self) -> Result<usize> {
        self.with(|c| {
            let count: i64 = c.query_row(
                "SELECT COUNT(*) FROM schedule_runs WHERE outcome = 'starting'
                 OR (outcome = 'started' AND json_extract(run, '$.ended_at') IS NULL
                     AND COALESCE(json_extract(run, '$.reason'), '') NOT LIKE 'Result not reported%')",
                [],
                |r| r.get(0),
            )?;
            Ok(count.max(0) as usize)
        })
    }

    /// Set the next due time of a finish-relative schedule whose run just ended (#299), only while it is
    /// still enabled and has no due time: a pause, a resume or a timing edit during the run wins.
    pub fn schedule_next_after_finish(&self, id: ScheduleId, next: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1 AND enabled = 1 AND next_run_at IS NULL",
                params![id.to_string(), ts(next)],
            )? == 1)
        })
    }

    /// Undo a claim whose launch was never accepted (#299): drop the run and put its due time back, in one
    /// transaction, only while the schedule is still enabled with no due time. Returns whether it did.
    pub fn schedule_restore_due(&self, run_id: ScheduleRunId, schedule_id: ScheduleId, due: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let restored = tx.execute(
                "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1 AND enabled = 1 AND next_run_at IS NULL",
                params![schedule_id.to_string(), ts(due)],
            )?;
            if restored != 1 {
                return Ok(false);
            }
            tx.execute(
                "DELETE FROM schedule_runs WHERE id = ?1 AND schedule_id = ?2",
                params![run_id.to_string(), schedule_id.to_string()],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Runs a daemon claimed but did not finish starting, with their message ids.
    pub fn schedule_runs_starting(&self) -> Result<Vec<(ScheduleRun, Uuid)>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT run, message_id FROM schedule_runs WHERE outcome = 'starting' ORDER BY started_at")?;
            let rows = statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.map(|row| {
                let (json, message_id) = row?;
                Ok((serde_json::from_str(&json)?, message_id.parse()?))
            })
            .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema;
    use koko_protocol::*;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn the_schedules_migration_applies_to_an_existing_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        schema::migrate_to(&conn, schema::migration_count() - 1).unwrap();
        conn.execute("INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES ('p', 'n', '/x', 1, 'a', 'a')", [])
            .unwrap();
        schema::migrate(&conn).unwrap();
        assert_eq!(conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(), schema::migration_count() as i64);
        conn.execute(
            "INSERT INTO schedules(id, project_id, config, enabled, created_at, updated_at) VALUES ('s', 'p', '{}', 1, 'a', 'a')",
            [],
        )
        .unwrap();
        // Deleting the project takes its schedules with it.
        conn.execute("DELETE FROM projects WHERE id = 'p'", []).unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM schedules", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        schema::migrate(&conn).unwrap();
    }

    #[test]
    fn a_due_time_is_claimed_once() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-schedules', 0, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let due = at("2026-11-29T10:00:00Z");
        let schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Nightly".into(),
            prompt: "Check CI".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "10:00".into() },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::RunOnce,
            enabled: true,
            next_run_at: Some(due),
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: due,
            updated_at: due,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let run = |id| ScheduleRun {
            id,
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: None,
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(at("2026-11-30T10:00:00Z")), message_id: Uuid::now_v7() };
        assert!(store.schedule_claim(&run(Uuid::now_v7()), &claim).unwrap());
        // The same due time again (a second loop pass, a restart that read the old row) claims nothing.
        assert!(!store.schedule_claim(&run(Uuid::now_v7()), &claim).unwrap());
        let stored = store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(stored.next_run_at, Some(at("2026-11-30T10:00:00Z")));
        assert_eq!(stored.last_run.unwrap().outcome, ScheduleRunOutcome::Starting);
        assert_eq!(store.schedule_runs_starting().unwrap().len(), 1);
        assert_eq!(stored.name, "Nightly");
        // A run binds its thread only to the row it read: an edit saved since then wins.
        let thread = Uuid::now_v7();
        assert!(!store.schedule_keep_thread(schedule.id, Some(thread), "", due - chrono::Duration::seconds(1)).unwrap());
        assert!(store.schedule_keep_thread(schedule.id, Some(thread), "", due).unwrap());
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().thread_id, Some(thread));
        // Pausing for a moved thread writes only to the row the run read, and records where the thread went.
        let target = MovedThreadTarget { thread_id: Uuid::now_v7(), machine_id: "peer-1".into(), machine_name: "fedora".into() };
        assert!(!store.schedule_pause_moved(schedule.id, "moved", Some(&target), due - chrono::Duration::seconds(1), due).unwrap());
        assert!(store.schedule_pause_moved(schedule.id, "moved", Some(&target), due, due).unwrap());
        let paused = store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(!paused.enabled && paused.next_run_at.is_none());
        assert_eq!(paused.paused_reason.as_deref(), Some("moved"));
        assert_eq!(paused.moved_thread, Some(target.clone()));
        // Re-pointing at the moved thread clears the pause and keeps the thread binding.
        assert!(store.schedule_repoint(schedule.id, Some(target.thread_id), "peer-1", due).unwrap());
        let repointed = store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(repointed.thread_id, Some(target.thread_id));
        assert_eq!(repointed.thread_machine_id, "peer-1");
        assert!(repointed.paused_reason.is_none() && repointed.moved_thread.is_none());
        assert!(!repointed.enabled, "re-pointing alone does not resume");
        // A daemon pause (#460) writes only while enabled, so a person's own pause is never overwritten,
        // and it keeps the schedule row (and so its history).
        assert!(!store.schedule_pause(schedule.id, "blocks", due).unwrap(), "already paused");
        let mut resumed = repointed.clone();
        resumed.enabled = true;
        resumed.next_run_at = Some(due);
        store.schedule_save(&resumed).unwrap();
        assert!(store.schedule_pause(schedule.id, "blocks", due).unwrap());
        let blocked = store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(!blocked.enabled && blocked.next_run_at.is_none());
        assert_eq!(blocked.paused_reason.as_deref(), Some("blocks"));
        assert!(!store.schedule_pause(schedule.id, "again", due).unwrap());
    }

    #[test]
    fn a_shared_schedule_claims_nothing_until_its_content_is_approved() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-shared', 1, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let due = at("2026-12-01T02:00:00Z");
        let mut schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Nightly".into(),
            prompt: "Run the checks".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "02:00".into() },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::Skip,
            // Even a row that says enabled with a due time (an older daemon, a bug) can't run unapproved.
            enabled: true,
            next_run_at: Some(due),
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: due,
            updated_at: due,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: Some(ScheduleRepoSource {
                key: "nightly".into(),
                content_hash: "aa".into(),
                approved_hash: None,
                retired_at: None,
                problem: None,
            }),
        };
        store.schedule_insert(&schedule).unwrap();
        let run = || ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: None,
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: None, message_id: Uuid::now_v7() };
        let now_claim = ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
        assert!(!store.schedule_claim(&run(), &claim).unwrap(), "never approved");
        assert!(!store.schedule_claim(&run(), &now_claim).unwrap(), "Run now is held too");
        // Approved for other content (the entry changed since): still nothing.
        schedule.repo.as_mut().unwrap().approved_hash = Some("bb".into());
        store.schedule_save(&schedule).unwrap();
        assert!(!store.schedule_claim(&run(), &claim).unwrap());
        // A second row for the same key in the same project is refused.
        let twin = Schedule { id: Uuid::now_v7(), ..schedule.clone() };
        assert!(store.schedule_insert(&twin).is_err());
        // Approved for exactly this content: it runs.
        schedule.repo.as_mut().unwrap().approved_hash = Some("aa".into());
        store.schedule_save(&schedule).unwrap();
        let stored = store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(stored.repo.as_ref().unwrap().state(), ScheduleRepoState::Approved);
        assert!(store.schedule_claim(&run(), &claim).unwrap());
        // Retired: its history stays, and it never runs again.
        schedule.repo.as_mut().unwrap().retired_at = Some(due);
        store.schedule_save(&schedule).unwrap();
        assert!(!store.schedule_claim(&run(), &now_claim).unwrap());
        assert_eq!(store.schedule_runs(schedule.id, 10).unwrap().len(), 1);
    }
    #[test]
    fn an_agent_proposal_claims_nothing_until_approved_and_counts_unseen_failures() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-proposal', 1, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let due = at("2026-12-01T02:00:00Z");
        let thread_id = Uuid::now_v7();
        let mut schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Open PRs".into(),
            prompt: "Summarize open PRs".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "02:00".into() },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::Skip,
            enabled: true,
            next_run_at: Some(due),
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: due,
            updated_at: due,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            proposal: Some(ScheduleProposal { thread_id, proposed_at: due, revision: 1, content_hash: "aa".into(), approved_hash: None }),
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let run = |outcome| ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Manual,
            started_at: Utc::now(),
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: None,
            outcome,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let now_claim = || ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
        assert!(!store.schedule_claim(&run(ScheduleRunOutcome::Starting), &now_claim()).unwrap(), "a proposal is inert");
        // Approved for exactly its content: it runs; a later revision is held again.
        schedule.proposal.as_mut().unwrap().approved_hash = Some("aa".into());
        store.schedule_save(&schedule).unwrap();
        let failed = run(ScheduleRunOutcome::Starting);
        assert!(store.schedule_claim(&failed, &now_claim()).unwrap());
        store.schedule_run_update(&ScheduleRun { outcome: ScheduleRunOutcome::Failed, ..failed }).unwrap();
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().unseen_failed_runs, 1);
        assert!(store.schedule_mark_seen(schedule.id, Utc::now() + chrono::Duration::seconds(1)).unwrap());
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().unseen_failed_runs, 0);
        schedule.proposal.as_mut().unwrap().content_hash = "bb".into();
        store.schedule_save(&schedule).unwrap();
        assert!(!store.schedule_claim(&run(ScheduleRunOutcome::Starting), &now_claim()).unwrap(), "a new revision waits");
        assert_eq!(store.schedule_runs(schedule.id, 10).unwrap().len(), 1, "history stays across revisions");
        // A discarded proposal is remembered for its thread.
        assert!(!store.schedule_proposals_declined(thread_id).unwrap());
        store.schedule_proposal_declined(thread_id, due).unwrap();
        store.schedule_proposal_declined(thread_id, due).unwrap();
        assert!(store.schedule_proposals_declined(thread_id).unwrap());
    }

    #[test]
    fn a_later_run_supersedes_unseen_schedule_failures() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-superseded', 0, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let base = at("2026-12-01T02:00:00Z");
        let schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Nightly".into(),
            prompt: "Run the checks".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "02:00".into() },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::Skip,
            enabled: true,
            next_run_at: Some(base),
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: base,
            updated_at: base,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let record = |minute: i64, outcome: ScheduleRunOutcome| {
            let run = ScheduleRun {
                id: Uuid::now_v7(),
                schedule_id: schedule.id,
                due_at: None,
                occurrences: 1,
                trigger: ScheduleRunTrigger::Scheduled,
                started_at: base + chrono::Duration::minutes(minute),
                machine_id: String::new(),
                machine_name: String::new(),
                thread_id: None,
                outcome: ScheduleRunOutcome::Starting,
                queued: false,
                reason: None,
                late_note: None,
                after_sleep: false,
                ended_at: None,
                check_output: None,
                output: None,
            };
            let claim = ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
            assert!(store.schedule_claim(&run, &claim).unwrap());
            store.schedule_run_update(&ScheduleRun { outcome, ended_at: Some(run.started_at), ..run }).unwrap();
        };
        let unseen = || store.schedule_get(schedule.id).unwrap().unwrap().unseen_failed_runs;
        // Unresolved failures count, however many pile up unseen.
        record(0, ScheduleRunOutcome::Failed);
        record(1, ScheduleRunOutcome::Failed);
        assert_eq!(unseen(), 2);
        // A later successful run supersedes both: the schedule recovered.
        record(2, ScheduleRunOutcome::Succeeded);
        assert_eq!(unseen(), 0);
        // A new failure after that recovery is current again, and counts alone.
        record(3, ScheduleRunOutcome::Failed);
        assert_eq!(unseen(), 1);
        // A later run that started (its turn completed) supersedes it too.
        record(4, ScheduleRunOutcome::Started);
        assert_eq!(unseen(), 0);
        // Seen timing is unchanged: a failure after the mark counts until superseded or seen.
        assert!(store.schedule_mark_seen(schedule.id, base + chrono::Duration::minutes(5)).unwrap());
        record(6, ScheduleRunOutcome::Failed);
        assert_eq!(unseen(), 1);
        record(7, ScheduleRunOutcome::Skipped);
        assert_eq!(unseen(), 0);
    }
}
