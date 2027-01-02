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

/// What finishing a run does to its schedule's blocked-run count (#460). The count lives in `meta`
/// under a key the daemon owns; the store only needs the key and, for a block, when to pause.
#[derive(Debug, Clone, Copy)]
pub enum ScheduleRunBlockEffect<'a> {
    /// Neither a success nor a permission block: the count stands.
    Keep,
    /// A successful run: the count starts over.
    Clear { key: &'a str },
    /// An unattended permission block: count it, and pause the schedule once the count reaches
    /// `pause_after`, recording `paused_reason` on it.
    Count { key: &'a str, pause_after: u32, paused_reason: &'a str, now: DateTime<Utc> },
}

/// How [`Store::schedule_run_finish`] landed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScheduleRunFinish {
    /// The run result was written. `false` means a stale or repeated writer: the stored run had
    /// already ended another way, and nothing in the transaction was kept.
    pub written: bool,
    /// The blocked-run count after this run (0 unless the effect counted a block).
    pub blocks: u32,
    /// This run paused the schedule.
    pub paused: bool,
}

const COLUMNS: &str = "id, config, enabled, next_run_at, thread_id, thread_machine_id, created_at, updated_at, paused_reason, moved_thread, repo, \
     proposal, seen_at, cleanup_after";

/// A finished one-time schedule that needs nobody (#1523), as SQL over a `schedules` row. Every run counts, not
/// only the latest: an older run still going keeps the schedule, and an unseen failure does too.
const CLEANUP_ELIGIBLE: &str = "enabled = 1 AND next_run_at IS NULL AND repo IS NULL
     AND json_extract(config, '$.timing.kind') = 'once'
     AND (proposal IS NULL OR (COALESCE(json_extract(proposal, '$.content_hash'), '') <> ''
          AND json_extract(proposal, '$.approved_hash') = json_extract(proposal, '$.content_hash')))
     AND NOT EXISTS (
       SELECT 1 FROM schedule_runs active
       WHERE active.schedule_id = schedules.id AND active.outcome NOT IN ('skipped', 'failed')
         AND json_extract(active.run, '$.ended_at') IS NULL
     )
     AND NOT EXISTS (
       SELECT 1 FROM schedule_runs f
       WHERE f.schedule_id = schedules.id AND f.outcome = 'failed'
         AND (schedules.seen_at IS NULL OR f.started_at > schedules.seen_at)
         AND NOT EXISTS (
           SELECT 1 FROM schedule_runs newer
           WHERE newer.schedule_id = f.schedule_id AND newer.id != f.id
             AND newer.outcome IN ('starting', 'started', 'succeeded', 'skipped')
             AND (newer.started_at > f.started_at OR (newer.started_at = f.started_at AND newer.id > f.id))
         )
     )";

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
        .and_then(|json| match serde_json::from_str::<ScheduleRun>(&json) {
            Ok(run) => Some(run),
            Err(error) => {
                // A damaged last run must not hide the schedule itself.
                tracing::warn!(target: "koko::store", id = %id, %error, "skipped a schedule last run that could not be read");
                None
            }
        });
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
        cleanup_at: r.get::<_, Option<String>>(13)?.map(parse_time).transpose()?,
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
        self.schedule_save_clearing(schedule, None)
    }

    /// [`Store::schedule_save`], and clear a `meta` key in the same transaction: a manual resume
    /// starts the permission-block count over (#460), and a restart between the save and the clear
    /// must not leave the old count to pause the schedule again after one more block.
    pub fn schedule_save_and_clear_meta(&self, schedule: &Schedule, key: &str) -> Result<bool> {
        self.schedule_save_clearing(schedule, Some(key))
    }

    fn schedule_save_clearing(&self, schedule: &Schedule, clear_key: Option<&str>) -> Result<bool> {
        let (repo, repo_key, runnable, proposal) = gate_columns(schedule)?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                "UPDATE schedules SET project_id = ?2, config = ?3, enabled = ?4, next_run_at = ?5, thread_id = ?6,
                        thread_machine_id = ?7, updated_at = ?8, paused_reason = ?9, moved_thread = ?10, repo = ?11,
                        repo_key = ?12, runnable = ?13, proposal = ?14, cleanup_after = NULL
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
            if changed != 1 {
                return Ok(false);
            }
            if let Some(key) = clear_key {
                tx.execute("DELETE FROM meta WHERE key = ?1", [key])?;
            }
            tx.commit()?;
            Ok(true)
        })
    }

    pub fn schedule_get(&self, id: ScheduleId) -> Result<Option<Schedule>> {
        self.with(|c| {
            Ok(c.query_row(&format!("SELECT {COLUMNS} FROM schedules WHERE id = ?1"), [id.to_string()], |r| read_schedule(c, r))
                .optional()?)
        })
    }

    /// Every schedule, oldest first, or one project's. One record that no
    /// longer decodes is skipped and logged by row id, so it cannot hide
    /// every other schedule from the scheduler. Database errors still
    /// surface; only the damaged record is isolated.
    pub fn schedules_list(&self, project_id: Option<Uuid>) -> Result<Vec<Schedule>> {
        self.with(|c| {
            let mut statement =
                c.prepare(&format!("SELECT {COLUMNS} FROM schedules WHERE ?1 IS NULL OR project_id = ?1 ORDER BY created_at, id"))?;
            let rows = statement
                .query_map([project_id.map(|id| id.to_string())], |r| Ok((r.get::<_, String>(0)?, read_schedule(c, r))))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut schedules = Vec::with_capacity(rows.len());
            for (id, row) in rows {
                match row {
                    Ok(schedule) => schedules.push(schedule),
                    Err(rusqlite::Error::FromSqlConversionFailure(_, _, error)) => {
                        tracing::warn!(target: "koko::store", id = %id, %error, "skipped a schedule record that could not be read");
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            Ok(schedules)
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

    /// Persist the cleanup date the first time a finished one-time schedule is eligible (#1523). The row must
    /// still be the one the caller read (`expected_updated_at`) and still eligible in this transaction, so an
    /// edit, pause, run claim or unseen failure that landed first leaves it unanchored for a later pass.
    pub fn schedule_cleanup_anchor(
        &self,
        id: ScheduleId,
        expected_updated_at: DateTime<Utc>,
        cleanup_after: DateTime<Utc>,
    ) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                &format!(
                    "UPDATE schedules SET cleanup_after = ?3
                     WHERE id = ?1 AND updated_at = ?2 AND cleanup_after IS NULL AND {CLEANUP_ELIGIBLE}"
                ),
                params![id.to_string(), ts(expected_updated_at), ts(cleanup_after)],
            )?;
            if changed != 1 {
                return Ok(false);
            }
            tx.commit()?;
            Ok(true)
        })
    }

    /// Remove a schedule whose cleanup date has passed (#1523), only while the row is exactly the one selected:
    /// same `updated_at`, same persisted cleanup date, and still eligible, all checked in the deleting
    /// transaction. Any edit, pause, run or new need for a person since selection aborts the delete cleanly.
    /// Threads are untouched; run history goes with the schedule by cascade.
    pub fn schedule_cleanup_delete(
        &self,
        id: ScheduleId,
        expected_updated_at: DateTime<Utc>,
        cleanup_after: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                &format!(
                    "DELETE FROM schedules
                     WHERE id = ?1 AND updated_at = ?2 AND cleanup_after = ?3 AND cleanup_after <= ?4
                       AND {CLEANUP_ELIGIBLE}"
                ),
                params![id.to_string(), ts(expected_updated_at), ts(cleanup_after), ts(now)],
            )?;
            if changed != 1 {
                return Ok(false);
            }
            tx.commit()?;
            Ok(true)
        })
    }

    /// Remove a schedule only while it is still the row the caller read and no run of it is still going. A
    /// completed one-time schedule is spent this way, so an edit or an older run still going wins over the
    /// delete instead of being removed under it.
    pub fn schedule_delete_if_unchanged(
        &self,
        id: ScheduleId,
        expected_updated_at: DateTime<Utc>,
        expected_cleanup_after: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let changed = tx.execute(
                "DELETE FROM schedules
                 WHERE id = ?1 AND updated_at = ?2 AND cleanup_after IS ?3
                   AND NOT EXISTS (
                     SELECT 1 FROM schedule_runs active
                     WHERE active.schedule_id = schedules.id AND active.outcome NOT IN ('skipped', 'failed')
                       AND json_extract(active.run, '$.ended_at') IS NULL
                   )",
                params![id.to_string(), ts(expected_updated_at), expected_cleanup_after.map(ts)],
            )?;
            if changed != 1 {
                return Ok(false);
            }
            tx.commit()?;
            Ok(true)
        })
    }

    /// Record a run and move the schedule to its next due time, in one transaction. Returns `false`, and
    /// writes nothing, when the schedule is gone, paused, has moved past `expected_due`, already has a run
    /// for that due time, or is a shared schedule not approved for its current content (#300; Run now too).
    pub fn schedule_claim(&self, run: &ScheduleRun, claim: &ScheduleClaim) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let moved = match claim.expected_due {
                Some(due) => tx.execute(
                    "UPDATE schedules SET next_run_at = ?3, cleanup_after = NULL WHERE id = ?1 AND enabled = 1 AND runnable = 1 AND next_run_at = ?2",
                    params![run.schedule_id.to_string(), ts(due), claim.next_run_at.map(ts)],
                )?,
                None => tx.execute("UPDATE schedules SET cleanup_after = NULL WHERE id = ?1 AND runnable = 1", [run.schedule_id.to_string()])?,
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

    /// Write a run's outcome, machine and thread. A run that has already ended keeps its result:
    /// only a writer carrying that same end (the launch filling in what it learned) may still
    /// write, so a stale copy cannot resurrect a finished run or overwrite its reason (#460).
    /// Returns whether it was written.
    pub fn schedule_run_update(&self, run: &ScheduleRun) -> Result<bool> {
        self.with(|c| {
            let changed = c.execute(
                "UPDATE schedule_runs SET outcome = ?2, run = ?3 WHERE id = ?1
                 AND (json_extract(run, '$.ended_at') IS NULL
                      OR json_extract(run, '$.ended_at') = json_extract(?3, '$.ended_at'))",
                params![run.id.to_string(), outcome_str(run.outcome), serde_json::to_string(run)?],
            )?;
            Ok(changed == 1)
        })
    }

    /// Finish a run and apply its permission-block effect in one transaction (#460): the run
    /// result carrying its reason, the blocked-run count, and the pause itself commit together,
    /// so a restart between counting and recording cannot lose the notice, double-count a block,
    /// or leave a schedule running that should have paused. The count and pause are written
    /// first and the result last, so a result write that is rejected rolls them back with it.
    ///
    /// The result write requires the expected run status: still `starting` or `started` with no
    /// end recorded, or the same end already recorded (a writer filling in that end). Anything
    /// else is a stale or repeated writer and the whole transaction is dropped.
    pub fn schedule_run_finish(&self, run: &ScheduleRun, effect: ScheduleRunBlockEffect<'_>) -> Result<ScheduleRunFinish> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let (mut blocks, mut paused) = (0, false);
            match effect {
                ScheduleRunBlockEffect::Keep => {}
                ScheduleRunBlockEffect::Clear { key } => {
                    tx.execute("DELETE FROM meta WHERE key = ?1", [key])?;
                }
                ScheduleRunBlockEffect::Count { key, pause_after, paused_reason, now } => {
                    let current: Option<String> = tx.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()?;
                    blocks = current.and_then(|value| value.parse::<u32>().ok()).unwrap_or(0).saturating_add(1);
                    tx.execute(
                        "INSERT INTO meta(key, value) VALUES (?1, ?2)
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![key, blocks.to_string()],
                    )?;
                    if blocks >= pause_after {
                        // Only while still enabled: a pause or edit a person made during the run
                        // is not overwritten. The schedule and its run history stay.
                        paused = tx.execute(
                            "UPDATE schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?2,
                                    moved_thread = NULL, updated_at = ?3, cleanup_after = NULL
                             WHERE id = ?1 AND enabled = 1",
                            params![run.schedule_id.to_string(), paused_reason, ts(now)],
                        )? == 1;
                    }
                }
            }
            let changed = tx.execute(
                "UPDATE schedule_runs SET outcome = ?2, run = ?3 WHERE id = ?1
                 AND ((outcome IN ('starting', 'started') AND json_extract(run, '$.ended_at') IS NULL)
                      OR json_extract(run, '$.ended_at') = json_extract(?3, '$.ended_at'))",
                params![run.id.to_string(), outcome_str(run.outcome), serde_json::to_string(run)?],
            )?;
            if changed != 1 {
                // Stale or repeated: dropping the transaction keeps the count and pause out too.
                return Ok(ScheduleRunFinish { written: false, blocks: 0, paused: false });
            }
            tx.commit()?;
            Ok(ScheduleRunFinish { written: true, blocks, paused })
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
                "UPDATE schedules SET thread_id = ?2, thread_machine_id = ?3, cleanup_after = NULL WHERE id = ?1 AND updated_at = ?4",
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
                "UPDATE schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?2, moved_thread = ?3, updated_at = ?5,
                        cleanup_after = NULL
                 WHERE id = ?1 AND updated_at = ?4",
                params![id.to_string(), reason, moved_thread.map(serde_json::to_string).transpose()?, ts(read_at), ts(now),],
            )? == 1)
        })
    }

    /// Point the kept thread at `thread_id` on `machine_id` (or at none, for a new kept thread) and clear
    /// the moved-thread pause. Returns whether the schedule was there.
    pub fn schedule_repoint(&self, id: ScheduleId, thread_id: Option<ThreadId>, machine_id: &str, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET thread_id = ?2, thread_machine_id = ?3, paused_reason = NULL, moved_thread = NULL, updated_at = ?4,
                        cleanup_after = NULL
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

    /// A schedule's runs, newest first. A run record that no longer
    /// decodes is skipped and logged by row id instead of hiding the rest.
    pub fn schedule_runs(&self, id: ScheduleId, limit: u32) -> Result<Vec<ScheduleRun>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT id, run FROM schedule_runs WHERE schedule_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2")?;
            let rows = statement
                .query_map(params![id.to_string(), limit], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut runs = Vec::with_capacity(rows.len());
            for (run_id, json) in rows {
                match serde_json::from_str(&json) {
                    Ok(run) => runs.push(run),
                    Err(error) => {
                        tracing::warn!(target: "koko::store", id = %run_id, %error, "skipped a schedule run record that could not be read");
                    }
                }
            }
            Ok(runs)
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
                "UPDATE schedules SET next_run_at = ?2, cleanup_after = NULL WHERE id = ?1 AND enabled = 1 AND next_run_at IS NULL",
                params![id.to_string(), ts(next)],
            )? == 1)
        })
    }

    /// Move a stored due time the timing itself would never produce (written
    /// under a clock that was ahead) back to the recalculated one, only while
    /// the row is still the one that was read (`expected_updated_at`) and
    /// still runnable: a pause or an edit in between wins, even one that
    /// lands on the same due time, and an unapproved row stays inert.
    pub fn schedule_recalculate_next(
        &self,
        id: ScheduleId,
        expected: DateTime<Utc>,
        expected_updated_at: DateTime<Utc>,
        next: DateTime<Utc>,
    ) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE schedules SET next_run_at = ?3, cleanup_after = NULL
                 WHERE id = ?1 AND enabled = 1 AND runnable = 1 AND next_run_at = ?2 AND updated_at = ?4",
                params![id.to_string(), ts(expected), ts(next), ts(expected_updated_at)],
            )? == 1)
        })
    }

    /// Runs a daemon claimed but did not finish starting, with their message
    /// ids. A record that no longer decodes is skipped and logged by row id,
    /// so restart recovery still settles every other starting run.
    pub fn schedule_runs_starting(&self) -> Result<Vec<(ScheduleRun, Uuid)>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT id, run, message_id FROM schedule_runs WHERE outcome = 'starting' ORDER BY started_at")?;
            let rows = statement
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut starting = Vec::with_capacity(rows.len());
            for (run_id, json, message_id) in rows {
                match (serde_json::from_str::<ScheduleRun>(&json), message_id.parse::<Uuid>()) {
                    (Ok(run), Ok(message_id)) => starting.push((run, message_id)),
                    (Err(error), _) => {
                        tracing::warn!(target: "koko::store", id = %run_id, %error, "skipped a starting schedule run record that could not be read");
                    }
                    (_, Err(error)) => {
                        tracing::warn!(target: "koko::store", id = %run_id, %error, "skipped a starting schedule run record that could not be read");
                    }
                }
            }
            Ok(starting)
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
    fn cleanup_anchor_is_cleared_by_edit_pause_and_run_and_delete_aborts_when_the_row_changed() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-cleanup', 0, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let old = at("2026-11-01T08:00:00Z");
        let schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Once".into(),
            prompt: "Check once".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Once { at: at("2026-11-01T09:00:00Z") },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::Skip,
            enabled: true,
            next_run_at: None,
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: old,
            updated_at: old,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let cleanup = at("2026-12-08T00:00:00Z");
        assert!(store.schedule_cleanup_anchor(schedule.id, old, cleanup).unwrap());
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at, Some(cleanup));

        // An edit between selection and deletion clears the anchor and aborts the conditional delete.
        let edited = Schedule { prompt: "Edited".into(), updated_at: at("2026-12-07T00:00:00Z"), ..schedule.clone() };
        assert!(store.schedule_save(&edited).unwrap());
        assert!(store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at.is_none());
        assert!(!store.schedule_cleanup_delete(schedule.id, old, cleanup, cleanup).unwrap());
        assert!(store.schedule_get(schedule.id).unwrap().is_some());

        // A pause clears it too, and a paused schedule cannot be anchored.
        assert!(store.schedule_cleanup_anchor(schedule.id, edited.updated_at, cleanup).unwrap());
        let paused = Schedule { enabled: false, updated_at: at("2026-12-07T01:00:00Z"), ..edited.clone() };
        assert!(store.schedule_save(&paused).unwrap());
        assert!(store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at.is_none());
        assert!(!store.schedule_cleanup_anchor(schedule.id, paused.updated_at, cleanup).unwrap());

        // Resuming can anchor again; claiming a run clears the date before the run starts.
        let resumed = Schedule { enabled: true, updated_at: at("2026-12-07T02:00:00Z"), ..paused.clone() };
        assert!(store.schedule_save(&resumed).unwrap());
        assert!(store.schedule_cleanup_anchor(schedule.id, resumed.updated_at, cleanup).unwrap());
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Manual,
            started_at: at("2026-12-07T03:00:00Z"),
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
        assert!(store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at.is_none());
        assert!(!store.schedule_cleanup_anchor(schedule.id, resumed.updated_at, cleanup).unwrap(), "a run is going");

        // Even after that run ends, an older run still going blocks both cleanup and the spent delete.
        let mut ended = run.clone();
        ended.outcome = ScheduleRunOutcome::Succeeded;
        ended.ended_at = Some(at("2026-12-07T03:30:00Z"));
        assert!(store.schedule_run_update(&ended).unwrap());
        let older = ScheduleRun {
            id: Uuid::now_v7(),
            started_at: at("2026-12-07T02:30:00Z"),
            outcome: ScheduleRunOutcome::Started,
            ended_at: None,
            ..run.clone()
        };
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO schedule_runs(id, schedule_id, due_at, message_id, outcome, started_at, run)
                     VALUES (?1, ?2, NULL, ?3, 'started', ?4, ?5)",
                    rusqlite::params![
                        older.id.to_string(),
                        schedule.id.to_string(),
                        Uuid::now_v7().to_string(),
                        ts(older.started_at),
                        serde_json::to_string(&older)?
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        assert!(!store.schedule_cleanup_anchor(schedule.id, resumed.updated_at, cleanup).unwrap());
        assert!(!store.schedule_delete_if_unchanged(schedule.id, resumed.updated_at, None).unwrap());
        assert!(store.schedule_get(schedule.id).unwrap().is_some());
    }

    #[test]
    fn recalculating_a_due_time_loses_to_a_pause_a_same_due_edit_and_an_unapproved_row() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-recalc', 0, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let read_at = at("2026-11-29T10:00:00Z");
        let stored = at("2026-12-29T09:00:00Z");
        let recalculated = at("2026-11-30T09:00:00Z");
        let schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Daily".into(),
            prompt: "Check CI".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "09:00".into() },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::RunOnce,
            enabled: true,
            next_run_at: Some(stored),
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: read_at,
            updated_at: read_at,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let recalculate =
            |expected_updated_at| store.schedule_recalculate_next(schedule.id, stored, expected_updated_at, recalculated).unwrap();

        // A pause after the read wins, even keeping the same due time, and a
        // paused row refuses the move outright.
        let paused = Schedule { enabled: false, updated_at: at("2026-11-29T11:00:00Z"), ..schedule.clone() };
        assert!(store.schedule_save(&paused).unwrap());
        assert!(!recalculate(read_at), "the pause landed after the read");
        assert!(!recalculate(paused.updated_at), "a paused row is not moved");
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(stored));

        // An edit after the read wins even when it lands on the same due
        // time: the timing became one-time picked at exactly the stored
        // instant, so only the row version tells the rows apart.
        let resumed = Schedule { enabled: true, updated_at: at("2026-11-29T12:00:00Z"), ..paused.clone() };
        assert!(store.schedule_save(&resumed).unwrap());
        let edited = Schedule { timing: ScheduleTiming::Once { at: stored }, updated_at: at("2026-11-29T13:00:00Z"), ..resumed.clone() };
        assert!(store.schedule_save(&edited).unwrap());
        assert!(!recalculate(resumed.updated_at), "the same-due-time edit landed after the read");
        let kept = store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(kept.next_run_at, Some(stored), "the picked time stays");
        assert_eq!(kept.timing, ScheduleTiming::Once { at: stored });

        // An unapproved row is inert: even the exact row that was read is
        // not moved until a person approves its content.
        let proposal = ScheduleProposal {
            thread_id: Uuid::now_v7(),
            proposed_at: read_at,
            revision: 1,
            content_hash: "aa".into(),
            approved_hash: None,
        };
        let unapproved = Schedule {
            timing: ScheduleTiming::Daily { time: "09:00".into() },
            proposal: Some(proposal.clone()),
            updated_at: at("2026-11-29T14:00:00Z"),
            ..edited.clone()
        };
        assert!(store.schedule_save(&unapproved).unwrap());
        assert!(!recalculate(unapproved.updated_at), "an unapproved row stays inert");
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(stored));

        // Approved for exactly its content, the same move lands.
        let approved = Schedule {
            proposal: Some(ScheduleProposal { approved_hash: Some("aa".into()), ..proposal }),
            updated_at: at("2026-11-29T15:00:00Z"),
            ..unapproved.clone()
        };
        assert!(store.schedule_save(&approved).unwrap());
        assert!(recalculate(approved.updated_at));
        assert_eq!(store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(recalculated));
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
            cleanup_at: None,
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
            cleanup_at: None,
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
            cleanup_at: None,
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
            cleanup_at: None,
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

    #[test]
    fn a_blocked_run_result_count_and_pause_commit_together() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-atomic', 0, 'a', 'a')",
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
            cleanup_at: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let key = format!("schedule_permission_blocks:{}", schedule.id);
        let claim_run = |minute: i64| {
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
            run
        };
        let count = |now| ScheduleRunBlockEffect::Count { key: &key, pause_after: 2, paused_reason: "Paused after two blocks.", now };
        let stored_schedule = || store.schedule_get(schedule.id).unwrap().unwrap();
        let stored_count = || store.meta_get(&key).unwrap();

        // The first block: result, reason, and count land together; no pause yet.
        let first = claim_run(0);
        let blocked = ScheduleRun {
            outcome: ScheduleRunOutcome::Failed,
            reason: Some("This scheduled run needed permission for Bash.".into()),
            ended_at: Some(base + chrono::Duration::minutes(1)),
            ..first.clone()
        };
        let finish = store.schedule_run_finish(&blocked, count(base)).unwrap();
        assert_eq!(finish, ScheduleRunFinish { written: true, blocks: 1, paused: false });
        assert_eq!(stored_count().as_deref(), Some("1"));
        assert!(stored_schedule().enabled);
        assert_eq!(store.schedule_run_get(first.id).unwrap().unwrap().reason, blocked.reason);

        // A repeated or stale writer changes nothing: no second count, no overwritten result.
        let stale =
            ScheduleRun { reason: Some("a different end".into()), ended_at: Some(base + chrono::Duration::minutes(2)), ..blocked.clone() };
        assert!(!store.schedule_run_finish(&stale, count(base)).unwrap().written);
        assert_eq!(stored_count().as_deref(), Some("1"));
        assert_eq!(store.schedule_run_get(first.id).unwrap().unwrap().reason, blocked.reason);
        let resurrect = ScheduleRun { outcome: ScheduleRunOutcome::Started, reason: None, ended_at: None, ..first.clone() };
        assert!(!store.schedule_run_update(&resurrect).unwrap(), "a stale copy cannot resurrect a finished run");
        assert_eq!(store.schedule_run_get(first.id).unwrap().unwrap().outcome, ScheduleRunOutcome::Failed);

        // Reading the schedule patches only its seen mark: the failure result and pause state stand.
        assert!(store.schedule_mark_seen(schedule.id, base + chrono::Duration::minutes(3)).unwrap());
        assert_eq!(stored_schedule().unseen_failed_runs, 0);
        assert!(stored_schedule().enabled && stored_schedule().paused_reason.is_none());
        assert_eq!(store.schedule_run_get(first.id).unwrap().unwrap().reason, blocked.reason);

        // A trigger rejecting the result write rolls the count and the pause back with it: this
        // second block would pause, so all three writes are in flight when the notice is refused.
        let second = claim_run(4);
        store
            .with(|c| {
                c.execute_batch(
                    "CREATE TRIGGER reject_notice BEFORE UPDATE ON schedule_runs
                     WHEN NEW.run LIKE '%reject-notice%'
                     BEGIN SELECT RAISE(ABORT, 'notice rejected'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let refused = ScheduleRun {
            outcome: ScheduleRunOutcome::Failed,
            reason: Some("reject-notice".into()),
            ended_at: Some(base + chrono::Duration::minutes(5)),
            ..second.clone()
        };
        assert!(store.schedule_run_finish(&refused, count(base)).is_err());
        assert_eq!(stored_count().as_deref(), Some("1"), "the count rolled back");
        assert!(stored_schedule().enabled && stored_schedule().paused_reason.is_none(), "the pause rolled back");
        let second_stored = store.schedule_run_get(second.id).unwrap().unwrap();
        assert_eq!(second_stored.outcome, ScheduleRunOutcome::Starting);
        assert!(second_stored.ended_at.is_none() && second_stored.reason.is_none());
        store.with(|c| Ok(c.execute_batch("DROP TRIGGER reject_notice;")?)).unwrap();

        // The same block without the trigger: count reaches two and the schedule pauses, history kept.
        let blocked = ScheduleRun { reason: Some("This scheduled run needed permission for Bash.".into()), ..refused };
        let finish = store.schedule_run_finish(&blocked, count(base)).unwrap();
        assert_eq!(finish, ScheduleRunFinish { written: true, blocks: 2, paused: true });
        let paused = stored_schedule();
        assert!(!paused.enabled && paused.next_run_at.is_none());
        assert_eq!(paused.paused_reason.as_deref(), Some("Paused after two blocks."));
        assert_eq!(store.schedule_runs(schedule.id, 10).unwrap().len(), 2, "pausing keeps the history");

        // A manual resume clears the count in the same transaction as the save; a rejected clear
        // rolls the save back too, so the schedule cannot come back with the old count attached.
        store
            .with(|c| {
                c.execute_batch(
                    "CREATE TRIGGER reject_clear BEFORE DELETE ON meta
                     BEGIN SELECT RAISE(ABORT, 'clear rejected'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        let resumed = Schedule { enabled: true, next_run_at: Some(base), paused_reason: None, ..paused.clone() };
        assert!(store.schedule_save_and_clear_meta(&resumed, &key).is_err());
        assert!(!stored_schedule().enabled, "the resume rolled back with the clear");
        assert_eq!(stored_count().as_deref(), Some("2"));
        store.with(|c| Ok(c.execute_batch("DROP TRIGGER reject_clear;")?)).unwrap();
        assert!(store.schedule_save_and_clear_meta(&resumed, &key).unwrap());
        assert!(stored_schedule().enabled && stored_schedule().paused_reason.is_none());
        assert_eq!(stored_count(), None);

        // A successful run clears the count with its result.
        store.meta_set(&key, "1").unwrap();
        let third = claim_run(6);
        let succeeded =
            ScheduleRun { outcome: ScheduleRunOutcome::Succeeded, ended_at: Some(base + chrono::Duration::minutes(7)), ..third };
        let finish = store.schedule_run_finish(&succeeded, ScheduleRunBlockEffect::Clear { key: &key }).unwrap();
        assert!(finish.written);
        assert_eq!(stored_count(), None);
    }

    #[test]
    fn one_damaged_schedule_or_run_record_does_not_block_the_rest() {
        let store = Store::open_in_memory().unwrap();
        let project_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'p', '/scratch-damaged', 0, 'a', 'a')",
                    [project_id.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        let base = at("2026-11-01T08:00:00Z");
        let schedule = Schedule {
            id: Uuid::now_v7(),
            name: "Good".into(),
            prompt: "Check".into(),
            pre_run_check: None,
            script: None,
            project_id,
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Once { at: at("2026-11-01T09:00:00Z") },
            time_zone: "UTC".into(),
            thread_policy: ScheduleThreadPolicy::NewEach,
            delivery: koko_protocol::ScheduleDelivery::Queue,
            missed: ScheduleMissed::Skip,
            enabled: true,
            next_run_at: None,
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: base,
            updated_at: base,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        store.schedule_insert(&schedule).unwrap();
        let damaged =
            Schedule { id: Uuid::now_v7(), name: "Damaged".into(), created_at: base + chrono::Duration::minutes(1), ..schedule.clone() };
        store.schedule_insert(&damaged).unwrap();
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Manual,
            started_at: base,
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
        let message_id = Uuid::now_v7();
        store
            .with(|c| {
                c.execute("UPDATE schedules SET config = '{not a record' WHERE id = ?1", [damaged.id.to_string()])?;
                c.execute(
                    "INSERT INTO schedule_runs(id, schedule_id, message_id, outcome, started_at, run) VALUES (?1, ?2, ?3, 'starting', ?4, ?5)",
                    params![run.id.to_string(), schedule.id.to_string(), message_id.to_string(), ts(run.started_at), serde_json::to_string(&run)?],
                )?;
                // The newest run is the damaged one, so it is also the last run read.
                c.execute(
                    "INSERT INTO schedule_runs(id, schedule_id, message_id, outcome, started_at, run) VALUES (?1, ?2, ?3, 'starting', ?4, '{not a record')",
                    params![
                        Uuid::now_v7().to_string(),
                        schedule.id.to_string(),
                        Uuid::now_v7().to_string(),
                        ts(base + chrono::Duration::minutes(2))
                    ],
                )?;
                Ok(())
            })
            .unwrap();

        let listed = store.schedules_list(None).unwrap();
        assert_eq!(listed.iter().map(|s| s.id).collect::<Vec<_>>(), vec![schedule.id]);
        assert!(listed[0].last_run.is_none(), "a damaged last run does not hide the schedule");
        assert_eq!(store.schedule_runs(schedule.id, 10).unwrap().iter().map(|r| r.id).collect::<Vec<_>>(), vec![run.id]);
        let starting = store.schedule_runs_starting().unwrap();
        assert_eq!(starting.len(), 1);
        assert_eq!(starting[0].0.id, run.id);
        assert_eq!(starting[0].1, message_id);
    }
}
