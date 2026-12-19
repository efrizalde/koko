// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.

//! Pal group chats: groups, members and the timeline ([`PalService`]'s share), plus
//! the in-memory state of running rounds ([`GroupRuntime`]). Ported from Cindy's
//! `botGroupChatService.ts` housekeeping (`createGroup`, `updateGroup`, `listMessages`).
//! Rounds themselves run in `orchestrator/pal_groups.rs`, since they drive threads.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{DateTime, Utc};
use koko_protocol::{
    MessageId, PAL_GROUP_MAX_MEMBERS, PAL_GROUP_MIN_MEMBERS, PAL_GROUP_NAME_MAX_CHARS, PAL_GROUP_PAGE_SIZE, PAL_GROUP_PROMPT_MAX_CHARS,
    PalGroup, PalGroupId, PalGroupMember, PalGroupMemberStatus, PalGroupMessage, PalGroupRound, PalGroupsChangedNotification,
    PalGroupsCreateParams, PalGroupsMessagesParams, PalGroupsMessagesResult, PalGroupsUpdateParams, PalId, PalStatus, ThreadId, TurnId,
};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use super::groups_store::{GroupRow, MemberRow, NewMessage};
use super::{PalError, PalResult, PalService, check_len};

/// How a turn in a Pal's group conversation ended, sent by the orchestrator when any
/// thread's turn settles so a waiting round can pick it up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LaneTurnEnd {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    /// `None` when the turn completed normally; otherwise why it did not.
    pub failure: Option<String>,
    pub terminal_message_id: Option<MessageId>,
}

/// A round that is running in one group.
#[derive(Debug, Clone)]
pub(crate) struct ActiveRound {
    pub id: uuid::Uuid,
    pub token: CancellationToken,
    pub responders: Vec<PalId>,
    /// The Pals speaking now, with their conversation.
    pub speaking: HashMap<PalId, ThreadId>,
    pub posted: u32,
    pub started_at: DateTime<Utc>,
}

impl ActiveRound {
    pub(crate) fn new(responders: Vec<PalId>) -> Self {
        Self {
            id: uuid::Uuid::now_v7(),
            token: CancellationToken::new(),
            responders,
            speaking: HashMap::new(),
            posted: 0,
            started_at: Utc::now(),
        }
    }

    fn wire(&self) -> PalGroupRound {
        let mut speaking: Vec<PalId> = self.speaking.keys().copied().collect();
        speaking.sort_by_key(|pal| self.responders.iter().position(|other| other == pal).unwrap_or(usize::MAX));
        PalGroupRound { id: self.id, responders: self.responders.clone(), speaking, posted: self.posted, started_at: self.started_at }
    }
}

/// In-memory group chat state, shared by every caller.
pub(crate) struct GroupRuntime {
    changed: broadcast::Sender<PalGroupsChangedNotification>,
    lane_turns: broadcast::Sender<LaneTurnEnd>,
    rounds: Mutex<HashMap<PalGroupId, ActiveRound>>,
    /// One send, continue or stop at a time per group (Cindy's per-group queue).
    serial: Mutex<HashMap<PalGroupId, Arc<tokio::sync::Mutex<()>>>>,
    /// Conversations whose last turn was stopped before it was posted.
    interrupted: Mutex<HashSet<ThreadId>>,
}

impl Default for GroupRuntime {
    fn default() -> Self {
        Self {
            changed: broadcast::channel(256).0,
            lane_turns: broadcast::channel(256).0,
            rounds: Mutex::default(),
            serial: Mutex::default(),
            interrupted: Mutex::default(),
        }
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl GroupRuntime {
    pub(crate) fn subscribe(&self) -> broadcast::Receiver<PalGroupsChangedNotification> {
        self.changed.subscribe()
    }

    pub(crate) fn publish(&self, group_id: PalGroupId, seq: Option<u64>, deleted: bool) {
        let _ = self.changed.send(PalGroupsChangedNotification { group_id, seq, deleted });
    }

    /// Hear every turn that ends from now on. Subscribe before sending a turn, so its end
    /// cannot slip by.
    pub(crate) fn lane_turns(&self) -> broadcast::Receiver<LaneTurnEnd> {
        self.lane_turns.subscribe()
    }

    /// A thread's turn ended. Cheap when no round is waiting.
    pub(crate) fn turn_ended(&self, end: LaneTurnEnd) {
        if self.lane_turns.receiver_count() > 0 {
            let _ = self.lane_turns.send(end);
        }
    }

    pub(crate) fn serial(&self, group_id: PalGroupId) -> Arc<tokio::sync::Mutex<()>> {
        locked(&self.serial).entry(group_id).or_default().clone()
    }

    pub(crate) fn round(&self, group_id: PalGroupId) -> Option<ActiveRound> {
        locked(&self.rounds).get(&group_id).cloned()
    }

    pub(crate) fn start_round(&self, group_id: PalGroupId, round: ActiveRound) {
        locked(&self.rounds).insert(group_id, round);
    }

    /// Run `change` on the group's round when it is still round `id`.
    pub(crate) fn update_round(&self, group_id: PalGroupId, id: uuid::Uuid, change: impl FnOnce(&mut ActiveRound)) {
        if let Some(round) = locked(&self.rounds).get_mut(&group_id)
            && round.id == id
        {
            change(round);
        }
    }

    /// Forget round `id` when it is still the group's round.
    pub(crate) fn finish_round(&self, group_id: PalGroupId, id: uuid::Uuid) {
        let mut rounds = locked(&self.rounds);
        if rounds.get(&group_id).is_some_and(|round| round.id == id) {
            rounds.remove(&group_id);
        }
    }

    /// Take the group's round away and cancel it. Returns the conversations that were
    /// speaking, each now marked as interrupted, for the caller to stop.
    pub(crate) fn cancel_round(&self, group_id: PalGroupId) -> Option<Vec<ThreadId>> {
        let round = locked(&self.rounds).remove(&group_id)?;
        round.token.cancel();
        let lanes: Vec<ThreadId> = round.speaking.values().copied().collect();
        locked(&self.interrupted).extend(lanes.iter().copied());
        Some(lanes)
    }

    pub(crate) fn mark_interrupted(&self, thread_id: ThreadId) {
        locked(&self.interrupted).insert(thread_id);
    }

    /// Whether the conversation's last turn was stopped, clearing the mark.
    pub(crate) fn take_interrupted(&self, thread_id: ThreadId) -> bool {
        locked(&self.interrupted).remove(&thread_id)
    }

    pub(crate) fn forget(&self, group_id: PalGroupId) {
        locked(&self.serial).remove(&group_id);
    }
}

fn check_name(name: &str) -> PalResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(PalError::Invalid("A group needs a name.".into()));
    }
    check_len("The group name", name, PAL_GROUP_NAME_MAX_CHARS)?;
    Ok(name.to_owned())
}

impl PalService {
    pub(crate) fn groups(&self) -> &GroupRuntime {
        &self.inner.groups
    }

    fn group_wire(&self, row: GroupRow, last_message: Option<PalGroupMessage>) -> PalGroup {
        PalGroup {
            id: row.id,
            name: row.name,
            reply_mode: row.reply_mode,
            speaking_mode: row.speaking_mode,
            members: row.members.iter().map(MemberRow::wire).collect(),
            group_prompt: row.group_prompt,
            created_at: row.created_at,
            updated_at: row.updated_at,
            round: self.inner.groups.round(row.id).map(|round| round.wire()),
            last_message,
        }
    }

    /// Every group, newest activity first.
    pub(crate) fn groups_list(&self) -> PalResult<Vec<PalGroup>> {
        let rows = self.with_db(|db| {
            let mut out = Vec::new();
            for row in db.groups()? {
                let last = db.last_message(row.id)?;
                out.push((row, last));
            }
            Ok(out)
        })?;
        Ok(rows.into_iter().map(|(row, last)| self.group_wire(row, last)).collect())
    }

    pub(crate) fn group_get(&self, id: PalGroupId) -> PalResult<PalGroup> {
        let (row, last) = self.with_db(|db| Ok((db.group(id)?, db.last_message(id)?)))?;
        Ok(self.group_wire(row, last))
    }

    pub(crate) fn group_row(&self, id: PalGroupId) -> PalResult<GroupRow> {
        self.with_db(|db| db.group(id))
    }

    /// Check a member list: one to six distinct Pals that exist and are not being deleted.
    fn check_members(&self, members: &[PalGroupMember]) -> PalResult<()> {
        if !(PAL_GROUP_MIN_MEMBERS..=PAL_GROUP_MAX_MEMBERS).contains(&members.len()) {
            return Err(PalError::Invalid(format!("A group needs {PAL_GROUP_MIN_MEMBERS} to {PAL_GROUP_MAX_MEMBERS} Pals.")));
        }
        let mut seen = HashSet::new();
        for member in members {
            if !seen.insert(member.pal_id) {
                return Err(PalError::Invalid("A Pal can be in a group once.".into()));
            }
            let row = self.with_db(|db| db.get(member.pal_id))?;
            if !matches!(row.status, PalStatus::Active | PalStatus::Paused | PalStatus::Error) {
                return Err(PalError::Invalid(format!("{} cannot join a group right now.", row.profile.name.trim())));
            }
        }
        Ok(())
    }

    pub(crate) fn group_create(&self, params: PalGroupsCreateParams) -> PalResult<PalGroup> {
        let name = check_name(&params.name)?;
        let group_prompt = params.group_prompt.unwrap_or_default();
        check_len("The group instructions", &group_prompt, PAL_GROUP_PROMPT_MAX_CHARS)?;
        let members: Vec<PalGroupMember> = params
            .pal_ids
            .iter()
            .map(|pal_id| PalGroupMember { pal_id: *pal_id, status: PalGroupMemberStatus::Active, settings: Default::default() })
            .collect();
        self.check_members(&members)?;
        let now = Utc::now();
        let row = GroupRow {
            id: uuid::Uuid::now_v7(),
            name,
            reply_mode: params.reply_mode.unwrap_or_default(),
            speaking_mode: params.speaking_mode.unwrap_or_default(),
            group_prompt,
            created_at: now,
            updated_at: now,
            members: members
                .iter()
                .map(|member| MemberRow {
                    pal_id: member.pal_id,
                    status: member.status,
                    settings: member.settings.clone(),
                    last_seen_seq: 0,
                    lane_thread_id: None,
                })
                .collect(),
        };
        self.with_db(|db| db.group_insert(&row))?;
        self.inner.groups.publish(row.id, None, false);
        self.group_get(row.id)
    }

    /// Apply an edit. Returns the group, the conversations of removed members, and
    /// whether the members changed (which stops a running round).
    pub(crate) fn group_update(&self, params: PalGroupsUpdateParams) -> PalResult<(PalGroup, Vec<ThreadId>, bool)> {
        let mut row = self.with_db(|db| db.group(params.group_id))?;
        if let Some(name) = params.name {
            row.name = check_name(&name)?;
        }
        if let Some(mode) = params.reply_mode {
            row.reply_mode = mode;
        }
        if let Some(mode) = params.speaking_mode {
            row.speaking_mode = mode;
        }
        if let Some(prompt) = params.group_prompt {
            check_len("The group instructions", &prompt, PAL_GROUP_PROMPT_MAX_CHARS)?;
            row.group_prompt = prompt;
        }
        let mut removed = Vec::new();
        let mut members_changed = false;
        if let Some(members) = &params.members {
            self.check_members(members)?;
            let before: Vec<PalGroupMember> = row.members.iter().map(MemberRow::wire).collect();
            members_changed = &before != members;
        }
        self.with_db(|db| {
            db.group_update(&row)?;
            if let Some(members) = &params.members
                && members_changed
            {
                removed = db.group_set_members(row.id, members)?;
            }
            Ok(())
        })?;
        self.inner.groups.publish(row.id, None, false);
        Ok((self.group_get(row.id)?, removed, members_changed))
    }

    /// Delete a group; returns its Pals' conversations for the caller to remove.
    pub(crate) fn group_delete(&self, id: PalGroupId) -> PalResult<Vec<ThreadId>> {
        let lanes = self.with_db(|db| db.group_delete(id))?;
        self.inner.groups.forget(id);
        self.inner.groups.publish(id, None, true);
        Ok(lanes)
    }

    pub(crate) fn group_messages(&self, params: &PalGroupsMessagesParams) -> PalResult<PalGroupsMessagesResult> {
        let limit = params.limit.unwrap_or(PAL_GROUP_PAGE_SIZE).clamp(1, PAL_GROUP_PAGE_SIZE);
        self.with_db(|db| db.group(params.group_id).map(|_| ()))?;
        let (messages, has_more) = self.with_db(|db| db.messages(params.group_id, params.before_seq, params.after_seq, limit))?;
        Ok(PalGroupsMessagesResult { messages, has_more })
    }

    /// Append to the timeline and tell clients. A repeated `client_id` returns the first
    /// message and `false`.
    pub(crate) fn group_append(&self, group_id: PalGroupId, message: &NewMessage) -> PalResult<(PalGroupMessage, bool)> {
        let (posted, created) = self.with_db(|db| db.message_append(group_id, message))?;
        if created {
            self.inner.groups.publish(group_id, Some(posted.seq), false);
        }
        Ok((posted, created))
    }

    pub(crate) fn group_last_message(&self, group_id: PalGroupId) -> PalResult<Option<PalGroupMessage>> {
        self.with_db(|db| db.last_message(group_id))
    }

    /// What a Pal has not seen yet: messages and notices after `seq`.
    pub(crate) fn group_messages_since(&self, group_id: PalGroupId, seq: u64) -> PalResult<Vec<PalGroupMessage>> {
        self.with_db(|db| db.messages_since(group_id, seq))
    }

    pub(crate) fn group_member_seen(&self, group_id: PalGroupId, pal_id: PalId, seq: u64) -> PalResult<()> {
        self.with_db(|db| db.member_seen(group_id, pal_id, seq))
    }

    pub(crate) fn group_set_lane(&self, group_id: PalGroupId, pal_id: PalId, thread_id: Option<ThreadId>) -> PalResult<()> {
        self.with_db(|db| db.member_set_lane(group_id, pal_id, thread_id))
    }

    /// The group whose conversation `thread_id` is.
    pub(crate) fn group_of_lane(&self, thread_id: ThreadId) -> Option<GroupRow> {
        match self.with_db(|db| match db.group_of_lane(thread_id)? {
            Some((group_id, _)) => db.group(group_id).map(Some),
            None => Ok(None),
        }) {
            Ok(group) => group,
            Err(error) => {
                tracing::warn!(%thread_id, %error, "could not read the group of a Pal conversation");
                None
            }
        }
    }
}

#[cfg(test)]
#[path = "groups_tests.rs"]
mod tests;
