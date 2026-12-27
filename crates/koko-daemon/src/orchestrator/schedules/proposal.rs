//! Agent-proposed schedules (#106): an agent proposes, a person approves.
//!
//! **Proposing.** `koko_schedule_propose` stores a schedule that is off and held: the row is `runnable` only while
//! a person approved its current content hash ([`crate::schedules::proposal::content_hash`]), and the claim checks
//! that column in SQL, so the scheduler, Run now and a restart all wait for the approval. The agent names what to run,
//! when and where; the project and harness are its thread's. No tool approves, turns on or runs a schedule.
//!
//! **Revising.** A thread has at most one proposal waiting for approval; to change it the agent passes its
//! `schedule_id`, which makes a new revision of the same schedule (its run history stays). A person's edit changes the
//! hash too: an approved schedule they edit stays approved, since they made the change; one still waiting stays waiting.
//!
//! **Declining.** Deleting a proposal before approving it declines it, and that thread proposes nothing more unless
//! the user asks (`user_requested`), so an agent offers a schedule once.
//!
//! **Failures.** A schedule counts its unresolved failed runs since a person last opened it
//! (`unseen_failed_runs`): a later run that started, succeeded, skipped, or is still starting supersedes
//! older failures, so a recovered schedule stops counting them. `schedules.mark_seen` clears the count.

use anyhow::{Result, anyhow, bail};
use chrono::{DateTime, Utc};
use koko_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Orchestrator, ScheduleError};
use crate::schedules::proposal::content_hash;
use crate::schedules::timing;

pub(crate) const TOOL: &str = "koko_schedule_propose";

pub(super) const NEEDS_APPROVAL: &str = "An agent proposed this schedule. Review and approve it before it runs.";

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RunsOn {
    #[default]
    ThisComputer,
    AnyComputer,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProposeArgs {
    #[serde(default)]
    name: Option<String>,
    prompt: String,
    timing: ScheduleTiming,
    #[serde(default)]
    time_zone: Option<String>,
    #[serde(default)]
    runs_on: Option<RunsOn>,
    #[serde(default)]
    thread_policy: Option<ScheduleThreadPolicy>,
    #[serde(default)]
    delivery: Option<ScheduleDelivery>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<PermissionMode>,
    #[serde(default)]
    schedule_id: Option<ScheduleId>,
    #[serde(default)]
    user_requested: Option<bool>,
}

impl Orchestrator {
    /// `koko_schedule_propose`, called by the agent of `caller`.
    pub(crate) fn execute_schedule_propose(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        let args: ProposeArgs = crate::app_tools::parse(arguments)?;
        if caller.inbound.is_some() {
            bail!("{TOOL} proposes a schedule for your own thread's project; it can't be called from another machine.");
        }
        let draft = ScheduleDraft {
            name: args.name.unwrap_or_default(),
            prompt: args.prompt,
            pre_run_check: None,
            script: None,
            project_id: caller.project_id,
            provider: caller.provider.clone(),
            model: args.model.or_else(|| caller.model.clone()),
            effort: args.effort.or_else(|| caller.effort.clone()),
            permission_mode: Some(args.permission_mode.unwrap_or(PermissionMode::Supervised)),
            machine: match args.runs_on.unwrap_or_default() {
                RunsOn::ThisComputer => ScheduleMachine::Home,
                RunsOn::AnyComputer => ScheduleMachine::Any,
            },
            timing: args.timing,
            time_zone: args.time_zone.unwrap_or_default(),
            thread_policy: args.thread_policy.unwrap_or_default(),
            delivery: args.delivery.unwrap_or_default(),
            missed: ScheduleMissed::default(),
            enabled: false,
        };
        // A Pal's routine runs in its own conversation, with its persona and memory (#248),
        // as the upstream persistent-session routines do.
        let pal_routine = self.pals().link_of(caller.id).is_some();
        let draft = if pal_routine { ScheduleDraft { thread_policy: ScheduleThreadPolicy::Continue, ..draft } } else { draft };
        // Steering joins a turn in the one thread the runs share, so it means something only there (#531): the
        // editors offer it for that mode alone, and a fresh-session run never steers.
        if !draft.delivery.is_queue() && draft.thread_policy != ScheduleThreadPolicy::Continue {
            bail!("delivery steer_or_start needs thread_policy continue: only runs that share one thread can join its running turn.");
        }
        let now = Utc::now();
        let schedule = match args.schedule_id {
            Some(id) => self.revise_proposal(caller, id, draft, now)?,
            None => self.new_proposal(caller, draft, args.user_requested == Some(true), now)?,
        };
        self.publish_schedule(schedule.id);
        let proposal = schedule.proposal.as_ref().expect("a proposed schedule");
        Ok(json!({
            "schedule_id": schedule.id,
            "name": schedule.name,
            "revision": proposal.revision,
            "status": "waiting_for_approval",
            "message": "Proposed. It runs only after the user approves it in Koko's Schedules. Tell them in one line what it does and when; don't ask again.",
        }))
    }

    fn new_proposal(&self, caller: &Thread, draft: ScheduleDraft, user_requested: bool, now: DateTime<Utc>) -> Result<Schedule> {
        if !user_requested && self.inner.store.schedule_proposals_declined(caller.id)? {
            bail!(
                "The user declined a schedule proposed in this thread, so it wasn't proposed again. Propose one only when they ask; then pass user_requested: true."
            );
        }
        if let Some(waiting) = self.waiting_proposal(caller.id)? {
            bail!(
                "This thread already has a schedule waiting for approval (\"{}\", schedule_id {}). To change it, call {TOOL} again with that schedule_id.",
                waiting.name,
                waiting.id
            );
        }
        let mut schedule = self.new_schedule(draft)?;
        if self.pals().link_of(caller.id).is_some() {
            schedule.thread_id = Some(caller.id);
        }
        schedule.proposal = Some(ScheduleProposal {
            thread_id: caller.id,
            proposed_at: now,
            revision: 1,
            content_hash: content_hash(&schedule.draft()),
            approved_hash: None,
        });
        self.inner.store.schedule_insert(&schedule)?;
        Ok(schedule)
    }

    fn revise_proposal(&self, caller: &Thread, id: ScheduleId, mut draft: ScheduleDraft, now: DateTime<Utc>) -> Result<Schedule> {
        let schedule = self.inner.store.schedule_get(id)?.ok_or_else(|| anyhow!("No schedule {id}."))?;
        let Some(mut proposal) = schedule.proposal.clone().filter(|proposal| proposal.thread_id == caller.id) else {
            bail!("Schedule {id} wasn't proposed in this thread, so you can't revise it. Ask the user to edit it.");
        };
        if proposal.approved_hash.is_some() {
            bail!("The user already approved schedule {id}, so it can't be revised. Ask them to edit it in Koko.");
        }
        let zone = self.validate_draft(&mut draft)?;
        let hash = content_hash(&draft);
        if hash != proposal.content_hash {
            proposal.revision += 1;
            proposal.content_hash = hash;
        }
        proposal.proposed_at = now;
        let revised = Schedule {
            name: draft.name.clone(),
            prompt: draft.prompt.clone(),
            project_id: draft.project_id,
            provider: draft.provider.clone(),
            model: draft.model.clone(),
            effort: draft.effort.clone(),
            permission_mode: draft.permission_mode,
            machine: draft.machine.clone(),
            timing: draft.timing.clone(),
            time_zone: draft.time_zone.clone(),
            thread_policy: draft.thread_policy,
            delivery: draft.delivery,
            enabled: false,
            next_run_at: Self::first_due(&draft, &zone, now)?,
            proposal: Some(proposal),
            updated_at: now,
            ..schedule
        };
        if !self.inner.store.schedule_save(&revised)? {
            return Err(ScheduleError::NotFound.into());
        }
        Ok(revised)
    }

    /// The schedule this thread proposed that still waits for approval.
    fn waiting_proposal(&self, thread_id: ThreadId) -> Result<Option<Schedule>> {
        Ok(self
            .inner
            .store
            .schedules_list(None)?
            .into_iter()
            .find(|schedule| schedule.proposal.as_ref().is_some_and(|p| p.thread_id == thread_id && p.approved_hash.is_none())))
    }

    /// The proposal after a person's edit of `schedule` to `draft`: a new hash when what it runs or when changed, kept
    /// approved when it was. A schedule still waiting can't be turned on by an edit.
    pub(super) fn proposal_after_edit(schedule: &Schedule, draft: &ScheduleDraft) -> Result<Option<ScheduleProposal>> {
        let Some(mut proposal) = schedule.proposal.clone() else { return Ok(None) };
        let was_approved = proposal.approved();
        let hash = content_hash(draft);
        if hash != proposal.content_hash {
            proposal.revision += 1;
            proposal.content_hash = hash.clone();
            if was_approved {
                proposal.approved_hash = Some(hash);
            }
        }
        if draft.enabled && !proposal.approved() {
            return Err(ScheduleError::Invalid(NEEDS_APPROVAL.into()).into());
        }
        Ok(Some(proposal))
    }

    /// `schedules.approve` for a proposed schedule: it runs from now on, for exactly the content the person reviewed.
    pub(super) fn approve_proposal(&self, schedule: Schedule, content_hash: &str) -> Result<Schedule> {
        let mut proposal = schedule.proposal.clone().expect("a proposed schedule");
        if content_hash != proposal.content_hash {
            return Err(
                ScheduleError::Invalid("The agent changed this schedule while you were reviewing it. Review it again.".into()).into()
            );
        }
        if proposal.approved() && schedule.enabled {
            return Ok(self.stamp(schedule));
        }
        proposal.approved_hash = Some(proposal.content_hash.clone());
        let now = Utc::now();
        let zone = timing::zone(&schedule.time_zone).map_err(ScheduleError::Invalid)?;
        let draft = ScheduleDraft { enabled: true, ..schedule.draft() };
        if let ScheduleTiming::Once { at } = &draft.timing
            && now - *at >= super::MISSED_GRACE
        {
            return Err(ScheduleError::Invalid("Its time has passed. Pick a new time, then approve it.".into()).into());
        }
        let approved = Schedule {
            enabled: true,
            next_run_at: Self::first_due(&draft, &zone, now)?,
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            proposal: Some(proposal),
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

    /// `schedules.mark_seen`: a person opened the schedule, so its failed runs are no longer news.
    pub fn schedule_mark_seen(&self, params: ScheduleRef) -> Result<Schedule> {
        let now = Utc::now();
        if !self.inner.store.schedule_mark_seen(params.id, now)? {
            return Err(ScheduleError::NotFound.into());
        }
        // Seeing the last unseen failure can make a finished schedule eligible: start its full grace now and
        // return the persisted date, instead of leaving it dateless until the next sweep.
        if let Some(schedule) = self.inner.store.schedule_get(params.id)? {
            self.schedule_cleanup_anchor(&schedule, now)?;
        }
        self.publish_schedule(params.id);
        Ok(self.stamp(self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?))
    }
}
