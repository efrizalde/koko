// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! A Pal group's plan (#248), ported from the upstream division of work
//! (`botGroupChatService.ts`: planning, plan actions, `beginStep`, `runStep`;
//! `botGroupPlanDecider.ts`).
//!
//! The organizer decides with one helper-model call (the path thread titles and recaps
//! use) whether to split a request into steps. A proposed plan waits for the user to
//! start it; each step then runs as a turn in its Pal's own conversation for the plan,
//! in a folder every step shares, and posts its hand-off to the group. Messages while a
//! step runs reach it as notes after its turn; messages while the plan waits run the
//! current step again with them; a message while a plan is proposed revises it.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::Result;
use chrono::Utc;
use koko_protocol::methods::HelperTextFeature;
use koko_protocol::{
    PalGroup, PalGroupAuthor, PalGroupId, PalGroupMessage, PalGroupMessageKind, PalGroupNotice, PalGroupPlanAction, PalGroupPlanStatus,
    PalGroupPlanStepEdit, PalGroupsPlanActParams, PalGroupsPlanEditParams, PalId, ThreadId, ThreadStatus,
};
use tokio_util::sync::CancellationToken;

use super::Orchestrator;
use super::pal_groups::{FAILURE_DETAIL_MAX_CHARS, LaneOutcome, turn_message};
use crate::pals::plans::{
    self, AUTO_PLAN_DECISION_BUDGET, EXPLICIT_PLAN_DECISION_BUDGET, MAX_PLAN_RECENT_MESSAGES, MAX_STEP_FILES, NoteKind, PlanDecision,
    PlanDecisionInput, PlanMode, PlanNote, PlanRoute, PlanState, StepBriefInput,
};
use crate::pals::rounds::{self, MAX_PAL_REPLY_CHARS, Mentions};
use crate::pals::{GroupRow, NewMessage, PalError, PlanRow};

/// Most files a plan folder snapshot looks at.
const SNAPSHOT_MAX_FILES: usize = 5_000;
const HANDOFF_KEEP_CHARS: usize = 2_000;

/// The round a message gets when the organizer decides not to plan.
pub(super) type FallbackRound = Option<(Vec<PalId>, Mentions, bool)>;

fn conflict(message: &str) -> anyhow::Error {
    PalError::Conflict(message.to_owned()).into()
}

/// What a step's Pal changed in the plan folder: (size, modified) per relative path.
type Snapshot = HashMap<String, (u64, Option<SystemTime>)>;

fn snapshot(dir: &Path) -> Snapshot {
    let mut out = Snapshot::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(folder) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            if out.len() >= SNAPSHOT_MAX_FILES {
                return out;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                if entry.file_name() != ".git" {
                    stack.push(path);
                }
            } else if let Ok(relative) = path.strip_prefix(dir) {
                out.insert(relative.to_string_lossy().replace('\\', "/"), (meta.len(), meta.modified().ok()));
            }
        }
    }
    out
}

/// Files new or changed since `before`, sorted, at most [`MAX_STEP_FILES`].
pub(super) fn changed_files(before: &Snapshot, after: &Snapshot) -> Vec<String> {
    let mut changed: Vec<String> =
        after.iter().filter(|(path, now)| before.get(*path) != Some(now)).map(|(path, _)| path.clone()).collect();
    changed.sort();
    changed.truncate(MAX_STEP_FILES);
    changed
}

async fn snapshot_async(dir: PathBuf) -> Snapshot {
    tokio::task::spawn_blocking(move || snapshot(&dir)).await.unwrap_or_default()
}

/// A plan's steps as text, for the timeline's plan message.
fn plan_summary(steps: &[plans::PlanStep], name_of: impl Fn(PalId) -> String) -> String {
    steps.iter().enumerate().map(|(i, step)| format!("{}. {}: {}", i + 1, name_of(step.pal_id), step.task)).collect::<Vec<_>>().join("\n")
}

impl Orchestrator {
    /// Upstream `effectiveOrganizer`: the chosen organizer while it can answer, else the
    /// first active Pal.
    pub(super) fn pal_group_organizer(&self, group: &GroupRow) -> Option<PalId> {
        let active = |pal_id: PalId| group.members.iter().any(|member| member.pal_id == pal_id && self.pal_group_member_active(member));
        group
            .organizer_pal_id
            .filter(|organizer| active(*organizer))
            .or_else(|| group.members.iter().find(|member| self.pal_group_member_active(member)).map(|member| member.pal_id))
    }

    fn pal_group_name_of(&self, group: &GroupRow) -> impl Fn(PalId) -> String + use<> {
        let names = self.pal_group_names(group);
        move |pal_id| {
            names.iter().find(|(id, _)| *id == pal_id).map(|(_, name)| name.clone()).unwrap_or_else(|| "A Pal who left".to_owned())
        }
    }

    /// Let the organizer decide on `request` in the background. In automatic mode a
    /// decision not to plan (or no decision in time) runs `fallback` as a chat round.
    pub(super) fn pal_group_start_planning(&self, group: &GroupRow, request: &PalGroupMessage, mode: PlanMode, fallback: FallbackRound) {
        let Some(organizer) = self.pal_group_organizer(group) else {
            if let Some((responders, mentions, parallel)) = fallback {
                self.pal_group_start_round(group.id, responders, mentions, parallel, 0);
            }
            return;
        };
        let planning = self.pals().groups().start_planning(group.id, organizer);
        self.pals().groups().publish(group.id, None, false);
        let this = self.clone();
        let (group_id, request) = (group.id, request.clone());
        tokio::spawn(async move {
            let decided = tokio::select! {
                () = planning.token.cancelled() => None,
                decided = this.pal_group_decide(group_id, organizer, &request, mode) => Some(decided),
            };
            let serial = this.pals().groups().serial(group_id);
            let _guard = serial.lock().await;
            this.pals().groups().finish_planning(group_id, planning.id);
            this.pals().groups().publish(group_id, None, false);
            let Some(decided) = decided.filter(|_| !planning.token.is_cancelled()) else { return };
            if let Err(error) = this.pal_group_apply_decision(group_id, organizer, &request, mode, decided, fallback).await {
                tracing::warn!(%group_id, %error, "could not apply a Pal group plan decision");
            }
        });
    }

    /// Upstream plan decider: one helper-model call, its answer read as the decision JSON
    /// (an answer that does not parse moves on to the next helper model).
    async fn pal_group_decide(
        &self,
        group_id: PalGroupId,
        organizer: PalId,
        request: &PalGroupMessage,
        mode: PlanMode,
    ) -> Result<PlanDecision> {
        let group = self.pals().group_row(group_id)?;
        let name_of = self.pal_group_name_of(&group);
        let member =
            group.members.iter().find(|member| member.pal_id == organizer).cloned().ok_or_else(|| conflict("The organizer left."))?;
        let lane = self.pal_group_lane(&group, &member).await?;
        let thread = self.inner.store.thread_get(lane)?.ok_or_else(|| conflict("The organizer's conversation is gone."))?;
        let mut members = Vec::new();
        for member in group.members.iter().filter(|member| self.pal_group_member_active(member)) {
            let pal = self.pals().get(member.pal_id)?;
            members.push((pal.id, pal.profile.name.trim().to_owned(), pal.profile.description.clone()));
        }
        let recent = self
            .pals()
            .group_messages_before(group_id, request.seq, MAX_PLAN_RECENT_MESSAGES as u32 * 2)?
            .into_iter()
            .filter(|message| message.kind == PalGroupMessageKind::Message && message.plan_id.is_none())
            .map(|message| {
                let from = match message.author {
                    PalGroupAuthor::Pal { pal_id } => name_of(pal_id),
                    _ => "user".to_owned(),
                };
                (from, message.text)
            })
            .collect();
        let current_steps = match (mode, self.pals().plan_open(group_id)?) {
            (PlanMode::Revise, Some(plan)) => plan.state.steps.iter().map(|step| (step.pal_id, step.task.clone())).collect(),
            _ => Vec::new(),
        };
        let input = PlanDecisionInput {
            group_name: group.name.clone(),
            organizer_name: name_of(organizer),
            members,
            recent,
            request: request.text.clone(),
            request_attachments: request.attachments.iter().map(|attachment| attachment.name.clone()).collect(),
            current_steps,
        };
        let prompt = plans::plan_decision_prompt(mode, &input);
        let ids: HashSet<PalId> = input.members.iter().map(|(id, _, _)| *id).collect();
        let budget = if mode == PlanMode::Auto { AUTO_PLAN_DECISION_BUDGET } else { EXPLICIT_PLAN_DECISION_BUDGET };
        let text = self
            .one_shot_title_path(&thread, HelperTextFeature::PalGroupPlans, &prompt, Some(budget), |text| {
                plans::parse_plan_decision(text, mode, &ids).map(|_| text.to_owned())
            })
            .await?;
        plans::parse_plan_decision(&text, mode, &ids).ok_or_else(|| conflict("The organizer's answer was not a plan."))
    }

    async fn pal_group_apply_decision(
        &self,
        group_id: PalGroupId,
        organizer: PalId,
        request: &PalGroupMessage,
        mode: PlanMode,
        decided: Result<PlanDecision>,
        fallback: FallbackRound,
    ) -> Result<()> {
        match decided {
            Ok(PlanDecision::Steps(steps)) => {
                let group = self.pals().group_row(group_id)?;
                // A new plan replaces a proposed one.
                if let Some(mut old) = self.pals().plan_open(group_id)? {
                    if old.state.status != PalGroupPlanStatus::Proposed {
                        return Ok(());
                    }
                    old.state.status = PalGroupPlanStatus::Cancelled;
                    self.pals().plan_save(&mut old)?;
                }
                let now = Utc::now();
                let mut plan = PlanRow {
                    id: uuid::Uuid::now_v7(),
                    group_id,
                    organizer_pal_id: organizer,
                    request_seq: request.seq,
                    request_text: request.text.clone(),
                    request_attachments: request.attachments.clone(),
                    state: PlanState::proposed(steps),
                    work_dir: None,
                    created_at: now,
                    updated_at: now,
                };
                self.pals().plan_save(&mut plan)?;
                let text = plan_summary(&plan.state.steps, self.pal_group_name_of(&group));
                let message = NewMessage {
                    plan_id: Some(plan.id),
                    ..NewMessage::new(PalGroupAuthor::Pal { pal_id: organizer }, PalGroupMessageKind::Plan, text)
                };
                self.pals().group_append(group_id, &message)?;
            }
            Ok(PlanDecision::NoPlan) | Err(_) if mode == PlanMode::Auto => {
                if let Some((responders, mentions, parallel)) = fallback {
                    self.pal_group_start_round(group_id, responders, mentions, parallel, 0);
                }
            }
            Ok(PlanDecision::NoPlan) => {}
            Err(error) => {
                let detail = rounds::clamp_chars(&error.to_string(), FAILURE_DETAIL_MAX_CHARS);
                self.pals().group_append(group_id, &NewMessage::notice(organizer, PalGroupNotice::PlanFailed, detail))?;
            }
        }
        Ok(())
    }

    /// A user message while a plan is open (the caller holds the group's lock).
    pub(super) async fn pal_group_route_to_plan(&self, group: &GroupRow, mut plan: PlanRow, request: &PalGroupMessage) -> Result<()> {
        let note = PlanNote { text: request.text.clone(), attachments: request.attachments.clone() };
        match plan.state.message_route() {
            Some(PlanRoute::Revise) => self.pal_group_start_planning(group, request, PlanMode::Revise, None),
            Some(PlanRoute::Note(position)) => {
                if let Some(step) = plan.state.steps.get_mut(position) {
                    step.notes.push(note);
                }
                self.pals().plan_save(&mut plan)?;
            }
            Some(PlanRoute::Rerun(position, kind)) => {
                if let Some(step) = plan.state.steps.get_mut(position) {
                    step.notes.push(note);
                }
                plan.state.begin(position).map_err(conflict)?;
                self.pals().plan_save(&mut plan)?;
                self.pal_group_begin_step(group.id, plan.id, position, Some(kind));
            }
            None => {}
        }
        Ok(())
    }

    /// Stop a running or waiting plan: its step's turn is stopped and the plan ends.
    pub(super) async fn pal_group_stop_plan(&self, mut plan: PlanRow) -> Result<()> {
        if let Some(step) = self.pals().groups().cancel_step(plan.group_id)
            && let Some(lane) = step.lane
        {
            self.pal_group_stop_lane(lane).await;
        }
        plan.state.stop().map_err(conflict)?;
        self.pals().plan_save(&mut plan)?;
        let message =
            NewMessage { plan_id: Some(plan.id), ..NewMessage::notice(plan.organizer_pal_id, PalGroupNotice::PlanStopped, String::new()) };
        self.pals().group_append(plan.group_id, &message)?;
        Ok(())
    }

    fn pal_group_plan_for(&self, group_id: PalGroupId, plan_id: uuid::Uuid) -> Result<PlanRow> {
        self.pals()
            .plan_get(plan_id)?
            .filter(|plan| plan.group_id == group_id)
            .ok_or_else(|| PalError::NotFound("This plan has ended or was replaced.".into()).into())
    }

    /// `pals.groups.plan.act`: start, dismiss, continue, retry or stop a plan.
    pub(crate) async fn pal_group_plan_act(&self, params: PalGroupsPlanActParams) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(params.group_id);
        let _guard = serial.lock().await;
        let mut plan = self.pal_group_plan_for(params.group_id, params.plan_id)?;
        let step = match params.action {
            PalGroupPlanAction::Start => {
                let position = plan.state.start().map_err(conflict)?;
                self.pal_group_plan_dir(&mut plan)?;
                Some((position, None))
            }
            PalGroupPlanAction::Continue => Some((plan.state.continue_next().map_err(conflict)?, None)),
            PalGroupPlanAction::Retry => Some((plan.state.retry().map_err(conflict)?, Some(NoteKind::Retry))),
            PalGroupPlanAction::Dismiss => {
                if plan.state.status == PalGroupPlanStatus::Waiting {
                    self.pal_group_stop_plan(plan).await?;
                    return Ok(self.pals().group_get(params.group_id)?);
                }
                plan.state.dismiss().map_err(conflict)?;
                None
            }
            PalGroupPlanAction::Stop => {
                self.pal_group_stop_plan(plan).await?;
                return Ok(self.pals().group_get(params.group_id)?);
            }
        };
        self.pals().plan_save(&mut plan)?;
        if let Some((position, kind)) = step {
            self.pal_group_begin_step(plan.group_id, plan.id, position, kind);
        }
        Ok(self.pals().group_get(params.group_id)?)
    }

    /// `pals.groups.plan.edit`: remove a step from a proposed plan or give it to another Pal.
    pub(crate) async fn pal_group_plan_edit(&self, params: PalGroupsPlanEditParams) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(params.group_id);
        let _guard = serial.lock().await;
        let mut plan = self.pal_group_plan_for(params.group_id, params.plan_id)?;
        let position = params.position as usize;
        match params.edit {
            PalGroupPlanStepEdit::Remove => plan.state.remove_step(position).map_err(conflict)?,
            PalGroupPlanStepEdit::Reassign { pal_id } => {
                let group = self.pals().group_row(params.group_id)?;
                let active = group.members.iter().any(|member| member.pal_id == pal_id && self.pal_group_member_active(member));
                plan.state.reassign(position, pal_id, active).map_err(conflict)?;
            }
        }
        self.pals().plan_save(&mut plan)?;
        Ok(self.pals().group_get(params.group_id)?)
    }

    /// Make the plan's folder the first time a step needs it.
    fn pal_group_plan_dir(&self, plan: &mut PlanRow) -> Result<PathBuf> {
        let dir = match &plan.work_dir {
            Some(dir) => PathBuf::from(dir),
            None => self.pals().plan_dir(plan.group_id, plan.id),
        };
        std::fs::create_dir_all(&dir).map_err(|error| PalError::Internal(format!("Plan folder: {error}")))?;
        plan.work_dir = Some(dir.to_string_lossy().into_owned());
        Ok(dir)
    }

    /// The conversation a Pal runs this plan's steps in, kept apart from its group chat.
    async fn pal_group_plan_lane(&self, group: &GroupRow, plan: &PlanRow, pal_id: PalId) -> Result<ThreadId> {
        if let Some(lane) = self.pals().plan_lane(plan.id, pal_id)?
            && let Some(thread) = self.inner.store.thread_get(lane)?
            && thread.status != ThreadStatus::Archived
        {
            return Ok(lane);
        }
        let member = group.members.iter().find(|member| member.pal_id == pal_id).ok_or_else(|| conflict("This Pal left the group."))?;
        let name = self.pals().get(pal_id)?.profile.name.trim().to_owned();
        let lane = self.pal_group_create_lane(member, format!("{name} in {}: plan", group.name)).await?;
        self.pals().plan_lane_set(plan.id, group.id, pal_id, lane)?;
        Ok(lane)
    }

    /// Upstream `beginStep`: run step `position` of a plan already marked running there.
    pub(super) fn pal_group_begin_step(&self, group_id: PalGroupId, plan_id: uuid::Uuid, position: usize, kind: Option<NoteKind>) {
        let step = self.pals().groups().start_step(group_id);
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.pal_group_run_step(group_id, plan_id, position, kind, &step.token, step.id).await {
                tracing::warn!(%group_id, %plan_id, position, %error, "a Pal group plan step did not settle");
            }
            this.pals().groups().finish_step(group_id, step.id);
            this.pals().groups().publish(group_id, None, false);
        });
    }

    /// The plan, when it still runs step `position`.
    fn pal_group_running_plan(&self, plan_id: uuid::Uuid, position: usize) -> Option<PlanRow> {
        self.pals()
            .plan_get(plan_id)
            .ok()
            .flatten()
            .filter(|plan| plan.state.status == PalGroupPlanStatus::Running && plan.state.current_step == Some(position))
    }

    /// Upstream `runStep`: brief the step's Pal, wait for its turn, deliver notes that
    /// came in meanwhile, then post the hand-off (or the failure) and move the plan on.
    async fn pal_group_run_step(
        &self,
        group_id: PalGroupId,
        plan_id: uuid::Uuid,
        position: usize,
        mut kind: Option<NoteKind>,
        token: &CancellationToken,
        step_id: uuid::Uuid,
    ) -> Result<()> {
        let serial = self.pals().groups().serial(group_id);
        let Some(mut plan) = self.pal_group_running_plan(plan_id, position) else { return Ok(()) };
        let group = self.pals().group_row(group_id)?;
        let Some(pal_id) = plan.state.steps.get(position).map(|step| step.pal_id) else { return Ok(()) };
        if !group.members.iter().any(|member| member.pal_id == pal_id && self.pal_group_member_active(member)) {
            let _guard = serial.lock().await;
            if let Some(mut plan) = self.pal_group_running_plan(plan_id, position).filter(|_| !token.is_cancelled()) {
                let failed = LaneOutcome::Failed(PalGroupNotice::MemberUnavailable, String::new());
                self.pal_group_settle_step(&mut plan, position, pal_id, failed, Vec::new())?;
            }
            return Ok(());
        }
        let dir = self.pal_group_plan_dir(&mut plan)?;
        let lane = match self.pal_group_plan_lane(&group, &plan, pal_id).await {
            Ok(lane) => lane,
            Err(error) => {
                let _guard = serial.lock().await;
                if let Some(mut plan) = self.pal_group_running_plan(plan_id, position).filter(|_| !token.is_cancelled()) {
                    self.pal_group_settle_step(
                        &mut plan,
                        position,
                        pal_id,
                        LaneOutcome::Failed(PalGroupNotice::MemberFailed, error.to_string()),
                        Vec::new(),
                    )?;
                }
                return Ok(());
            }
        };
        self.pals().groups().set_step_lane(group_id, step_id, lane);
        let name_of = self.pal_group_name_of(&group);
        let recent: Vec<(String, String)> = self
            .pals()
            .group_messages_before(group_id, plan.request_seq, MAX_PLAN_RECENT_MESSAGES as u32 * 2)?
            .into_iter()
            .filter(|message| message.kind == PalGroupMessageKind::Message && message.plan_id.is_none())
            .map(|message| {
                let from = match message.author {
                    PalGroupAuthor::Pal { pal_id } => name_of(pal_id),
                    _ => "user".to_owned(),
                };
                (from, message.text)
            })
            .collect();
        let before = snapshot_async(dir.clone()).await;
        let mut first = true;
        loop {
            let (plan, notes) = {
                let _guard = serial.lock().await;
                if token.is_cancelled() {
                    return Ok(());
                }
                let Some(mut plan) = self.pal_group_running_plan(plan_id, position) else { return Ok(()) };
                let notes = plan.state.steps.get_mut(position).map(|step| std::mem::take(&mut step.notes)).unwrap_or_default();
                if !notes.is_empty() {
                    self.pals().plan_save(&mut plan)?;
                }
                (plan, notes)
            };
            let mut attachments = if first { plan.request_attachments.clone() } else { Vec::new() };
            attachments.extend(notes.iter().flat_map(|note| note.attachments.iter().cloned()));
            let brief = plans::plan_step_brief(&StepBriefInput {
                group_name: group.name.clone(),
                pal_name: name_of(pal_id),
                request: plan.request_text.clone(),
                attachments: plan.request_attachments.iter().map(|attachment| attachment.name.clone()).collect(),
                attachments_included: first,
                steps: plan.state.steps.iter().map(|step| (name_of(step.pal_id), step.task.clone(), step.status)).collect(),
                position,
                handoffs: plan
                    .state
                    .steps
                    .iter()
                    .enumerate()
                    .take(position)
                    .filter_map(|(i, step)| step.handoff.clone().map(|note| (i, name_of(step.pal_id), note, step.files.clone())))
                    .collect(),
                recent: recent.clone(),
                work_dir: dir.to_string_lossy().into_owned(),
                notes: (!notes.is_empty()).then(|| {
                    (
                        kind.unwrap_or(NoteKind::More),
                        notes.iter().map(|note| note.text.clone()).collect(),
                        notes.iter().flat_map(|note| note.attachments.iter().map(|attachment| attachment.name.clone())).collect(),
                    )
                }),
            });
            let outcome = self.pal_group_dispatch(lane, turn_message(brief, &attachments), token, || {}).await;
            if outcome == LaneOutcome::Cancelled {
                return Ok(());
            }
            first = false;
            let after = snapshot_async(dir.clone()).await;
            let _guard = serial.lock().await;
            if token.is_cancelled() {
                return Ok(());
            }
            let Some(mut plan) = self.pal_group_running_plan(plan_id, position) else { return Ok(()) };
            let more = plan.state.steps.get(position).is_some_and(|step| !step.notes.is_empty());
            if more && !matches!(outcome, LaneOutcome::Failed(..)) {
                // The user added something while the Pal worked: give it before settling.
                kind = Some(NoteKind::More);
                continue;
            }
            return self.pal_group_settle_step(&mut plan, position, pal_id, outcome, changed_files(&before, &after));
        }
    }

    /// Settle a step (the caller holds the group's lock): post the hand-off or the
    /// failure, then finish the plan, wait, or start the next step when the group
    /// continues plans by itself.
    fn pal_group_settle_step(
        &self,
        plan: &mut PlanRow,
        position: usize,
        pal_id: PalId,
        outcome: LaneOutcome,
        files: Vec<String>,
    ) -> Result<()> {
        let group_id = plan.group_id;
        let done = !matches!(outcome, LaneOutcome::Failed(..));
        let author = PalGroupAuthor::Pal { pal_id };
        let message = match outcome {
            LaneOutcome::Reply(text) => NewMessage {
                plan_id: Some(plan.id),
                files: files.clone(),
                ..NewMessage::new(author, PalGroupMessageKind::Message, rounds::clamp_chars(text.trim(), MAX_PAL_REPLY_CHARS))
            },
            LaneOutcome::Silent | LaneOutcome::Cancelled => NewMessage {
                plan_id: Some(plan.id),
                files: files.clone(),
                ..NewMessage::new(author, PalGroupMessageKind::Message, format!("Finished step {}.", position + 1))
            },
            LaneOutcome::Failed(notice, detail) => NewMessage {
                plan_id: Some(plan.id),
                ..NewMessage::notice(pal_id, notice, rounds::clamp_chars(&detail, FAILURE_DETAIL_MAX_CHARS))
            },
        };
        if done && let Some(step) = plan.state.steps.get_mut(position) {
            step.handoff = Some(rounds::clamp_chars(&message.text, HANDOFF_KEEP_CHARS));
            step.files = files;
        }
        let finished = plan.state.settle(position, done);
        self.pals().plan_save(plan)?;
        self.pals().group_append(group_id, &message)?;
        if finished {
            let end = NewMessage {
                plan_id: Some(plan.id),
                ..NewMessage::new(PalGroupAuthor::System, PalGroupMessageKind::PlanEnd, String::new())
            };
            self.pals().group_append(group_id, &end)?;
        } else if done && self.pals().group_row(group_id).is_ok_and(|group| group.auto_continue_plan) {
            // Upstream auto-continue: the next step starts by itself.
            let next = plan.state.continue_next().map_err(conflict)?;
            self.pals().plan_save(plan)?;
            self.pal_group_begin_step(group_id, plan.id, next, None);
        }
        Ok(())
    }
}
