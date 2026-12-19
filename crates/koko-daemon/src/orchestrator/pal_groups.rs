// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.

//! Pal group chats (#248): sending, rounds and each Pal's turn, ported from Cindy's
//! local bot group engine (`botGroupChatService.ts`: `sendMessage`, `runRound`,
//! `runMemberTurn`, `dispatchAndWait`, `continueRound`, `stopRound`).
//!
//! Each Pal speaks through its own conversation for the group (its "lane"): an ordinary
//! free-chat thread linked to the Pal with [`LinkRole::Group`], whose session prompt is
//! the Pal's persona with the group's instructions. A turn sends that thread what the
//! group said since the Pal's last turn, waits for the turn to settle and posts its final
//! reply to the group timeline, unless the Pal chose to stay quiet.

use std::time::Duration;

use anyhow::Result;
use futures::StreamExt as _;
use futures::stream::FuturesUnordered;
use koko_protocol::methods::ThreadsCreateParams;
use koko_protocol::{
    PAL_GROUP_MESSAGE_MAX_CHARS, PalGroup, PalGroupAuthor, PalGroupId, PalGroupMessage, PalGroupMessageKind, PalGroupNotice,
    PalGroupsListResult, PalGroupsSendParams, PalGroupsUpdateParams, PalId, PalStatus, ProviderInstance, StopReason, ThreadId,
    ThreadStatus, TurnId, UserMessage,
};
use tokio_util::sync::CancellationToken;

use super::Orchestrator;
use super::delegation::TurnOutcome;
use crate::pals::rounds::{
    self, Addressed, DeltaMessage, HistoricalFailure, MAX_DELTA_MESSAGE_CHARS, MAX_DELTA_MESSAGES, MAX_PAL_REPLY_CHARS, Mentions,
    RoundState, RoundStep, TurnPromptInput, TurnResult,
};
use crate::pals::{ActiveRound, GroupRow, LaneTurnEnd, LinkRole, MemberRow, NewMessage, PalError};

/// How long one Pal's turn may run (Cindy: two hours). Time spent waiting for the user
/// to answer an approval does not count.
const TURN_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
/// How often a waiting turn looks at its thread, to count time and to notice an end the
/// turn-finished signal missed.
const TURN_POLL: Duration = Duration::from_secs(5);
/// How long a turn waits for its conversation to finish a stopped turn first.
const LANE_FREE_WAIT: Duration = Duration::from_secs(30);
/// Longest failure detail kept in a notice, in characters.
const FAILURE_DETAIL_MAX_CHARS: usize = 300;

/// How one Pal's turn ended (shared with chat-app lanes, `pal_channels.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum LaneOutcome {
    Reply(String),
    Silent,
    Failed(PalGroupNotice, String),
    Cancelled,
}

fn invalid(message: &str) -> anyhow::Error {
    PalError::Invalid(message.to_owned()).into()
}

impl Orchestrator {
    /// A member answers only while it is active in the group and its Pal is active.
    fn pal_group_member_active(&self, member: &MemberRow) -> bool {
        member.status == koko_protocol::PalGroupMemberStatus::Active && self.pals().status(member.pal_id) == Some(PalStatus::Active)
    }

    fn pal_group_names(&self, group: &GroupRow) -> Vec<(PalId, String)> {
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
        let (_, removed, members_changed) = self.pals().group_update(params)?;
        if members_changed {
            self.pal_group_cancel_round(group_id).await;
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
        for lane in self.pals().group_delete(group_id)? {
            self.pal_group_remove_lane(lane).await;
        }
        Ok(())
    }

    async fn pal_group_remove_lane(&self, lane: ThreadId) {
        if let Err(error) = self.pals().unlink(lane) {
            tracing::warn!(thread_id = %lane, %error, "could not unlink a Pal's group conversation");
        }
        if matches!(self.inner.store.thread_get(lane), Ok(Some(_)))
            && let Err(error) = self.delete_thread(lane).await
        {
            tracing::warn!(thread_id = %lane, %error, "could not delete a Pal's group conversation; it stays as a chat");
        }
    }

    /// Cindy's `sendMessage`: record the user's message, stop the running round, post a
    /// notice for each mentioned Pal that cannot answer, and start a round with the Pals
    /// who answer.
    pub(crate) async fn pal_group_send(&self, params: PalGroupsSendParams) -> Result<PalGroupMessage> {
        let text = params.text.trim().to_owned();
        if text.is_empty() {
            return Err(invalid("Write a message first."));
        }
        if text.chars().count() > PAL_GROUP_MESSAGE_MAX_CHARS {
            return Err(invalid(&format!("The message is longer than {PAL_GROUP_MESSAGE_MAX_CHARS} characters.")));
        }
        let serial = self.pals().groups().serial(params.group_id);
        let _guard = serial.lock().await;
        let group = self.pals().group_row(params.group_id)?;
        let mentions = rounds::resolve_mentions(&text, &params.mentions, params.mention_all, &self.pal_group_names(&group));
        let message = NewMessage {
            author: PalGroupAuthor::User,
            text,
            mentions: mentions.pal_ids.clone(),
            mention_all: mentions.all,
            kind: PalGroupMessageKind::Message,
            notice: None,
            client_id: params.client_id,
        };
        let (posted, created) = self.pals().group_append(group.id, &message)?;
        if !created {
            return Ok(posted);
        }
        // A new message interrupts the Pals.
        self.pal_group_cancel_round(group.id).await;
        let mut roster = Vec::with_capacity(group.members.len());
        for member in &group.members {
            let active = self.pal_group_member_active(member);
            if !active && mentions.pal_ids.contains(&member.pal_id) {
                self.pals().group_append(group.id, &NewMessage::notice(member.pal_id, PalGroupNotice::MemberUnavailable, String::new()))?;
            }
            roster.push((member.pal_id, active));
        }
        let responders = rounds::responders_for(group.reply_mode, &roster, &mentions);
        if rounds::starts_round(group.reply_mode, &mentions) && !responders.is_empty() {
            let parallel = rounds::parallel_first_circle(group.speaking_mode, &mentions, responders.len());
            self.pal_group_start_round(group.id, responders, mentions, parallel);
        }
        Ok(posted)
    }

    /// Cindy's `continueRound`: after a round ended, the same Pals (those still active)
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
        self.pal_group_start_round(group_id, responders, Mentions::default(), false);
        Ok(self.pals().group_get(group_id)?)
    }

    /// Cindy's `stopRound`.
    pub(crate) async fn pal_group_stop(&self, group_id: PalGroupId) -> Result<PalGroup> {
        let serial = self.pals().groups().serial(group_id);
        let _guard = serial.lock().await;
        self.pals().group_row(group_id)?;
        self.pal_group_cancel_round(group_id).await;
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

    async fn pal_group_stop_lane(&self, lane: ThreadId) {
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

    fn pal_group_start_round(&self, group_id: PalGroupId, responders: Vec<PalId>, mentions: Mentions, parallel: bool) {
        let round = ActiveRound::new(responders.clone());
        let (id, token) = (round.id, round.token.clone());
        self.pals().groups().start_round(group_id, round);
        self.pals().groups().publish(group_id, None, false);
        let this = self.clone();
        tokio::spawn(async move {
            this.pal_group_run_round(group_id, id, token, RoundState::new(responders, parallel), mentions).await;
        });
    }

    /// Cindy's `runRound`, driven by [`RoundState`].
    async fn pal_group_run_round(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: CancellationToken,
        mut state: RoundState,
        mentions: Mentions,
    ) {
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
                            async move { (pal_id, self.pal_group_take_turn(group_id, id, &token, pal_id, &mentions).await) }
                        })
                        .collect();
                    // Each reply posts as it arrives.
                    while let Some((pal_id, outcome)) = turns.next().await {
                        let result = self.pal_group_settle(group_id, id, &token, pal_id, outcome, &state);
                        state.record(pal_id, result);
                    }
                }
                RoundStep::Turn(pal_id) => {
                    let outcome = self.pal_group_take_turn(group_id, id, &token, pal_id, &mentions).await;
                    let result = self.pal_group_settle(group_id, id, &token, pal_id, outcome, &state);
                    state.record(pal_id, result);
                }
                RoundStep::End { round_end } => {
                    if round_end && !token.is_cancelled() {
                        let marker = NewMessage {
                            author: PalGroupAuthor::System,
                            text: String::new(),
                            mentions: state.responders().to_vec(),
                            mention_all: false,
                            kind: PalGroupMessageKind::RoundEnd,
                            notice: None,
                            client_id: None,
                        };
                        if let Err(error) = self.pals().group_append(group_id, &marker) {
                            tracing::warn!(%group_id, %error, "could not end a Pal group round");
                        }
                    }
                    break;
                }
            }
        }
        self.pals().groups().finish_round(group_id, id);
        self.pals().groups().publish(group_id, None, false);
    }

    /// Post a turn's outcome to the timeline and say what it means for the round.
    fn pal_group_settle(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: &CancellationToken,
        pal_id: PalId,
        outcome: LaneOutcome,
        state: &RoundState,
    ) -> TurnResult {
        if token.is_cancelled() {
            return TurnResult::Cancelled;
        }
        let (message, result) = match outcome {
            LaneOutcome::Reply(text) if state.has_room() => (
                NewMessage {
                    author: PalGroupAuthor::Pal { pal_id },
                    text: rounds::clamp_chars(text.trim(), MAX_PAL_REPLY_CHARS),
                    mentions: Vec::new(),
                    mention_all: false,
                    kind: PalGroupMessageKind::Message,
                    notice: None,
                    client_id: None,
                },
                TurnResult::Reply,
            ),
            LaneOutcome::Reply(_) | LaneOutcome::Silent => return TurnResult::Silent,
            LaneOutcome::Cancelled => return TurnResult::Cancelled,
            LaneOutcome::Failed(notice, detail) => {
                (NewMessage::notice(pal_id, notice, rounds::clamp_chars(&detail, FAILURE_DETAIL_MAX_CHARS)), TurnResult::Failed)
            }
        };
        if let Err(error) = self.pals().group_append(group_id, &message) {
            tracing::warn!(%group_id, %pal_id, %error, "could not post a Pal's group turn");
            return TurnResult::Failed;
        }
        if result == TurnResult::Reply {
            self.pals().groups().update_round(group_id, id, |round| round.posted += 1);
        }
        result
    }

    /// Cindy's `takeTurn` and `runMemberTurn`: build the Pal's delta prompt from what it
    /// has not seen, send it to the Pal's group conversation and wait for the answer.
    async fn pal_group_take_turn(
        &self,
        group_id: PalGroupId,
        id: uuid::Uuid,
        token: &CancellationToken,
        pal_id: PalId,
        mentions: &Mentions,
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
        let delta = match self.pals().group_messages_since(group_id, member.last_seen_seq) {
            Ok(delta) => delta,
            Err(error) => return LaneOutcome::Failed(PalGroupNotice::MemberFailed, error.to_string()),
        };
        let delivered_through = delta.last().map_or(member.last_seen_seq, |message| message.seq);
        let others: Vec<DeltaMessage> = delta
            .iter()
            .filter(|message| message.author != PalGroupAuthor::Pal { pal_id })
            .filter_map(|message| {
                let from = match message.author {
                    PalGroupAuthor::User => "user".to_owned(),
                    PalGroupAuthor::Pal { pal_id: author } => name_of(author).unwrap_or_else(|| "A Pal who left".to_owned()),
                    PalGroupAuthor::System => return None,
                };
                match (message.kind, message.notice) {
                    (PalGroupMessageKind::Message, _) => {
                        Some(DeltaMessage::Said { from, text: rounds::clamp_chars(&message.text, MAX_DELTA_MESSAGE_CHARS) })
                    }
                    // Only another Pal's failed attempt is worth telling (Cindy keeps notices with a failure detail).
                    (PalGroupMessageKind::Notice, Some(notice @ (PalGroupNotice::MemberFailed | PalGroupNotice::MemberTimeout))) => {
                        Some(DeltaMessage::Failure {
                            from,
                            text: String::new(),
                            failure: HistoricalFailure { code: rounds::notice_code(notice).to_owned(), sequence: message.seq },
                        })
                    }
                    _ => None,
                }
            })
            .collect();
        let omitted = others.len().saturating_sub(MAX_DELTA_MESSAGES);
        let recent = others[omitted..].to_vec();
        let addressed = if mentions.all {
            Some(Addressed::Everyone)
        } else if mentions.pal_ids.contains(&pal_id) {
            Some(Addressed::You)
        } else {
            None
        };
        let prompt = rounds::turn_prompt(&TurnPromptInput {
            group_name: group.name.clone(),
            pal_name,
            peer_names: names.iter().filter(|(id, _)| *id != pal_id).map(|(_, name)| name.clone()).collect(),
            addressed,
            messages: recent,
            omitted,
            previous_turn_interrupted: self.pals().groups().take_interrupted(lane),
        });
        if token.is_cancelled() {
            return LaneOutcome::Cancelled;
        }
        self.pals().groups().update_round(group_id, id, |round| {
            round.speaking.insert(pal_id, lane);
        });
        self.pals().groups().publish(group_id, None, false);
        let outcome = self.pal_group_dispatch(lane, UserMessage::text(prompt), token, || {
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
            return Ok(lane);
        }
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
            "title": format!("{} in {}", pal.profile.name.trim(), group.name),
        }))?;
        let thread = self.create_thread(params).await?;
        if let Some(old) = member.lane_thread_id
            && let Err(error) = self.pals().unlink(old)
        {
            tracing::warn!(thread_id = %old, %error, "could not unlink a Pal's old group conversation");
        }
        self.pals().link(pal.id, thread.id, LinkRole::Group)?;
        self.pals().group_set_lane(group.id, pal.id, Some(thread.id))?;
        self.pals().record_event(pal.id, "group_lane_created", Some(&thread.id.to_string()));
        Ok(thread.id)
    }

    /// Cindy's `dispatchAndWait`: send the turn, then wait for it to settle, to be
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

    /// Cindy's `settleLaneTurn`: the turn's final reply, or silence, or the failure.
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
