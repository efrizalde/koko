// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! One connection's life (the upstream `botImConnectionRuntimeCore.ts`): check the tokens,
//! connect, hand messages on, and reconnect with backoff after a drop. A refused token or
//! a bot set up wrong stops it with the reason; the owner's next change starts it again.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use koko_protocol::PalChannelStatus;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{InboundMessage, Transport, TransportEvent};

/// First and longest wait between attempts.
const BACKOFF_FIRST: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// The wait after a drop the platform asked for (a refresh), from a working connection.
const RECONNECT_SOON: Duration = Duration::from_secs(1);

/// Doubling waits, capped, reset once a connection works.
#[derive(Debug, Default, Clone)]
pub(crate) struct Backoff {
    attempt: u32,
}

impl Backoff {
    pub(crate) fn next(&mut self) -> Duration {
        let wait = BACKOFF_FIRST.saturating_mul(1u32 << self.attempt.min(6));
        self.attempt = self.attempt.saturating_add(1);
        wait.min(BACKOFF_MAX)
    }

    pub(crate) fn reset(&mut self) {
        self.attempt = 0;
    }
}

/// Where the connection's status and messages go.
#[async_trait]
pub(crate) trait Host: Send + Sync + 'static {
    fn status(&self, status: PalChannelStatus, reason: Option<String>, bot_name: Option<String>);
    /// One message. Runs on its own task; the host keeps each chat in order.
    async fn message(self: Arc<Self>, transport: Arc<dyn Transport>, message: InboundMessage);
}

/// Sleep, waking early when cancelled.
async fn wait(cancel: &CancellationToken, duration: Duration) {
    tokio::select! {
        () = cancel.cancelled() => {}
        () = tokio::time::sleep(duration) => {}
    }
}

/// Run one connection until `cancel` fires or a problem only the owner can fix stops it.
pub(crate) async fn run<H: Host>(transport: Arc<dyn Transport>, host: Arc<H>, cancel: CancellationToken) {
    let mut backoff = Backoff::default();
    let mut bot_name: Option<String> = None;
    loop {
        if cancel.is_cancelled() {
            host.status(PalChannelStatus::Stopped, None, bot_name);
            return;
        }
        host.status(PalChannelStatus::Connecting, None, bot_name.clone());
        let identified = tokio::select! {
            () = cancel.cancelled() => continue,
            identified = transport.identify() => identified,
        };
        let bot = match identified {
            Ok(bot) => bot,
            Err(error) if error.is_fatal() => {
                host.status(PalChannelStatus::Error, Some(error.message), bot_name);
                return;
            }
            Err(error) => {
                host.status(PalChannelStatus::Error, Some(error.message), bot_name.clone());
                wait(&cancel, backoff.next()).await;
                continue;
            }
        };
        bot_name = Some(bot.display_name.clone());
        let (events_tx, mut events_rx) = mpsc::channel::<TransportEvent>(64);
        let mut connected = false;
        let outcome = {
            let running = transport.run(&bot, &events_tx, &cancel);
            tokio::pin!(running);
            loop {
                // Events first, so everything a connection reported is handled before its end.
                tokio::select! {
                    biased;
                    Some(event) = events_rx.recv() => match event {
                        TransportEvent::Connected => {
                            connected = true;
                            backoff.reset();
                            host.status(PalChannelStatus::Connected, None, bot_name.clone());
                        }
                        TransportEvent::Message(message) => {
                            tokio::spawn(host.clone().message(transport.clone(), *message));
                        }
                    },
                    outcome = &mut running => break outcome,
                }
            }
        };
        drop(events_tx);
        // Messages that arrived just before the drop still count.
        while let Ok(event) = events_rx.try_recv() {
            if let TransportEvent::Message(message) = event {
                tokio::spawn(host.clone().message(transport.clone(), *message));
            }
        }
        if cancel.is_cancelled() {
            continue;
        }
        let delay = match outcome {
            Ok(()) if connected => RECONNECT_SOON,
            Ok(()) => backoff.next(),
            Err(error) if error.is_fatal() => {
                host.status(PalChannelStatus::Error, Some(error.message), bot_name);
                return;
            }
            Err(error) => {
                host.status(PalChannelStatus::Error, Some(error.message), bot_name.clone());
                backoff.next()
            }
        };
        wait(&cancel, delay).await;
    }
}
