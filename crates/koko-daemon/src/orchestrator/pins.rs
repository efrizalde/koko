//! Pinned messages: the user marks individual transcript messages and finds
//! them again from the environment panel. Pins are current state in the
//! store, maintained by `message_pin_updated` events, so every client of
//! this daemon (desktop, mobile, another machine's window) sees the same
//! list live and after reload.

use anyhow::{Result, anyhow};
use koko_protocol::event::EventPayload;
use koko_protocol::methods::MessagePin;
use koko_protocol::{MessageId, ThreadId};

use super::Orchestrator;

impl Orchestrator {
    /// Pin or unpin one message. Idempotent both ways; returns the thread's
    /// pins in transcript order so the caller converges on the same list
    /// every other client folds from the event.
    pub fn set_message_pin(&self, thread_id: ThreadId, message_id: MessageId, pinned: bool) -> Result<Vec<MessagePin>> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        // A subagent thread is read-only, an inbound record thread is inert,
        // and a moved thread's pins live with it on its new machine.
        self.ensure_not_subagent(thread_id)?;
        self.ensure_not_inbound(thread_id)?;
        if let Some(moved) = &thread.moved {
            return Err(anyhow!(super::move_thread::moved_message(moved)));
        }
        let existing = self.inner.store.message_pin(thread_id, message_id)?;
        if pinned == existing.is_some() {
            return self.inner.store.message_pins(thread_id);
        }
        if !pinned {
            self.emit(thread_id, None, EventPayload::MessagePinUpdated { message_id, pinned: false, pin: None })?;
            return self.inner.store.message_pins(thread_id);
        }
        if self.inner.store.message_pins(thread_id)?.len() >= koko_store::MESSAGE_PINS_MAX {
            return Err(anyhow!(
                "This thread already has {} pinned messages. Unpin one before pinning another.",
                koko_store::MESSAGE_PINS_MAX
            ));
        }
        // The daemon captures turn, position and preview from the log, so a
        // pin can never point at a message that is not in this thread.
        let pin = self
            .inner
            .store
            .message_pin_target(thread_id, message_id)?
            .ok_or_else(|| anyhow!("That message is not in this thread anymore."))?;
        self.emit(thread_id, None, EventPayload::MessagePinUpdated { message_id, pinned: true, pin: Some(pin) })?;
        self.inner.store.message_pins(thread_id)
    }
}
