//! A Pal chat never makes the person wait: a follow-up queued behind a running
//! turn joins that turn on its own. Every doubt, and every refusal, leaves the
//! row queued exactly where it was, so it dispatches as the next turn instead.

use super::*;
use crate::pals::LinkRole;

impl Orchestrator {
    /// Whether this thread is one of a Pal's own chats. Group lanes, chat-app
    /// lanes and review runs keep their own delivery rules.
    pub(crate) fn is_pal_chat(&self, thread_id: ThreadId) -> bool {
        self.inner
            .pals
            .link_of(thread_id)
            .is_some_and(|(_, role)| matches!(role, LinkRole::Canonical | LinkRole::History | LinkRole::Thread | LinkRole::Routine))
    }

    /// Whether a queued row of this thread is on its way into the running turn.
    pub(super) fn queue_joining(&self, thread_id: ThreadId) -> Option<MessageId> {
        self.inner.queue_joining.lock().unwrap_or_else(|poison| poison.into_inner()).get(&thread_id).copied()
    }

    /// Refuse a queue change to a row already being handed to the agent.
    pub(super) fn ensure_not_joining(&self, thread_id: ThreadId, id: MessageId) -> Result<()> {
        anyhow::ensure!(
            self.queue_joining(thread_id) != Some(id),
            "The next follow-up is already sending; refresh the queue and try again"
        );
        Ok(())
    }

    /// The queue worker met a busy thread. If `queued` is the head of a Pal
    /// chat's queue and may join the turn, hand it over on its own task, so a
    /// slow harness never holds up other queues.
    pub(super) fn pal_join_queued(&self, thread: &Thread, queued: methods::QueuedMessage) -> Result<()> {
        if !self.pal_row_may_join(thread, &queued)? {
            return Ok(());
        }
        let id = queued.id;
        {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            let head = self.inner.store.queue_list(Some(thread.id))?.into_iter().find(|item| !item.paused);
            // Edited since the worker read it, reordered, or open in an editor.
            if !head.is_some_and(|head| head.id == id && head.message == queued.message) || self.queue_edit_held(thread.id, id) {
                return Ok(());
            }
            self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.insert(thread.id, id);
            self.inner.queue_joining.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.insert(thread.id, id);
        }
        let this = self.clone();
        let thread_id = thread.id;
        tokio::spawn(async move {
            let delivered = this.join_running_turn(queued).await;
            this.inner.queue_joining.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&thread_id);
            this.release_queue_claim(thread_id, id);
            // The next row may join now. A row still queued waits for the
            // worker's short timer instead, so it never spins.
            if delivered {
                this.inner.queue_wakeup.notify_one();
            }
        });
        Ok(())
    }

    /// The checks that need only stored state.
    fn pal_row_may_join(&self, thread: &Thread, queued: &methods::QueuedMessage) -> Result<bool> {
        let parts = &queued.message.parts;
        // A person's message or delegated results. Thread messages and system
        // rows keep their own queued delivery, and commands start a turn.
        let foreign = parts.iter().any(|part| matches!(part, ContentPart::ThreadMessage { .. } | ContentPart::SystemRow { .. }));
        let command = matches!(parts.first(), Some(ContentPart::Text { text }) if text.trim_start().starts_with('/'));
        if thread.status != ThreadStatus::Running
            || foreign
            || command
            || !self.is_pal_chat(thread.id)
            || self.pal_paused(thread.id)
            || self.ensure_pal_model(thread.id).is_err()
            || !delegation::harness_supports_steer(thread.provider.kind)
            || self.is_schedule_message(queued.id)?
            || !self.inner.store.approvals_pending(Some(thread.id))?.is_empty()
        {
            return Ok(false);
        }
        // Queued for another model, account or permission mode than the turn
        // runs with: it waits for the turn that applies them.
        let target = self.thread_target(thread.id)?.target;
        if let Some(saved) = self.inner.store.meta_get(&format!("queue_target:{}", queued.id))?
            && serde_json::from_str::<SessionTarget>(&saved)? != target
        {
            return Ok(false);
        }
        if let Some(saved) = self.inner.store.meta_get(&format!("queue_permission:{}", queued.id))?
            && serde_json::from_str::<PermissionMode>(&saved)? != thread.permission_mode
        {
            return Ok(false);
        }
        Ok(self.pending_permission_for(thread, &target.provider)?.is_none_or(|mode| mode == thread.permission_mode)
            && self.queued_revoked(queued.id, &target).is_none())
    }

    /// Returns whether the row left the queue.
    async fn join_running_turn(&self, queued: methods::QueuedMessage) -> bool {
        let (thread_id, id) = (queued.thread_id, queued.id);
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else {
            return false;
        };
        let turn_id = {
            let turn = live.turn.lock().await;
            match turn.as_ref().filter(|turn| !turn.completed && turn.internal.is_none() && turn.login_recovery.is_none()) {
                Some(active) => active.id,
                None => return false,
            }
        };
        // The turn's own first message is not with the agent yet: joining now
        // would put this one ahead of it.
        if *live.steers.starting.lock().unwrap_or_else(|poison| poison.into_inner()) == Some(turn_id) {
            return false;
        }
        // Harnesses that only confirm a steer later (Cursor SDK, Grok) keep
        // the queue: a revert has to put the row back where it was.
        if live.session.steer_may_pend() {
            return false;
        }
        let refused = |orchestrator: &Self| {
            orchestrator.inner.queue_refused.lock().unwrap_or_else(|poison| poison.into_inner()).insert((turn_id, id));
        };
        if self.inner.queue_refused.lock().unwrap_or_else(|poison| poison.into_inner()).contains(&(turn_id, id)) {
            return false;
        }
        // The turn pinned its Plan or Default mode when it started.
        match (self.inner.store.meta_get(&format!("turn_interaction:{turn_id}")), self.inner.store.thread_get(thread_id)) {
            (Ok(pinned), Ok(Some(thread))) if pinned.as_deref().is_none_or(|mode| mode == thread.interaction_mode.as_str()) => {}
            (Ok(_), Ok(_)) => return false,
            (Err(error), _) | (_, Err(error)) => {
                tracing::warn!(%thread_id, %error, "could not check a Pal's running turn");
                return false;
            }
        }
        match self.steer_from(queued.clone(), SteerSource::Queue, Some(turn_id)).await {
            Ok(sent) if !sent.queued => {
                // Recording the steer already consumed the row in the store;
                // this tells open clients to drop it from their queue.
                if let Err(error) = self.emit(thread_id, None, EventPayload::MessageRemoved { message_id: id }) {
                    tracing::warn!(%thread_id, %error, "could not announce that a queued message joined the turn");
                }
                true
            }
            Ok(_) => false,
            Err(error) => {
                tracing::debug!(%thread_id, %error, "a queued message stays queued instead of joining the turn");
                let for_good = matches!(
                    error.downcast_ref::<koko_drivers::DriverError>(),
                    Some(koko_drivers::DriverError::SteerFallback | koko_drivers::DriverError::Unsupported(_))
                ) || error.downcast_ref::<image_capability::ImageInputRefused>().is_some()
                    || error.downcast_ref::<audio_capability::AudioInputRefused>().is_some();
                let unanswered = error.downcast_ref::<SteerTimedOut>().is_some();
                if for_good || unanswered {
                    refused(self);
                }
                // The agent may or may not have it, so only the person can send it again.
                if unanswered
                    && let Err(error) = self.emit(
                        thread_id,
                        None,
                        EventPayload::MessageQueueUpdated { message: methods::QueuedMessage { paused: true, ..queued } },
                    )
                {
                    tracing::warn!(%thread_id, %error, "could not pause a message the agent did not answer for");
                }
                false
            }
        }
    }

    /// Whether this response is being stopped: nothing queued may join it.
    pub(super) fn turn_is_stopping(&self, live: &LiveSession, thread_id: ThreadId, turn_id: TurnId, response_id: Uuid) -> Result<bool> {
        Ok(*live.steers.interrupted.lock().unwrap_or_else(|poison| poison.into_inner()) == Some(response_id)
            // Stop is recorded before the interrupt reaches the turn.
            || self.inner.store.meta_get(&format!("pal_stopped:{thread_id}"))?.is_some_and(|stopped| stopped == turn_id.to_string()))
    }

    /// Claude withdrew a steer it had not read (Stop): it was recorded as sent,
    /// so it goes back to the queue under a new id. The stopped turn pauses it.
    pub(super) fn requeue_withdrawn_steer(&self, thread_id: ThreadId, message_id: MessageId) -> Result<()> {
        let Some((thread, turn_id, message)) = self.inner.store.steering_receipt(message_id)? else {
            return Ok(());
        };
        if thread != thread_id {
            return Ok(());
        }
        self.enqueue(methods::QueuedMessage { id: Uuid::now_v7(), thread_id, message, paused: false })?;
        let provider = self.provider_name(thread_id).unwrap_or("The agent");
        self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::ProviderNotice {
                level: NoticeLevel::Warning,
                text: format!("{provider} stopped before it read your message. It's queued again."),
                data: None,
                problem: None,
            },
        )?;
        Ok(())
    }

    /// `threads.send` from a person. A Pal chat takes it even while busy: it is
    /// queued, and joins the running turn from there.
    pub async fn send_or_queue_for_pal(&self, mut params: methods::ThreadsSendParams) -> Result<methods::ThreadsSendResult> {
        // A one-turn interaction mode cannot ride the queue, and a command
        // only means what it says when it starts a turn.
        if params.interaction_mode.is_some() || is_compact_message(&params.message) || !self.is_pal_chat(params.thread_id) {
            return self.send_client_message(params).await;
        }
        let id = *params.message_id.get_or_insert_with(Uuid::now_v7);
        let thread_id = params.thread_id;
        let message = params.message.clone();
        match self.send_client_message(params).await {
            Err(error) if error.downcast_ref::<ThreadBusy>().is_some() => {
                self.enqueue(methods::QueuedMessage { id, thread_id, message, paused: false })?;
                Ok(methods::ThreadsSendResult { turn_id: Uuid::nil(), message_id: id, queued: true, pal_consultation_ids: Vec::new() })
            }
            result => result,
        }
    }

    /// A Koko restart is not the person pressing Stop: a turn it cut off does
    /// not pause a Pal's queue. A turn the person did stop stays paused.
    pub(super) fn pal_release_queue_after_host_stop(&self, thread_id: ThreadId, turn_id: TurnId) {
        if !self.is_pal_chat(thread_id) {
            return;
        }
        let released = (|| -> Result<()> {
            if self.inner.store.meta_get(&format!("pal_stopped:{thread_id}"))?.is_some_and(|stopped| stopped == turn_id.to_string()) {
                return Ok(());
            }
            self.acknowledge_turn_hold(thread_id, turn_id)
        })();
        if let Err(error) = released {
            tracing::warn!(%thread_id, %error, "a Pal's queue stays paused after the restart");
        }
    }

    /// Remember which turn the person stopped, so a restart right after does
    /// not release that Pal's queue.
    pub(super) fn pal_record_stop(&self, thread_id: ThreadId) {
        if !self.is_pal_chat(thread_id) {
            return;
        }
        let recorded = (|| -> Result<()> {
            if let Some(turn_id) = self.inner.store.latest_event_of_kinds(thread_id, &["turn_started"])?.and_then(|event| event.turn_id) {
                self.inner.store.meta_set(&format!("pal_stopped:{thread_id}"), &turn_id.to_string())?;
            }
            Ok(())
        })();
        // Stop must still happen; only a restart right after it would release the queue.
        if let Err(error) = recorded {
            tracing::warn!(%thread_id, %error, "could not record that the person stopped this Pal");
        }
    }
}
