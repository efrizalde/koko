//! Shared schedules (#300): the schedules a repository carries in `.koko/schedules.json`, kept in step with that file.
//!
//! **Trust.** A clone must never gain the power to run things by itself, so a shared schedule is inert until a person
//! approves it on this machine (`schedules.approve`). The approval stores the entry's content hash, and a run is claimed
//! only while the row is `runnable`: approved for exactly the content now in the file, and not retired. The claim checks
//! that column in SQL, so no other path (Run now, a restart, a peer) gets around it. Any change to the entry (prompt,
//! harness, model, permission mode, timing, where it runs, …) gives a new hash, which pauses the schedule until it is
//! approved again. Approving names the hash the person reviewed, so a file that changed while they read it is refused.
//!
//! **Sync.** The scheduler loop (and `schedules.list`) reads each project's file. An entry becomes a schedule with the
//! same placement, caps and history as a local one; its settings follow the file and can't be edited here (pausing and
//! the kept thread stay local). An entry or a file that can't be read holds its schedules, without retiring them. A
//! checkout that isn't there (an unplugged drive) changes nothing. An entry that is gone from a file that is there, or a
//! file that was removed, retires its schedule: it never runs again, and it keeps its run history until it is deleted.
//!
//! **Sharing.** `schedules.share` writes a schedule made here into the file and keeps it approved here; every other
//! checkout sees it unapproved.

use std::path::Path;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::*;

use super::{Orchestrator, ScheduleError};
use crate::schedules::repo::{self, ReadEntry, ReadFile};
use crate::schedules::timing;

const EDIT_IN_FILE: &str = "This schedule comes from the repository. Edit .koko/schedules.json to change it.";

impl Orchestrator {
    /// Bring every project's shared schedules in step with its file. The files that can't be read are kept for
    /// `schedules.list`.
    pub(crate) fn schedules_sync_repos(&self) {
        let _sync = self.inner.schedules.repo_sync.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let projects = match self.inner.store.projects_list() {
            Ok(projects) => projects,
            Err(error) => return tracing::warn!(%error, "could not list the projects to read their shared schedules"),
        };
        let now = Utc::now();
        let mut problems = Vec::new();
        for project in projects {
            match self.schedules_sync_project(&project, now) {
                Ok(problem) => problems.extend(problem),
                Err(error) => {
                    tracing::warn!(project = %project.id, error = format!("{error:#}"), "could not read a project's shared schedules")
                }
            }
        }
        *self.inner.schedules.repo_problems.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = problems;
    }

    pub(crate) fn schedules_repo_problems(&self) -> Vec<RepoScheduleProblem> {
        self.inner.schedules.repo_problems.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// One project. Call with `repo_sync` held.
    fn schedules_sync_project(&self, project: &Project, now: DateTime<Utc>) -> Result<Option<RepoScheduleProblem>> {
        if project.kind == ProjectKind::Group || is_free_chat_project(project.id) || project.path.is_empty() {
            return Ok(None);
        }
        let root = Path::new(&project.path);
        let existing: Vec<Schedule> =
            self.inner.store.schedules_list(Some(project.id))?.into_iter().filter(|schedule| schedule.repo.is_some()).collect();
        // A checkout that isn't there now (an unplugged drive, a folder being moved) says nothing about the file.
        if !root.is_dir() {
            return Ok(None);
        }
        let problem = |message: String| RepoScheduleProblem { project_id: project.id, file: REPO_SCHEDULES_FILE.into(), message };
        let entries = match repo::read(root) {
            ReadFile::Missing => {
                for schedule in existing {
                    self.shared_retire(schedule, now)?;
                }
                return Ok(None);
            }
            ReadFile::Unreadable(message) => {
                for schedule in existing {
                    self.shared_hold(schedule, &message, now)?;
                }
                return Ok(Some(problem(message)));
            }
            ReadFile::Read(entries) => entries,
        };
        let mut unknown = Vec::new();
        for schedule in &existing {
            let key = &schedule.repo.as_ref().expect("filtered").key;
            if !entries.contains_key(key) {
                self.shared_retire(schedule.clone(), now)?;
            }
        }
        for (key, read) in entries {
            let current = existing.iter().find(|schedule| schedule.repo.as_ref().is_some_and(|repo| repo.key == key)).cloned();
            let outcome = match read {
                ReadEntry::Invalid(message) => Err(message),
                ReadEntry::Valid { entry, hash } => {
                    let mut draft = repo::draft(&key, &entry, project.id);
                    match self.validate_draft(&mut draft) {
                        Ok(zone) => Ok((draft, zone, hash)),
                        Err(error) => Err(format!("“{key}”: {error}")),
                    }
                }
            };
            match (outcome, current) {
                (Ok((draft, zone, hash)), current) => self.shared_upsert(current, &key, draft, &zone, hash, now)?,
                (Err(message), Some(schedule)) => self.shared_hold(schedule, &message, now)?,
                (Err(message), None) => unknown.push(message),
            }
        }
        Ok((!unknown.is_empty()).then(|| problem(unknown.join(" "))))
    }

    /// Save `after` when it differs from `before` (other than its `updated_at`), and tell the clients.
    fn shared_save(&self, before: Option<&Schedule>, mut after: Schedule, now: DateTime<Utc>) -> Result<()> {
        if let Some(before) = before {
            let unchanged = Schedule { updated_at: before.updated_at, last_run: before.last_run.clone(), ..after.clone() } == *before;
            if unchanged {
                return Ok(());
            }
            after.updated_at = now;
            self.inner.store.schedule_save(&after)?;
        } else {
            self.inner.store.schedule_insert(&after)?;
        }
        self.publish_schedule(after.id);
        Ok(())
    }

    /// A readable entry: a new schedule, or new settings for the one it already is. Anything but the content that was
    /// approved leaves it paused.
    fn shared_upsert(
        &self,
        current: Option<Schedule>,
        key: &str,
        draft: ScheduleDraft,
        zone: &jiff::tz::TimeZone,
        hash: String,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let Some(before) = current else {
            let schedule = Schedule {
                id: uuid::Uuid::now_v7(),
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
                enabled: false,
                next_run_at: None,
                thread_id: None,
                thread_machine_id: String::new(),
                last_run: None,
                created_at: now,
                updated_at: now,
                home_machine_id: String::new(),
                paused_reason: None,
                waiting_reason: None,
                cleanup_at: None,
                proposal: None,
                unseen_failed_runs: 0,
                moved_thread: None,
                repo: Some(ScheduleRepoSource {
                    key: key.into(),
                    content_hash: hash,
                    approved_hash: None,
                    retired_at: None,
                    problem: None,
                }),
            };
            return self.shared_save(None, schedule, now);
        };
        let mut source = before.repo.clone().expect("a shared schedule");
        let was_runnable = source.approved();
        source.content_hash = hash;
        source.retired_at = None;
        source.problem = None;
        let runnable = source.approved();
        let timing_changed = before.timing != draft.timing || before.time_zone != draft.time_zone;
        let policy_changed = before.thread_policy.keeps_thread() != draft.thread_policy.keeps_thread() || before.machine != draft.machine;
        // Content that isn't what was approved pauses it; content that is (an edit undone) stays paused until resumed.
        let enabled = runnable && was_runnable && before.enabled;
        // A finish-relative schedule with no due time has a run going (#299): its end sets the next one.
        let next_run_at =
            match (enabled, timing_changed || (before.next_run_at.is_none() && before.timing.after_finish_minutes().is_none())) {
                (false, _) => None,
                (true, false) => before.next_run_at,
                (true, true) => Self::first_due(&ScheduleDraft { enabled: true, ..draft.clone() }, zone, now)?,
            };
        let mut after = Schedule {
            name: draft.name,
            prompt: draft.prompt,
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
            enabled,
            next_run_at,
            repo: Some(source),
            ..before.clone()
        };
        if policy_changed {
            after.thread_id = None;
            after.thread_machine_id.clear();
            after.paused_reason = None;
            after.moved_thread = None;
        }
        self.shared_save(Some(&before), after, now)
    }

    /// The entry can't be read: the schedule stops, keeping its settings and its approval for when the entry is back as it was.
    fn shared_hold(&self, before: Schedule, message: &str, now: DateTime<Utc>) -> Result<()> {
        let mut source = before.repo.clone().expect("a shared schedule");
        if source.retired_at.is_some() {
            return Ok(());
        }
        source.content_hash.clear();
        source.problem = Some(message.to_string());
        let after = Schedule { enabled: false, next_run_at: None, repo: Some(source), ..before.clone() };
        self.shared_save(Some(&before), after, now)
    }

    /// The entry left the repository: the schedule never runs again, and its history stays.
    fn shared_retire(&self, before: Schedule, now: DateTime<Utc>) -> Result<()> {
        let mut source = before.repo.clone().expect("a shared schedule");
        if source.retired_at.is_some() {
            return Ok(());
        }
        source.retired_at = Some(now);
        source.problem = None;
        let after = Schedule { enabled: false, next_run_at: None, repo: Some(source), ..before.clone() };
        self.shared_save(Some(&before), after, now)
    }

    /// `schedules.approve`: let a shared schedule run here, for exactly the content the person reviewed.
    pub fn schedule_approve(&self, params: SchedulesApproveParams) -> Result<Schedule> {
        let _sync = self.inner.schedules.repo_sync.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        if schedule.repo.is_none() && schedule.proposal.is_some() {
            return self.approve_proposal(schedule, &params.content_hash);
        }
        if schedule.repo.is_none() {
            return Err(ScheduleError::Invalid("This schedule isn’t from the repository, so it needs no approval.".into()).into());
        }
        // Read the file again first: what is approved is what is in it now.
        let project = self.inner.store.project_get(schedule.project_id)?.ok_or(ScheduleError::NotFound)?;
        let now = Utc::now();
        self.schedules_sync_project(&project, now)?;
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        let mut source = schedule.repo.clone().expect("a shared schedule");
        match source.state() {
            ScheduleRepoState::Retired => {
                return Err(ScheduleError::Invalid("This schedule was removed from the repository, so it can’t run again.".into()).into());
            }
            ScheduleRepoState::Invalid => {
                let reason = source.problem.clone().unwrap_or_else(|| "The repository’s schedule file can’t be read.".into());
                return Err(ScheduleError::Invalid(format!("{reason} Fix it, then approve the schedule.")).into());
            }
            _ => {}
        }
        if params.content_hash != source.content_hash {
            return Err(ScheduleError::Invalid(
                "This schedule changed in the repository while you were reviewing it. Review it again.".into(),
            )
            .into());
        }
        source.approved_hash = Some(source.content_hash.clone());
        let zone = timing::zone(&schedule.time_zone).map_err(ScheduleError::Invalid)?;
        let draft = ScheduleDraft { enabled: true, ..schedule.draft() };
        let approved = Schedule {
            enabled: true,
            next_run_at: Self::first_due(&draft, &zone, now)?,
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            moved_thread: None,
            repo: Some(source),
            updated_at: now,
            ..schedule
        };
        // Approving is a person resuming it: the permission-block count starts over (#460), in
        // the same transaction as the save.
        if !self.inner.store.schedule_save_and_clear_meta(&approved, &Self::permission_blocks_key(approved.id))? {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(approved.id);
        Ok(self.stamp(self.inner.store.schedule_get(approved.id)?.ok_or(ScheduleError::NotFound)?))
    }

    /// `schedules.share`: write a schedule made here into its project's file. It stays approved here.
    pub fn schedule_share(&self, params: SchedulesShareParams) -> Result<Schedule> {
        let _sync = self.inner.schedules.repo_sync.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        if schedule.repo.is_some() {
            return Err(ScheduleError::Invalid("This schedule is already in the repository.".into()).into());
        }
        let project = self.inner.store.project_get(schedule.project_id)?.ok_or(ScheduleError::NotFound)?;
        if project.kind == ProjectKind::Group || is_free_chat_project(project.id) {
            return Err(ScheduleError::Invalid(
                "Only a single repository’s schedules can be shared. A group has no one repository to keep them.".into(),
            )
            .into());
        }
        let root = Path::new(&project.path);
        if !root.is_dir() {
            return Err(ScheduleError::Invalid(format!("{} isn’t on this computer right now.", project.path)).into());
        }
        let entry = repo::entry_for(&schedule).map_err(ScheduleError::Invalid)?;
        let in_file: Vec<String> = match repo::read(root) {
            ReadFile::Missing => Vec::new(),
            ReadFile::Unreadable(message) => {
                return Err(ScheduleError::Invalid(format!("{message} Fix it, then share the schedule again.")).into());
            }
            ReadFile::Read(entries) => entries.into_keys().collect(),
        };
        let kept: Vec<String> = self
            .inner
            .store
            .schedules_list(Some(project.id))?
            .into_iter()
            .filter_map(|schedule| schedule.repo.map(|repo| repo.key))
            .collect();
        let taken = |key: &str| in_file.iter().chain(&kept).any(|k| k == key);
        let key = match params.key.trim() {
            "" => repo::key_for(&schedule.name, &taken),
            key if taken(key) => {
                return Err(
                    ScheduleError::Invalid(format!("The repository already has a schedule called “{key}”. Choose another key.")).into()
                );
            }
            key => key.to_string(),
        };
        repo::write_entry(root, &key, &entry).map_err(ScheduleError::Invalid)?;
        let hash = repo::content_hash(&key, &entry);
        let now = Utc::now();
        let shared = Schedule {
            repo: Some(ScheduleRepoSource { key, content_hash: hash.clone(), approved_hash: Some(hash), retired_at: None, problem: None }),
            updated_at: now,
            ..schedule
        };
        if !self.inner.store.schedule_save(&shared)? {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(shared.id);
        Ok(self.stamp(self.inner.store.schedule_get(shared.id)?.ok_or(ScheduleError::NotFound)?))
    }

    /// Pause or resume a shared schedule. Pausing is local and always allowed; resuming needs the content approved.
    pub(super) fn shared_set_enabled(&self, schedule: Schedule, source: ScheduleRepoSource, enabled: bool) -> Result<Schedule> {
        if enabled && !source.approved() {
            let reason = match source.state() {
                ScheduleRepoState::Retired => "This schedule was removed from the repository, so it can’t run again.",
                ScheduleRepoState::Invalid => "The repository’s entry for this schedule can’t be read. Fix it, then approve the schedule.",
                ScheduleRepoState::Changed => "This schedule changed in the repository. Review and approve it again to resume it.",
                _ => "Review and approve this schedule from the repository before it runs.",
            };
            return Err(ScheduleError::Invalid(reason.into()).into());
        }
        if schedule.enabled == enabled {
            return Ok(schedule);
        }
        let now = Utc::now();
        let next_run_at = if enabled {
            let zone = timing::zone(&schedule.time_zone).map_err(ScheduleError::Invalid)?;
            Self::first_due(&ScheduleDraft { enabled: true, ..schedule.draft() }, &zone, now)?
        } else {
            None
        };
        let saved = Schedule { enabled, next_run_at, paused_reason: None, moved_thread: None, updated_at: now, ..schedule };
        // A manual resume starts the permission-block count over (#460), in the same transaction
        // as the save, so a restart cannot leave the old count behind.
        let written = if enabled {
            self.inner.store.schedule_save_and_clear_meta(&saved, &Self::permission_blocks_key(saved.id))?
        } else {
            self.inner.store.schedule_save(&saved)?
        };
        if !written {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(saved.id);
        self.inner.store.schedule_get(saved.id)?.ok_or_else(|| ScheduleError::NotFound.into())
    }

    /// A shared schedule refuses what only its file may change.
    pub(super) fn refuse_shared_edit(schedule: &Schedule) -> Result<()> {
        if schedule.repo.is_some() {
            return Err(ScheduleError::Invalid(EDIT_IN_FILE.into()).into());
        }
        Ok(())
    }
}
