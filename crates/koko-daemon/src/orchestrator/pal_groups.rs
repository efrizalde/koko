// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Pal group chats (#248): sending, rounds and each Pal's turn, ported from the upstream
//! local bot group engine (`botGroupChatService.ts`: `sendMessage`, `runRound`,
//! `runMemberTurn`, `dispatchAndWait`, `continueRound`, `stopRound`).
//!
//! Each Pal speaks through its own conversation for the group (its "lane"): an ordinary
//! free-chat thread linked to the Pal with [`LinkRole::Group`], whose session prompt is
//! the Pal's persona with the group's instructions. A turn sends that thread what the
//! group said since the Pal's last turn, waits for the turn to settle and posts its final
//! reply to the group timeline, unless the Pal chose to stay quiet.
//!
//! Pals talk to each other: each turn carries the replies other Pals posted since the
//! Pal's last turn, and a reply that mentions another Pal (`@Name`) wakes it to answer
//! next (the upstream mention wake). With "Keep talking" on, a round that ended with posts is
//! followed by up to three more rounds of the same Pals without the user.

use std::time::Duration;

use anyhow::Result;
use futures::StreamExt as _;
use futures::stream::FuturesUnordered;
use koko_protocol::methods::ThreadsCreateParams;
use koko_protocol::{
    ContentPart, PAL_GROUP_ATTACHMENTS_MAX, PAL_GROUP_MESSAGE_MAX_CHARS, PAL_GROUP_TURN_ATTACHMENTS_MAX, PalGroup, PalGroupAttachment,
    PalGroupAuthor, PalGroupId, PalGroupMessage, PalGroupMessageKind, PalGroupNotice, PalGroupPlanStatus, PalGroupsListResult,
    PalGroupsSendParams, PalGroupsUpdateParams, PalId, PalStatus, ProviderInstance, StopReason, ThreadId, ThreadStatus, TurnId,
    UserMessage,
};
use tokio_util::sync::CancellationToken;

use super::Orchestrator;
use super::delegation::TurnOutcome;
use crate::pals::rounds::{
    self, Addressed, DeltaMessage, HistoricalFailure, MAX_DELTA_MESSAGE_CHARS, MAX_DELTA_MESSAGES, MAX_PAL_REPLY_CHARS, Mentions,
    RoundState, RoundStep, TurnPromptInput, TurnResult,
};
use crate::pals::{ActiveRound, GroupRow, LaneTurnEnd, LinkRole, MemberRow, NewMessage, PalError};

/// How long one Pal's turn may run (upstream: two hours). Time spent waiting for the user
/// to answer an approval does not count.
const TURN_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
/// How often a waiting turn looks at its thread, to count time and to notice an end the
/// turn-finished signal missed.
const TURN_POLL: Duration = Duration::from_secs(5);
/// How long a turn waits for its conversation to finish a stopped turn first.
const LANE_FREE_WAIT: Duration = Duration::from_secs(30);
/// Longest failure detail kept in a notice, in characters.
pub(super) const FAILURE_DETAIL_MAX_CHARS: usize = 300;
/// A Pal's group conversation idle this long is archived and replaced by a fresh one
/// on its next turn (upstream archives idle group sub-lanes after 14 days).
const LANE_IDLE_ARCHIVE: chrono::TimeDelta = chrono::TimeDelta::days(14);

/// How one Pal's turn ended (shared with chat-app lanes, `pal_channels.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum LaneOutcome {
    Reply(String),
    Silent,
    Failed(PalGroupNotice, String),
    Cancelled,
}

pub(super) fn invalid(message: &str) -> anyhow::Error {
    PalError::Invalid(message.to_owned()).into()
}

/// The thread message for a turn: the prompt, then the attached files.
pub(super) fn turn_message(prompt: String, attachments: &[PalGroupAttachment]) -> UserMessage {
    let mut parts = vec![ContentPart::Text { text: prompt }];
    parts.extend(attachments.iter().map(|attachment| ContentPart::Attachment {
        asset_id: attachment.asset_id,
        name: attachment.name.clone(),
        media_type: attachment.media_type.clone(),
        size: attachment.size,
        duration_ms: None,
    }));
    UserMessage { parts }
}

/// Upstream turn attachments: unique by file across the new messages, the newest
/// [`PAL_GROUP_TURN_ATTACHMENTS_MAX`] kept. Returns them, the names of those on messages
/// before `recent_from` (the omitted ones), and how many were left out.
pub(super) fn turn_attachments(messages: &[&PalGroupMessage], recent_from: usize) -> (Vec<PalGroupAttachment>, Vec<String>, usize) {
    let mut seen = std::collections::HashSet::new();
    let mut all: Vec<(usize, PalGroupAttachment)> = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        for attachment in &message.attachments {
            if seen.insert(attachment.asset_id) {
                all.push((index, attachment.clone()));
            }
        }
    }
    let left_out = all.len().saturating_sub(PAL_GROUP_TURN_ATTACHMENTS_MAX);
    let kept = all.split_off(left_out);
    let earlier = kept.iter().filter(|(index, _)| *index < recent_from).map(|(_, attachment)| attachment.name.clone()).collect();
    (kept.into_iter().map(|(_, attachment)| attachment).collect(), earlier, left_out)
}

impl Orchestrator {
    /// A member answers only while it is active in the group and its Pal is active.
    pub(super) fn pal_group_member_active(&self, member: &MemberRow) -> bool {
        member.status == koko_protocol::PalGroupMemberStatus::Active && self.pals().status(member.pal_id) == Some(PalStatus::Active)
    }

    pub(super) fn pal_group_names(&self, group: &GroupRow) -> Vec<(PalId, String)> {
        group
            .members
            .iter()
            .filter_map(|member| self.pals().get(member.pal_id).ok().map(|pal| (pal.id, pal.profile.name.trim().to_owned())))
            .collect()
    }

    pub(crate) fn pal_groups_list(&self) -> Result<PalGroupsListResult> {
        Ok(PalGroupsListResult { groups: self.pals().groups_list()? })
    }

    /// Edit a group. A change of members stops the running round and removes the
    /// conversations of Pals who left.
    pub(crate) async fn pal_group_update(&self, params: PalGroupsUpdateParams) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(params.group_id);
        let _guard = serial.lock().await;
        let group_id = params.group_id;
        let organizer_before = self.pals().group_row(group_id)?.organizer_pal_id;
        let (group, removed, members_changed) = self.pals().group_update(params)?;
        if members_changed {
            self.pal_group_cancel_round(group_id).await;
        }
        // Removing the organizer (or changing it) stops its planning.
        if (members_changed || group.organizer_pal_id != organizer_before) && self.pals().groups().cancel_planning(group_id) {
            self.pals().groups().publish(group_id, None, false);
        }
        for lane in removed {
            self.pal_group_remove_lane(lane).await;
        }
        Ok(self.pals().group_get(group_id)?)
    }

    pub(crate) async fn pal_group_delete(&self, group_id: PalGroupId) -> Result<()> {
        let serial = self.pals().groups().serial(group_id);
        let _guard = serial.lock().await;
        self.pal_group_cancel_round(group_id).await;
        self.pals().groups().cancel_planning(group_id);
        if let Some(step) = self.pals().groups().cancel_step(group_id)
            && let Some(lane) = step.lane
        {
            self.pal_group_stop_lane(lane).await;
        }
        for lane in self.pals().group_delete(group_id)? {
            self.pal_group_remove_lane(lane).await;
        }
        Ok(())
    }

    pub(super) async fn pal_group_remove_lane(&self, lane: ThreadId) {
        if let Err(error) = self.pals().unlink(lane) {
            tracing::warn!(thread_id = %lane, %error, "could not unlink a Pal's group conversation");
        }
        if matches!(self.inner.store.thread_get(lane), Ok(Some(_)))
            && let Err(error) = self.delete_thread(lane).await
        {
            tracing::warn!(thread_id = %lane, %error, "could not delete a Pal's group conversation; it stays as a chat");
        }
    }

    /// Upstream `sendMessage`: record the user's message, stop the running round and
    /// planning, post a notice for each mentioned Pal that cannot answer, then route the
    /// message: a chat round, the organizer's planning, or the open plan (a revision, a
    /// note for the running step, or a rerun of the waiting one).
    pub(crate) async fn pal_group_send(&self, params: PalGroupsSendParams) -> Result<PalGroupMessage> {
        let text = params.text.trim().to_owned();
        if text.is_empty() && params.attachments.is_empty() {
            return Err(invalid("Write a message first."));
        }
        if text.chars().count() > PAL_GROUP_MESSAGE_MAX_CHARS {
            return Err(invalid(&format!("The message is longer than {PAL_GROUP_MESSAGE_MAX_CHARS} characters.")));
        }
        if params.attachments.len() > PAL_GROUP_ATTACHMENTS_MAX {
            return Err(invalid(&format!("Attach up to {PAL_GROUP_ATTACHMENTS_MAX} files to one message.")));
        }
        for attachment in &params.attachments {
            if !matches!(self.inner.store.asset_get(attachment.asset_id), Ok(Some(_))) {
                return Err(invalid(&format!("{} is no longer available. Attach it again.", attachment.name)));
            }
        }
        let serial = self.pals().groups().serial(params.group_id);
        let _guard = serial.lock().await;
        let group = self.pals().group_row(params.group_id)?;
        let open_plan = self.pals().plan_open(group.id)?;
        if params.split_work && open_plan.as_ref().is_some_and(|plan| plan.state.status != PalGroupPlanStatus::Proposed) {
            return Err(PalError::Conflict("The group still has a plan in progress. Finish or end it first.".into()).into());
        }
        let mentions = rounds::resolve_mentions(&text, &params.mentions, params.mention_all, &self.pal_group_names(&group));
        let message = NewMessage {
            mentions: mentions.pal_ids.clone(),
            mention_all: mentions.all,
            client_id: params.client_id,
            attachments: params.attachments.clone(),
            ..NewMessage::new(PalGroupAuthor::User, PalGroupMessageKind::Message, text)
        };
        let (posted, created) = self.pals().group_append(group.id, &message)?;
        if !created {
            return Ok(posted);
        }
        // A new message interrupts the Pals.
        self.pal_group_cancel_round(group.id).await;
        if self.pals().groups().cancel_planning(group.id) {
            self.pals().groups().publish(group.id, None, false);
        }
        let mut roster = Vec::with_capacity(group.members.len());
        for member in &group.members {
            let active = self.pal_group_member_active(member);
            if !active && mentions.pal_ids.contains(&member.pal_id) {
                self.pals().group_append(group.id, &NewMessage::notice(member.pal_id, PalGroupNotice::MemberUnavailable, String::new()))?;
            }
            roster.push((member.pal_id, active));
        }
        let responders = rounds::responders_for(group.reply_mode, &roster, &mentions);
        let parallel = rounds::parallel_first_circle(group.speaking_mode, &mentions, responders.len());
        let round = (!responders.is_empty()).then(|| (responders.clone(), mentions.clone(), parallel));
        let explicit = !mentions.pal_ids.is_empty();
        if !params.split_work && !rounds::starts_round(group.reply_mode, &mentions) {
            return Ok(posted);
        }
        if explicit && !params.split_work {
            if let Some((responders, mentions, parallel)) = round {
                self.pal_group_start_round(group.id, responders, mentions, parallel, 0);
            }
            return Ok(posted);
        }
        let active = roster.iter().filter(|(_, active)| *active).count();
        if params.split_work {
            self.pal_group_start_planning(&group, &posted, crate::pals::plans::PlanMode::Forced, None);
            return Ok(posted);
        }
        if let Some(plan) = open_plan {
            self.pal_group_route_to_plan(&group, plan, &posted).await?;
            return Ok(posted);
        }
        if group.organizer_pal_id.is_some() && active >= 2 {
            self.pal_group_start_planning(&group, &posted, crate::pals::plans::PlanMode::Auto, round);
            return Ok(posted);
        }
        if let Some((responders, mentions, parallel)) = round {
            self.pal_group_start_round(group.id, responders, mentions, parallel, 0);
        }
        Ok(posted)
    }

    /// Upstream `continueRound`: after a round ended, the same Pals (those still active)
    /// go on, taking turns.
    pub(crate) async fn pal_group_continue(&self, group_id: PalGroupId) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(group_id);
        let _guard = serial.lock().await;
        if self.pals().groups().round(group_id).is_some() {
            return Err(PalError::Conflict("The Pals are still talking.".into()).into());
        }
        let group = self.pals().group_row(group_id)?;
        let Some(last) = self.pals().group_last_message(group_id)?.filter(|last| last.kind == PalGroupMessageKind::RoundEnd) else {
            return Err(invalid("There is no discussion to continue right now."));
        };
        let responders: Vec<PalId> = last
            .mentions
            .iter()
            .copied()
            .filter(|pal_id| group.members.iter().any(|member| member.pal_id == *pal_id && self.pal_group_member_active(member)))
            .collect();
        if responders.is_empty() {
            return Err(invalid("Every Pal from the last round is unavailable."));
        }
        self.pal_group_start_round(group_id, responders, Mentions::default(), false, 0);
        Ok(self.pals().group_get(group_id)?)
    }

    /// Upstream `stopRound`: stop the round, the planning and a running plan step.
    pub(crate) async fn pal_group_stop(&self, group_id: PalGroupId) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(group_id);
        let _guard = serial.lock().await;
        self.pals().group_row(group_id)?;
        self.pal_group_cancel_round(group_id).await;
        self.pals().groups().cancel_planning(group_id);
        if let Some(plan) = self.pals().plan_open(group_id)?
            && plan.state.status == PalGroupPlanStatus::Running
        {
            self.pal_group_stop_plan(plan).await?;
        }
        self.pals().groups().publish(group_id, None, false);
        Ok(self.pals().group_get(group_id)?)
    }

    /// Cancel the running round and stop the turns in flight; their conversations are
    /// told next time that the group never saw what they were writing.
    async fn pal_group_cancel_round(&self, group_id: PalGroupId) {
        let Some(lanes) = self.pals().groups().cancel_round(group_id) else { return };
        for lane in lanes {
            self.pal_group_stop_lane(lane).await;
        }
        self.pals().groups().publish(group_id, None, false);
    }

    pub(super) async fn pal_group_stop_lane(&self, lane: ThreadId) {
        let running = self
            .inner
            .store
            .thread_get(lane)
            .ok()
            .flatten()
            .is_some_and(|thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval));
        if running && let Err(error) = self.stop_thread(lane, "the group chat moved on").await {
            tracing::warn!(thread_id = %lane, %error, "could not stop a Pal's group turn");
        }
    }

    /// Start a round; `auto_round` counts the rounds "Keep talking" added (0 for one
    /// the user started).
    pub(super) fn pal_group_start_round(
        &self,
        group_id: PalGroupId,
        responders: Vec<PalId>,
        mentions: Mentions,
        parallel: bool,
        auto_round: u32,
    ) {
        let round = ActiveRound::new(responders.clone(), auto_round);
        let (id, token) = (round.id, round.token.clone());
        self.pals().groups().start_round(group_id, round);
        self.pals().groups().publish(group_id, None, false);
        let this = self.clone();
        tokio::spawn(async move {
            let state = RoundState::new(responders, parallel);
            let ended = this.pal_group_run_round(group_id, id, &token, state, mentions).await;
            if let Some((marker_seq, responders)) = ended {
                this.pal_group_keep_talking(group_id, &token, marker_seq, responders, auto_round).await;
            }
        });
    }

    /// "Keep talking": after a round ended with posts, the same Pals go on by themselves
    /// for up to [`koko_protocol::PAL_GROUP_KEEP_TALKING_MAX_ROUNDS`] more rounds, as if
    /// the user had pressed Continue. Nothing happens once the user spoke, stopped the
    /// round, or turned the setting off.
    async fn pal_group_keep_talking(
        &self,
        group_id: PalGroupId,
        token: &CancellationToken,
        marker_seq: u64,
        responders: Vec<PalId>,
        auto_round: u32,
    ) {
        let serial = self.pals().groups().serial(group_id);
        let _guard = serial.lock().await;
        if token.is_cancelled() || self.pals().groups().round(group_id).is_some() {
            return;
        }
        let Ok(group) = self.pals().group_row(group_id) else { return };
        let still_last = matches!(self.pals().group_last_message(group_id), Ok(Some(last)) if last.seq == marker_seq);
        if !still_last {
            return;
        }
        let active: Vec<PalId> = responders
            .into_iter()
            .filter(|pal_id| group.members.iter().any(|member| member.pal_id == *pal_id && self.pal_group_member_active(member)))
            .collect();
        let Some(next) = rounds::keep_talking_next(group.keep_talking, auto_round, active.len(), true) else { return };
        self.pal_group_start_round(group_id, active, Mentions::default(), false, next);
    }

    /// Upstream `runRound`, driven by [`RoundState`]. Returns the round-end marker's
    /// `seq` and the round's Pals when it posted one.
    async fn pal_group_run_round(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: &CancellationToken,
        mut state: RoundState,
        mentions: Mentions,
    ) -> Option<(u64, Vec<PalId>)> {
        let mut ended = None;
        loop {
            if token.is_cancelled() {
                state.cancel();
            }
            match state.next() {
                RoundStep::Parallel(batch) => {
                    let mut turns: FuturesUnordered<_> = batch
                        .into_iter()
                        .map(|pal_id| {
                            let token = token.clone();
                            let mentions = mentions.clone();
                            async move { (pal_id, self.pal_group_take_turn(group_id, id, &token, pal_id, &mentions, None).await) }
                        })
                        .collect();
                    // Each reply posts as it arrives.
                    while let Some((pal_id, outcome)) = turns.next().await {
                        let (result, woke) = self.pal_group_settle(group_id, id, token, pal_id, outcome, &state);
                        state.record(pal_id, result);
                        state.wake(pal_id, &woke);
                    }
                }
                RoundStep::Turn(pal_id) => {
                    let outcome = self.pal_group_take_turn(group_id, id, token, pal_id, &mentions, None).await;
                    let (result, woke) = self.pal_group_settle(group_id, id, token, pal_id, outcome, &state);
                    state.record(pal_id, result);
                    state.wake(pal_id, &woke);
                }
                RoundStep::Woken { pal_id, by } => {
                    let outcome = self.pal_group_take_turn(group_id, id, token, pal_id, &mentions, Some(by)).await;
                    let (result, woke) = self.pal_group_settle(group_id, id, token, pal_id, outcome, &state);
                    state.record(pal_id, result);
                    state.wake(pal_id, &woke);
                }
                RoundStep::End { round_end } => {
                    if round_end && !token.is_cancelled() {
                        let marker = NewMessage {
                            mentions: state.responders().to_vec(),
                            ..NewMessage::new(PalGroupAuthor::System, PalGroupMessageKind::RoundEnd, String::new())
                        };
                        match self.pals().group_append(group_id, &marker) {
                            Ok((posted, _)) => ended = Some((posted.seq, state.responders().to_vec())),
                            Err(error) => tracing::warn!(%group_id, %error, "could not end a Pal group round"),
                        }
                    }
                    break;
                }
            }
        }
        self.pals().groups().finish_round(group_id, id);
        self.pals().groups().publish(group_id, None, false);
        ended
    }

    /// Post a turn's outcome to the timeline and say what it means for the round: the
    /// result, and the Pals its reply mentioned (who answer next).
    fn pal_group_settle(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: &CancellationToken,
        pal_id: PalId,
        outcome: LaneOutcome,
        state: &RoundState,
    ) -> (TurnResult, Vec<PalId>) {
        if token.is_cancelled() {
            return (TurnResult::Cancelled, Vec::new());
        }
        let (message, result) = match outcome {
            LaneOutcome::Reply(text) if state.has_room() => {
                let text = rounds::clamp_chars(text.trim(), MAX_PAL_REPLY_CHARS);
                // The Pals this reply addresses, who must be able to answer.
                let woke: Vec<PalId> = match self.pals().group_row(group_id) {
                    Ok(group) => {
                        let names = self.pal_group_names(&group);
                        rounds::pal_reply_mentions(&text, pal_id, &names)
                            .into_iter()
                            .filter(|target| {
                                group.members.iter().any(|member| member.pal_id == *target && self.pal_group_member_active(member))
                            })
                            .collect()
                    }
                    Err(_) => Vec::new(),
                };
                (
                    NewMessage { mentions: woke, ..NewMessage::new(PalGroupAuthor::Pal { pal_id }, PalGroupMessageKind::Message, text) },
                    TurnResult::Reply,
                )
            }
            LaneOutcome::Reply(_) | LaneOutcome::Silent => return (TurnResult::Silent, Vec::new()),
            LaneOutcome::Cancelled => return (TurnResult::Cancelled, Vec::new()),
            LaneOutcome::Failed(notice, detail) => {
                (NewMessage::notice(pal_id, notice, rounds::clamp_chars(&detail, FAILURE_DETAIL_MAX_CHARS)), TurnResult::Failed)
            }
        };
        if let Err(error) = self.pals().group_append(group_id, &message) {
            tracing::warn!(%group_id, %pal_id, %error, "could not post a Pal's group turn");
            return (TurnResult::Failed, Vec::new());
        }
        if result == TurnResult::Reply {
            self.pals().groups().update_round(group_id, id, |round| round.posted += 1);
        }
        (result, message.mentions)
    }

    /// Upstream `takeTurn` and `runMemberTurn`: build the Pal's delta prompt from what it
    /// has not seen, send it to the Pal's group conversation and wait for the answer.
    async fn pal_group_take_turn(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: &CancellationToken,
        pal_id: PalId,
        mentions: &Mentions,
        woken_by: Option<PalId>,
    ) -> LaneOutcome {
        if token.is_cancelled() {
            return LaneOutcome::Cancelled;
        }
        let Ok(group) = self.pals().group_row(group_id) else { return LaneOutcome::Cancelled };
        let Some(member) = group.members.iter().find(|member| member.pal_id == pal_id).cloned() else { return LaneOutcome::Silent };
        if !self.pal_group_member_active(&member) {
            return LaneOutcome::Silent;
        }
        let names = self.pal_group_names(&group);
        let name_of = |pal: PalId| names.iter().find(|(id, _)| *id == pal).map(|(_, name)| name.clone());
        let Some(pal_name) = name_of(pal_id) else { return LaneOutcome::Silent };
        let lane = match self.pal_group_lane(&group, &member).await {
            Ok(lane) => lane,
            Err(error) => return LaneOutcome::Failed(PalGroupNotice::MemberFailed, error.to_string()),
        };
        if token.is_cancelled() {
            return LaneOutcome::Cancelled;
        }
        // A fresh conversation starts from 0 (see `pal_group_lane`).
        let last_seen = self
            .pals()
            .group_row(group_id)
            .ok()
            .and_then(|group| group.members.into_iter().find(|m| m.pal_id == pal_id))
            .map_or(member.last_seen_seq, |m| m.last_seen_seq);
        let delta = match self.pals().group_messages_since(group_id, last_seen) {
            Ok(delta) => delta,
            Err(error) => return LaneOutcome::Failed(PalGroupNotice::MemberFailed, error.to_string()),
        };
        let delivered_through = delta.last().map_or(last_seen, |message| message.seq);
        let shown: Vec<(&PalGroupMessage, DeltaMessage)> = delta
            .iter()
            .filter(|message| message.author != PalGroupAuthor::Pal { pal_id })
            .filter_map(|message| {
                let from = match message.author {
                    PalGroupAuthor::User => "user".to_owned(),
                    PalGroupAuthor::Pal { pal_id: author } => name_of(author).unwrap_or_else(|| "A Pal who left".to_owned()),
                    PalGroupAuthor::System => return None,
                };
                let said = match (message.kind, message.notice) {
                    (PalGroupMessageKind::Message, _) => {
                        let files = match message
                            .plan_id
                            .and_then(|plan_id| self.pals().plan_get(plan_id).ok().flatten())
                            .and_then(|plan| plan.work_dir)
                        {
                            Some(dir) => message
                                .files
                                .iter()
                                .map(|file| std::path::Path::new(&dir).join(file).to_string_lossy().into_owned())
                                .collect(),
                            None => Vec::new(),
                        };
                        Some(DeltaMessage::Said {
                            from,
                            text: rounds::clamp_chars(&message.text, MAX_DELTA_MESSAGE_CHARS),
                            files,
                            attachments: message.attachments.iter().map(|attachment| attachment.name.clone()).collect(),
                        })
                    }
                    // Only another Pal's failed attempt is worth telling (upstream keeps notices with a failure detail).
                    (PalGroupMessageKind::Notice, Some(notice @ (PalGroupNotice::MemberFailed | PalGroupNotice::MemberTimeout))) => {
                        Some(DeltaMessage::Failure {
                            from,
                            text: String::new(),
                            failure: HistoricalFailure { code: rounds::notice_code(notice).to_owned(), sequence: message.seq },
                        })
                    }
                    _ => None,
                };
                said.map(|said| (message, said))
            })
            .collect();
        let omitted = shown.len().saturating_sub(MAX_DELTA_MESSAGES);
        let recent: Vec<DeltaMessage> = shown[omitted..].iter().map(|(_, said)| said.clone()).collect();
        let carried: Vec<&PalGroupMessage> = shown.iter().map(|(message, _)| *message).collect();
        let (attachments, earlier_attachments, attachments_left_out) = turn_attachments(&carried, omitted);
        let addressed = match woken_by.and_then(name_of) {
            Some(by) => Some(Addressed::Pal(by)),
            None if mentions.all => Some(Addressed::Everyone),
            None if mentions.pal_ids.contains(&pal_id) => Some(Addressed::You),
            None => None,
        };
        let prompt = rounds::turn_prompt(&TurnPromptInput {
            group_name: group.name.clone(),
            pal_name,
            peer_names: names.iter().filter(|(id, _)| *id != pal_id).map(|(_, name)| name.clone()).collect(),
            addressed,
            messages: recent,
            omitted,
            previous_turn_interrupted: self.pals().groups().take_interrupted(lane),
            earlier_attachments,
            attachments_left_out,
        });
        if token.is_cancelled() {
            return LaneOutcome::Cancelled;
        }
        self.pals().groups().update_round(group_id, id, |round| {
            round.speaking.insert(pal_id, lane);
        });
        self.pals().groups().publish(group_id, None, false);
        let outcome = self.pal_group_dispatch(lane, turn_message(prompt, &attachments), token, || {
            if let Err(error) = self.pals().group_member_seen(group_id, pal_id, delivered_through) {
                tracing::warn!(%group_id, %pal_id, %error, "could not record what a Pal saw in its group");
            }
        });
        let outcome = outcome.await;
        self.pals().groups().update_round(group_id, id, |round| {
            round.speaking.remove(&pal_id);
        });
        self.pals().groups().publish(group_id, None, false);
        outcome
    }

    /// The Pal's conversation for this group, created the first time it speaks (or when
    /// its old one was archived or deleted), like `pal_open` makes a canonical one.
    pub(super) async fn pal_group_lane(&self, group: &GroupRow, member: &MemberRow) -> Result<ThreadId> {
        if let Some(lane) = member.lane_thread_id
            && let Some(thread) = self.inner.store.thread_get(lane)?
            && thread.status != ThreadStatus::Archived
        {
            let idle = matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed);
            if !(idle && chrono::Utc::now() - thread.updated_at > LANE_IDLE_ARCHIVE) {
                return Ok(lane);
            }
            // Idle for two weeks: archive it; the fresh one is given the newest messages.
            if let Err(error) = self.archive_thread_seen(lane, None).await {
                tracing::warn!(thread_id = %lane, %error, "could not archive an idle Pal group conversation");
                return Ok(lane);
            }
            self.pals().group_member_forget_seen(group.id, member.pal_id)?;
        }
        let pal = self.pals().get(member.pal_id)?;
        let thread_id = self.pal_group_create_lane(member, format!("{} in {}", pal.profile.name.trim(), group.name)).await?;
        if let Some(old) = member.lane_thread_id
            && let Err(error) = self.pals().unlink(old)
        {
            tracing::warn!(thread_id = %old, %error, "could not unlink a Pal's old group conversation");
        }
        self.pals().group_set_lane(group.id, pal.id, Some(thread_id))?;
        self.pals().record_event(pal.id, "group_lane_created", Some(&thread_id.to_string()));
        Ok(thread_id)
    }

    /// A new free-chat conversation for a member of a group, linked to its Pal as a
    /// group conversation, with the model the member uses in this group.
    pub(super) async fn pal_group_create_lane(&self, member: &MemberRow, title: String) -> Result<ThreadId> {
        let pal = self.pals().get(member.pal_id)?;
        let own = pal.profile.capabilities.model.clone();
        let chosen = member.settings.model.clone().unwrap_or_default();
        let settings = self.inner.settings.get();
        let overridden = chosen.provider.is_some() || chosen.model.is_some();
        let provider = chosen.provider.or(own.provider).unwrap_or_else(|| ProviderInstance::default_for(settings.default_provider));
        // A model picked for another provider does not carry over.
        let (model, effort) = if overridden { (chosen.model, chosen.effort) } else { (own.model, chosen.effort.or(own.effort)) };
        let params: ThreadsCreateParams = serde_json::from_value(serde_json::json!({
            "provider": provider,
            "model": model,
            "effort": effort,
            "title": title,
        }))?;
        let thread = self.create_thread(params).await?;
        self.pals().link(pal.id, thread.id, LinkRole::Group)?;
        Ok(thread.id)
    }

    /// Upstream `dispatchAndWait`: send the turn, then wait for it to settle, to be
    /// stopped, or to run out of time (not counting time spent awaiting approval).
    pub(super) async fn pal_group_dispatch(
        &self,
        lane: ThreadId,
        message: UserMessage,
        token: &CancellationToken,
        accepted: impl FnOnce(),
    ) -> LaneOutcome {
        // A stopped turn may still be winding down.
        let deadline = tokio::time::Instant::now() + LANE_FREE_WAIT;
        loop {
            if token.is_cancelled() {
                return LaneOutcome::Cancelled;
            }
            let busy = self
                .inner
                .store
                .thread_get(lane)
                .ok()
                .flatten()
                .is_some_and(|thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval));
            if !busy {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                return LaneOutcome::Failed(PalGroupNotice::MemberFailed, "Its conversation is still busy with another turn.".into());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let mut ends = self.pals().groups().lane_turns();
        let turn_id = match self.send(lane, message).await {
            Ok((turn_id, _)) if !turn_id.is_nil() => turn_id,
            Ok(_) => {
                return LaneOutcome::Failed(
                    PalGroupNotice::MemberFailed,
                    "Its conversation queued the turn instead of starting it.".into(),
                );
            }
            Err(_) if token.is_cancelled() => return LaneOutcome::Cancelled,
            Err(error) => return LaneOutcome::Failed(PalGroupNotice::MemberFailed, error.to_string()),
        };
        accepted();
        if token.is_cancelled() {
            self.pals().groups().mark_interrupted(lane);
            self.pal_group_stop_lane(lane).await;
            return LaneOutcome::Cancelled;
        }
        let mut counted = Duration::ZERO;
        let mut quiet_polls = 0;
        loop {
            tokio::select! {
                () = token.cancelled() => return LaneOutcome::Cancelled,
                end = ends.recv() => match end {
                    Ok(end) if end.thread_id == lane && end.turn_id == turn_id => {
                        return self.pal_group_outcome(lane, turn_id, end.failure, end.terminal_message_id);
                    }
                    // Another thread's turn, or missed signals: the poll below still sees the end.
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => tokio::time::sleep(TURN_POLL).await,
                },
                () = tokio::time::sleep(TURN_POLL) => {
                    let status = self.inner.store.thread_get(lane).ok().flatten().map(|thread| thread.status);
                    match status {
                        Some(ThreadStatus::AwaitingApproval) => quiet_polls = 0,
                        Some(ThreadStatus::Running) => {
                            quiet_polls = 0;
                            counted += TURN_POLL;
                        }
                        Some(ThreadStatus::Failed) => {
                            return LaneOutcome::Failed(PalGroupNotice::MemberFailed, "Its conversation failed.".into());
                        }
                        Some(_) => {
                            // Settled without the signal: read the reply after a second look.
                            quiet_polls += 1;
                            if quiet_polls >= 2 {
                                return self.pal_group_outcome(lane, turn_id, None, None);
                            }
                        }
                        None => return LaneOutcome::Failed(PalGroupNotice::MemberFailed, "Its conversation was deleted.".into()),
                    }
                    if counted >= TURN_TIMEOUT {
                        self.pals().groups().mark_interrupted(lane);
                        self.pal_group_stop_lane(lane).await;
                        return LaneOutcome::Failed(PalGroupNotice::MemberTimeout, String::new());
                    }
                }
            }
        }
    }

    /// Upstream `settleLaneTurn`: the turn's final reply, or silence, or the failure.
    fn pal_group_outcome(
        &self,
        lane: ThreadId,
        turn_id: TurnId,
        failure: Option<String>,
        terminal: Option<koko_protocol::MessageId>,
    ) -> LaneOutcome {
        if let Some(failure) = failure {
            return LaneOutcome::Failed(PalGroupNotice::MemberFailed, failure);
        }
        let text = self.last_assistant_text(lane, Some(turn_id), terminal).unwrap_or_default();
        if rounds::is_no_reply(&text) { LaneOutcome::Silent } else { LaneOutcome::Reply(text) }
    }

    /// Hook: a turn of `thread_id` ended. Wakes a group round waiting for it.
    pub(super) fn pal_group_turn_finished(&self, thread_id: ThreadId, turn_id: TurnId, outcome: &TurnOutcome) {
        let (failure, terminal_message_id) = match outcome {
            TurnOutcome::Completed { stop_reason: StopReason::Completed | StopReason::MaxTurns, terminal_message_id } => {
                (None, *terminal_message_id)
            }
            TurnOutcome::Completed { stop_reason: StopReason::Interrupted, terminal_message_id } => {
                (Some("Its turn was stopped.".to_owned()), *terminal_message_id)
            }
            TurnOutcome::Completed { stop_reason: StopReason::Error, terminal_message_id } => {
                (Some("Its turn ended with an error.".to_owned()), *terminal_message_id)
            }
            TurnOutcome::Failed(error) => (Some(error.clone()), None),
        };
        self.pals().groups().turn_ended(LaneTurnEnd { thread_id, turn_id, failure, terminal_message_id });
    }
}
