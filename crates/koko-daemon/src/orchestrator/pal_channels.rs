// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Chat-app connections at work (#248), ported from the upstream bot connection runtime and
//! companion lane runtime: the supervisor that keeps each enabled connection running, and
//! the path of one message from a chat to the Pal's lane thread and back.
//!
//! A message is delivered once (its platform id is remembered as a hash), checked against
//! who may talk, routed to its chat's lane (created the first time, keyed by a hash of the
//! chat's ids), and sent as a turn through the group chats' turn runner. Guest turns run
//! with the memory tool closed unless the owner allowed guest memory, and in a lane whose
//! prompt withholds the owner's "About you". The Pal's final reply is posted back, split
//! at the platform's limit.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use chrono::Utc;
use koko_protocol::methods::{HelperTextFeature, ThreadsCreateParams};
use koko_protocol::{
    ContentPart, PalChannelGuestAccess, PalChannelId, PalChannelProvider, PalChannelStatus, PalChannelTestResult, PalStatus,
    PermissionMode, ProviderInstance, ThreadId, ThreadStatus, UserMessage,
};
use tokio_util::sync::CancellationToken;

use super::Orchestrator;
use super::pal_groups::LaneOutcome;
use crate::pals::LinkRole;
use crate::pals::channels::discord::Discord;
use crate::pals::channels::judge::{self, JudgeInput, Verdict};
use crate::pals::channels::slack::Slack;
use crate::pals::channels::supervisor::{self, Host};
use crate::pals::channels::telegram::Telegram;
use crate::pals::channels::{
    self, ChannelRow, ChatKind, ContextLine, InboundMessage, LaneRow, LiveStatus, Speaker, StreakVerdict, Transport, TurnAccess, secrets,
};

/// How often the supervisor looks again without being woken.
const RECONCILE_EVERY: Duration = Duration::from_secs(60);
/// How long a stopping connection gets to close cleanly.
const STOP_GRACE: Duration = Duration::from_secs(5);
/// How long a token check may take.
const TEST_TIMEOUT: Duration = Duration::from_secs(20);

/// A connection the supervisor started.
struct Running {
    /// What it was started with; a change restarts it.
    fingerprint: (PalChannelProvider, u64),
    cancel: CancellationToken,
    handle: tokio::task::JoinHandle<()>,
}

/// Build the platform connection for a connection's stored tokens.
fn transport_for(row: &ChannelRow) -> std::result::Result<Arc<dyn Transport>, String> {
    let tokens = secrets::load(row.id, row.provider)?;
    let transport: Arc<dyn Transport> = match row.provider {
        PalChannelProvider::Telegram => Arc::new(Telegram::new(tokens.bot).map_err(|error| error.message)?),
        PalChannelProvider::Discord => Arc::new(Discord::new(tokens.bot).map_err(|error| error.message)?),
        PalChannelProvider::Slack => {
            let app = tokens.app.ok_or_else(|| "Paste the Slack app-level token (xapp-).".to_owned())?;
            Arc::new(Slack::new(tokens.bot, app).map_err(|error| error.message)?)
        }
    };
    Ok(transport)
}

/// The supervisor's side of one running connection.
struct ChannelHost {
    orchestrator: Orchestrator,
    channel_id: PalChannelId,
    /// Stops turns in flight: the daemon's shutdown, not the connection's own stop, so a
    /// reconnect does not lose a reply being written.
    turns: CancellationToken,
}

#[async_trait]
impl Host for ChannelHost {
    fn status(&self, status: PalChannelStatus, reason: Option<String>, bot_name: Option<String>) {
        self.orchestrator.pals().channel_set_live(self.channel_id, LiveStatus { status, reason, bot_name });
    }

    async fn message(self: Arc<Self>, transport: Arc<dyn Transport>, message: InboundMessage) {
        self.orchestrator.pal_channel_message(self.channel_id, transport, message, &self.turns).await;
    }
}

fn place_name(message: &InboundMessage) -> String {
    match (message.kind, &message.chat_name) {
        (ChatKind::Group, Some(name)) if !name.trim().is_empty() => name.trim().to_owned(),
        (ChatKind::Group, _) => "a group chat".to_owned(),
        (ChatKind::Direct, _) => message.sender_name.trim().to_owned(),
    }
}

impl Orchestrator {
    /// Keep every enabled connection of an active Pal running until shutdown. Woken by
    /// connection and Pal changes, and once a minute.
    pub(crate) async fn pal_channels_run(self, shutdown: CancellationToken) {
        let wake = self.pals().channels().wake.clone();
        let mut pal_changes = self.pals().subscribe();
        let mut running: HashMap<PalChannelId, Running> = HashMap::new();
        let mut first = true;
        loop {
            self.pal_channels_reconcile(&mut running, &shutdown, first);
            first = false;
            tokio::select! {
                () = shutdown.cancelled() => break,
                () = wake.notified() => {}
                _ = pal_changes.recv() => {}
                () = tokio::time::sleep(RECONCILE_EVERY) => {}
            }
        }
        for (_, connection) in running.drain() {
            connection.cancel.cancel();
            if tokio::time::timeout(STOP_GRACE, connection.handle).await.is_err() {
                tracing::debug!("a chat app connection did not stop in time");
            }
        }
    }

    fn pal_channels_reconcile(&self, running: &mut HashMap<PalChannelId, Running>, shutdown: &CancellationToken, first: bool) {
        let pals = self.pals();
        let rows = match pals.channel_rows() {
            Ok(rows) => rows,
            Err(error) => {
                tracing::warn!(%error, "could not read the chat app connections");
                return;
            }
        };
        if first {
            secrets::remove_orphans(&rows.iter().map(|row| row.id).collect::<Vec<_>>());
        }
        let mut wanted: HashMap<PalChannelId, (PalChannelProvider, u64)> = HashMap::new();
        for row in &rows {
            if !row.enabled {
                continue;
            }
            if pals.status(row.pal_id) != Some(PalStatus::Active) {
                pals.channel_set_live(
                    row.id,
                    LiveStatus { status: PalChannelStatus::Stopped, reason: Some("Resume the Pal to connect.".into()), bot_name: None },
                );
                continue;
            }
            if !secrets::complete(row.id, row.provider) {
                pals.channel_set_live(
                    row.id,
                    LiveStatus {
                        status: PalChannelStatus::Stopped,
                        reason: Some(format!("Paste the {} tokens to connect.", row.provider.label())),
                        bot_name: None,
                    },
                );
                continue;
            }
            wanted.insert(row.id, (row.provider, pals.channels().revision(row.id)));
        }
        running.retain(|id, connection| {
            let keep = wanted.get(id) == Some(&connection.fingerprint);
            if !keep {
                connection.cancel.cancel();
            }
            keep
        });
        let to_start: Vec<&ChannelRow> = rows.iter().filter(|row| wanted.contains_key(&row.id) && !running.contains_key(&row.id)).collect();
        for row in to_start {
            let Some(fingerprint) = wanted.get(&row.id).copied() else { continue };
            let transport = match transport_for(row) {
                Ok(transport) => transport,
                Err(reason) => {
                    pals.channel_set_live(row.id, LiveStatus { status: PalChannelStatus::Error, reason: Some(reason), bot_name: None });
                    continue;
                }
            };
            let cancel = shutdown.child_token();
            let host = Arc::new(ChannelHost { orchestrator: self.clone(), channel_id: row.id, turns: shutdown.clone() });
            let handle = tokio::spawn(supervisor::run(transport, host, cancel.clone()));
            running.insert(row.id, Running { fingerprint, cancel, handle });
        }
    }

    /// Check a connection's tokens with the platform, without changing anything.
    pub(crate) async fn pal_channel_test(&self, channel_id: PalChannelId) -> Result<PalChannelTestResult> {
        let row = self.pals().channel_row(channel_id)?;
        let transport = match transport_for(&row) {
            Ok(transport) => transport,
            Err(problem) => return Ok(PalChannelTestResult { ok: false, bot_name: None, problem: Some(problem) }),
        };
        let checked = match tokio::time::timeout(TEST_TIMEOUT, transport.check()).await {
            Ok(checked) => checked,
            Err(_) => {
                return Ok(PalChannelTestResult {
                    ok: false,
                    bot_name: None,
                    problem: Some(format!("{} did not answer in time.", row.provider.label())),
                });
            }
        };
        Ok(match checked {
            Ok(bot) => PalChannelTestResult { ok: true, bot_name: Some(bot.display_name), problem: None },
            Err(error) => PalChannelTestResult { ok: false, bot_name: None, problem: Some(error.message) },
        })
    }

    /// One message from a chat app, from delivery to the posted reply.
    pub(super) async fn pal_channel_message(
        &self,
        channel_id: PalChannelId,
        transport: Arc<dyn Transport>,
        message: InboundMessage,
        cancel: &CancellationToken,
    ) {
        let pals = self.pals();
        let Ok(row) = pals.channel_row(channel_id) else { return };
        if !row.enabled {
            return;
        }
        match pals.channel_first_delivery(channel_id, &message.message_key) {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => {
                tracing::warn!(%channel_id, %error, "could not record a chat app message; leaving it unanswered");
                return;
            }
        }
        let line = ContextLine { speaker: message.sender_name.clone(), text: message.text.clone() };
        let Some(who) = channels::admit(&row, &message) else {
            // Someone who may not talk to the Pal, in a chat it is in: still context for the next answer there.
            if message.kind == ChatKind::Group && row.allowed_chat_ids.contains(&message.chat_id) {
                let lane_key = channels::lane_key_hash(&channels::lane_route(channel_id, &message, Speaker::Guest));
                pals.channels().push_context(&lane_key, line);
            }
            return;
        };
        let lane_key = channels::lane_key_hash(&channels::lane_route(channel_id, &message, who));
        let lock = pals.channels().lane_lock(&lane_key);
        let _in_order = lock.lock().await;
        if who == Speaker::Owner {
            pals.channels().owner_spoke(&lane_key);
        }
        let before = if message.kind == ChatKind::Group { pals.channels().push_context(&lane_key, line) } else { Vec::new() };
        let decision = channels::reply_decision(&row, &message);
        if decision == channels::ReplyDecision::Skip {
            return;
        }
        // Before anything calls a model, the judge included.
        if let Err(error) = self.ensure_pal_has_model(row.pal_id) {
            tracing::info!(%channel_id, %error, "a chat app message was not answered");
            if decision == channels::ReplyDecision::Reply {
                let text = match who {
                    Speaker::Owner => error.to_string(),
                    Speaker::Guest => "I could not answer just now.".to_owned(),
                };
                self.pal_channel_post(&transport, &message, who, &text).await;
            }
            return;
        }
        let lane = match self.pal_channel_lane(&row, &message, who, &lane_key).await {
            Ok(lane) => lane,
            Err(error) => {
                tracing::warn!(%channel_id, %error, "could not open the Pal's conversation for a chat");
                if decision == channels::ReplyDecision::Reply {
                    self.pal_channel_post(
                        &transport,
                        &message,
                        who,
                        "I could not open my conversation for this chat. My owner can check Koko.",
                    )
                    .await;
                }
                return;
            }
        };
        if decision == channels::ReplyDecision::Judge && self.pal_channel_judge(row.pal_id, lane, &message, &before).await != Verdict::Reply
        {
            return;
        }
        if who == Speaker::Guest {
            match pals.channels().guest_streak(&lane_key, row.guest_reply_limit) {
                StreakVerdict::Reply => {}
                StreakVerdict::PauseNow => {
                    self.pal_channel_post(&transport, &message, who, "I will wait for my owner before I reply here again.").await;
                    return;
                }
                StreakVerdict::Paused => return,
            }
        }
        if message.kind == ChatKind::Group {
            pals.channels().take_context(&lane_key);
        }
        let (images, notes) = pal_channel_attachments(&transport, &message).await;
        let mut parts = vec![ContentPart::Text { text: channels::turn_text(&message, who, &before, &notes) }];
        parts.extend(images);
        let typing = cancel.child_token();
        if let Some(every) = transport.typing_every() {
            let (transport, target, typing) = (transport.clone(), message.reply.clone(), typing.clone());
            tokio::spawn(async move {
                loop {
                    if let Err(error) = transport.typing(&target).await {
                        tracing::debug!(%error, "could not show the typing indicator");
                    }
                    tokio::select! {
                        () = typing.cancelled() => break,
                        () = tokio::time::sleep(every) => {}
                    }
                }
            });
        }
        let (guest, user_scope) = channels::memory_access(who, row.guest_memory);
        pals.channels().begin_turn(lane, TurnAccess { guest, user_scope });
        let outcome = self.pal_group_dispatch(lane, UserMessage { parts }, cancel, || {}).await;
        pals.channels().end_turn(lane);
        typing.cancel();
        match outcome {
            LaneOutcome::Reply(text) => self.pal_channel_post(&transport, &message, who, &text).await,
            LaneOutcome::Silent | LaneOutcome::Cancelled => {}
            LaneOutcome::Failed(_, detail) => {
                let text = match who {
                    Speaker::Owner if !detail.trim().is_empty() => {
                        format!("I could not answer: {}", channels::clamp_chars(detail.trim(), 300))
                    }
                    _ => "I could not answer just now.".to_owned(),
                };
                self.pal_channel_post(&transport, &message, who, &text).await;
            }
        }
    }

    /// Post a reply, split at the platform's limit, in order. Stops at the first failure.
    async fn pal_channel_post(&self, transport: &Arc<dyn Transport>, message: &InboundMessage, who: Speaker, text: &str) {
        let pieces = channels::split_reply(text, transport.text_limit());
        for (index, piece) in pieces.iter().enumerate() {
            // Only the first piece quotes the message it answers.
            let mut target = message.reply.clone();
            if index > 0 {
                target.reply_to = None;
            }
            if let Err(error) = transport.send(&target, piece).await {
                tracing::warn!(provider = message.provider.as_str(), guest = who == Speaker::Guest, %error, "could not post a Pal reply to a chat");
                return;
            }
        }
    }

    /// The Pal's conversation for this chat, created the first time (or when the old one
    /// was archived or deleted), like a group chat's lane.
    async fn pal_channel_lane(&self, row: &ChannelRow, message: &InboundMessage, who: Speaker, lane_key: &str) -> Result<ThreadId> {
        let pals = self.pals();
        let existing = pals.channel_lane(lane_key)?;
        if let Some(lane) = &existing
            && let Some(thread) = self.inner.store.thread_get(lane.thread_id)?
            && thread.status != ThreadStatus::Archived
            && pals.link_of(lane.thread_id).is_some_and(|(pal_id, role)| pal_id == row.pal_id && role == LinkRole::Channel)
        {
            return Ok(lane.thread_id);
        }
        let pal = pals.get(row.pal_id)?;
        if pal.status != PalStatus::Active {
            return Err(anyhow!("This Pal is not active."));
        }
        let shared = channels::lane_shared(message, who);
        let model = pal.profile.capabilities.model.clone();
        let settings = self.inner.settings.get();
        let provider = model.provider.unwrap_or_else(|| ProviderInstance::default_for(settings.default_provider));
        let permission_mode = if shared {
            match row.guest_access {
                PalChannelGuestAccess::AskOwner => Some(PermissionMode::Supervised),
                PalChannelGuestAccess::Auto => Some(PermissionMode::Auto),
                PalChannelGuestAccess::SameAsOwner => None,
            }
        } else {
            None
        };
        let title = channels::clamp_chars(&format!("{} on {}: {}", pal.profile.name.trim(), row.provider.label(), place_name(message)), 80);
        let params: ThreadsCreateParams = serde_json::from_value(serde_json::json!({
            "provider": provider,
            "model": model.model,
            "effort": model.effort,
            "permission_mode": permission_mode,
            "title": title,
        }))?;
        let thread = self.create_thread(params).await?;
        if let Some(old) = existing
            && let Err(error) = pals.unlink(old.thread_id)
        {
            tracing::warn!(thread_id = %old.thread_id, %error, "could not unlink a Pal's old chat conversation");
        }
        pals.link(pal.id, thread.id, LinkRole::Channel)?;
        let kind = match (message.kind, who) {
            (ChatKind::Direct, Speaker::Owner) => "owner_dm",
            (ChatKind::Direct, Speaker::Guest) => "guest_dm",
            (ChatKind::Group, _) => "group",
        };
        pals.channel_set_lane(&LaneRow {
            lane_key_hash: lane_key.to_owned(),
            channel_id: row.id,
            pal_id: pal.id,
            thread_id: thread.id,
            shared,
            kind: kind.to_owned(),
            created_at: Utc::now(),
        })?;
        pals.record_event(pal.id, "channel_lane_created", Some(&thread.id.to_string()));
        Ok(thread.id)
    }

    /// Upstream ambient reply judge: should the Pal speak up unasked? Unknown is no.
    async fn pal_channel_judge(
        &self,
        pal_id: koko_protocol::PalId,
        lane: ThreadId,
        message: &InboundMessage,
        before: &[ContextLine],
    ) -> Verdict {
        let Ok(Some(thread)) = self.inner.store.thread_get(lane) else { return Verdict::Unknown };
        let Ok(pal) = self.pals().get(pal_id) else { return Verdict::Unknown };
        let context = before.iter().map(|line| format!("{}: {}", line.speaker, line.text)).collect::<Vec<_>>().join("\n");
        let prompt = judge::prompt(&JudgeInput {
            pal_name: &pal.profile.name,
            pal_description: &pal.profile.description,
            group_context: &context,
            speaker: &message.sender_name,
            text: &message.text,
            reply_to: message.quoted.as_ref().map(|quoted| (quoted.author.as_str(), quoted.text.as_str())),
        });
        let judged = self.one_shot_title_path(&thread, HelperTextFeature::ThreadTitles, &prompt, Some(judge::JUDGE_BUDGET), |text| {
            judge::parse(text).map(|verdict| if verdict == Verdict::Reply { "reply".to_owned() } else { "skip".to_owned() })
        });
        match tokio::time::timeout(judge::JUDGE_BUDGET + Duration::from_secs(1), judged).await {
            Ok(Ok(answer)) if answer == "reply" => Verdict::Reply,
            Ok(Ok(_)) => Verdict::Skip,
            Ok(Err(error)) => {
                tracing::debug!(%error, "the ambient reply judge had no answer");
                Verdict::Unknown
            }
            Err(_) => Verdict::Unknown,
        }
    }
}

/// Images small enough are passed in to the turn; anything else is named in a note.
async fn pal_channel_attachments(transport: &Arc<dyn Transport>, message: &InboundMessage) -> (Vec<ContentPart>, Vec<String>) {
    use base64::Engine as _;
    let mut images = Vec::new();
    let mut notes = Vec::new();
    for attachment in message.attachments.iter().take(4) {
        let name = channels::clamp_chars(&attachment.name, 80);
        if !attachment.is_image() {
            notes.push(format!("They also sent a file, {name}, which is not passed on here."));
            continue;
        }
        match transport.download(attachment, channels::MAX_IMAGE_BYTES).await {
            Ok(bytes) => images.push(ContentPart::Image {
                media_type: attachment.media_type.clone(),
                data: base64::engine::general_purpose::STANDARD.encode(bytes),
            }),
            Err(error) => notes.push(format!("They also sent an image, {name}, which could not be passed on: {}", error.message)),
        }
    }
    if message.attachments.len() > 4 {
        notes.push(format!("{} more files were not passed on.", message.attachments.len() - 4));
    }
    (images, notes)
}
