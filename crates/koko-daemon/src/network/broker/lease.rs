//! Borrower leases: one borrowed login per bound account, held in memory.
//!
//! Extracted from `broker.rs` without behavior changes: the lease state,
//! expiry and retry rules, and the `LoginSource` a session's driver asks
//! are byte-identical, and the parent module re-exports `Lease` so callers
//! keep their paths. Nothing here logs, stores, or returns a token beyond
//! handing the held login to the driver that asked for it, same as before.

use super::*;
use koko_drivers::login_lend::RenewReason;

/// Whether a retry of a failed borrow asks the lender again. Only a lender that was offline leaves a held, still
/// valid token in use; any refusal is asked again, so a lender that said no is never worked around.
pub(super) fn renew_on_retry(state: &LeaseState) -> bool {
    !(state.login.is_some() && !expiring(state.expires_at) && matches!(state.last_error, Some(BrokerError::Offline(_))))
}

/// Whether a held login dies within the next minute: a session must not start on it.
pub(super) fn expiring(expires_at: Option<DateTime<Utc>>) -> bool {
    expires_at.is_some_and(|at| at.timestamp_millis() < Utc::now().timestamp_millis() + HARD_EXPIRY_MS)
}

// ---- borrower: leases ----

pub(super) type LeaseKey = (ProviderKind, String);

#[derive(Default)]
pub(super) struct LeaseState {
    /// The broker this lease borrowed from.
    pub(super) broker: String,
    pub(super) loan_id: Option<String>,
    pub(super) generation: u32,
    pub(super) login: Option<BorrowedLogin>,
    pub(super) expires_at: Option<DateTime<Utc>>,
    pub(super) last_error: Option<BrokerError>,
    /// When `last_error` happened, so a refusal is tried again in the background now and then.
    pub(super) failed_at: Option<std::time::Instant>,
}

/// One borrowed login on this machine, shared by every session of the account.
pub struct Lease {
    pub(super) kind: ProviderKind,
    /// The local named account that signs in through the broker.
    pub(super) instance: String,
    /// The broker's account that is lent.
    pub(super) account: String,
    pub(super) state: Mutex<LeaseState>,
    /// Borrow and push do not interleave.
    pub(super) gate: tokio::sync::Mutex<()>,
}

/// What a session's driver asks for its credential.
pub(super) struct LeaseSource {
    pub(super) broker: Arc<LoginBroker>,
    pub(super) lease: Arc<Lease>,
}

#[async_trait]
impl LoginSource for LeaseSource {
    async fn current(&self) -> Result<BorrowedLogin, String> {
        // A machine that left the network keeps nothing it borrowed through it, even before the worker clears it.
        if !self.broker.in_network() {
            return Err(BrokerError::Left.message(self.lease.kind));
        }
        let (held, expired) = {
            let state = lock(&self.lease.state);
            (state.login.clone(), expiring(state.expires_at))
        };
        match held {
            // A held token that is about to die is renewed first: a session never starts on a dead one.
            Some(login) if !expired => Ok(login),
            Some(_) => self.broker.borrow(&self.lease, true).await.map_err(|error| error.message(self.lease.kind)),
            None => self.broker.borrow(&self.lease, false).await.map_err(|error| error.message(self.lease.kind)),
        }
    }

    async fn renew(&self, _reason: RenewReason) -> Result<BorrowedLogin, String> {
        self.broker.borrow(&self.lease, true).await.map_err(|error| error.message(self.lease.kind))
    }
}
